// backend/services/bd/warmupSetup.js
// ─────────────────────────────────────────────────────────────────────────────
//
// NOTAS DE CORREÇÃO:
//   1. Keys agora usam metricCacheKey() em TODOS os builders. Antes, os
//      builders de leads/ligacoes/leads-stages geravam formato legado
//      (ex: "leads-recebidos:gran:...") que NUNCA batia com o que
//      loadLeadsRecebidosGran / loadLigacoes etc. escrevem internamente
//      (metricCacheKey → "v3:leads-recebidos-gran:...").
//   2. Throttling no boot: 40 jobs disparavam JUNTOS em t=0, saturando o
//      pool analytics (max=30) e causando ANALYTICS_OVERLOAD em cadeia
//      (visto como "[cacheFirst] refresh bg adiado 60s por sobrecarga").
//      Fix: delay inicial + semáforo de concorrência.
//   3. WARMUP_ENABLED (master switch) para desligar tudo em dev.
//   4. Validator simplificado: em vez de comparar contra regex hardcoded
//      (que ficava stale quando metricCacheKey mudava de versão), compara
//      prefixo genérico v\d+:tipo.
//
// IMPORTANTE: o loader wrapped abaixo AGUARDA o delay inicial antes de
// chamar o loader real. Se registerWarmup() awaita o loader DURANTE o
// registro (não deveria — deve agendar), o boot trava por 30s. Se vir
// "boot congelado" após este patch, verifique warmup.js.
//
// ═════════════════════════════════════════════════════════════════════════════

import { registerWarmup } from './warmup.js';
import {
  loadEmitidos,
  loadAssinados,
  loadProtocolados,
  loadGanhos,
  loadPerdidos,
  loadLeadsRecebidosGran,
  loadLeadsRecebidosAgg,
  loadLigacoes,
  loadLeadsStages,
  metricCacheKey,
} from './metricsLoaders.js';

// ═════════════════════════════════════════════════════════════════════════════
// CONFIGURAÇÃO
// ═════════════════════════════════════════════════════════════════════════════

const ENV_ENABLED = (name, def) => {
  const v = String(process.env[name] ?? '').trim().toLowerCase();
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  return def;
};

const ENV_NUM = (name, def, min, max) => {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return def;
  return Math.min(Math.max(raw, min), max);
};

const CONFIG = {
  // ── Master switch ─────────────────────────────────────────────────────────
  // false em dev é ALTAMENTE recomendado (elimina ruído de overload).
  enabled: ENV_ENABLED('WARMUP_ENABLED', true),

  // ── Grupos de warmup ──────────────────────────────────────────────────────
  enableMainMetrics: ENV_ENABLED('WARMUP_MAIN_METRICS', true),   // 35 jobs
  enableLeads:       ENV_ENABLED('WARMUP_LEADS', true),          // 3 jobs
  enableLigacoes:    ENV_ENABLED('WARMUP_LIGACOES', true),       // 2 jobs
  enableLeadsStages: ENV_ENABLED('WARMUP_LEADS_STAGES', false),  // 2 jobs (opt-in)

  // ── Throttling ────────────────────────────────────────────────────────────
  // Delay antes do PRIMEIRO run de qualquer job (só no boot — rotação da
  // meia-noite não espera). Dá tempo ao pool analytics (max=30) e ao boot
  // do app estabilizarem antes do warmup competir por recursos.
  startDelayMs: ENV_NUM('WARMUP_START_DELAY_MS', 30_000, 0, 300_000),

  // Máximo de loaders concorrentes. 3 é ~10% do pool analytics (max=30),
  // deixando 27 slots para requests de usuário.
  maxConcurrent: ENV_NUM('WARMUP_MAX_CONCURRENT', 3, 1, 20),

  // ── Filtros warmados (extensível) ─────────────────────────────────────────
  EQUIPES:  ['todas'],
  PRODUTOS: ['Todos'],

  // ── Granularidades a warmar ───────────────────────────────────────────────
  GRANULARITIES: ['none', 'daily'],
};

// ═════════════════════════════════════════════════════════════════════════════
// KEY BUILDERS — todos via metricCacheKey() para casar com o que cada loader
// escreve internamente. NUNCA monte string manual aqui: se divergir, o
// warmup escreve num key que ninguém lê.
// ═════════════════════════════════════════════════════════════════════════════

const routeKeyBuilders = {
  leadsRecebidosGran: ({ start, end, equipe, produto, granularity }) =>
    metricCacheKey('leads-recebidos-gran', { start, end, equipe, produto, granularity }),

  leadsRecebidosAgg: ({ start, end, equipe, produto }) =>
    metricCacheKey('leads-recebidos-agg', { start, end, equipe, produto }),

  ligacoes: ({ start, end, granularity }) =>
    metricCacheKey('ligacoes', { start, end, granularity }),

  leadsStages: ({ start, end, equipe, produto }) =>
    metricCacheKey('leads-stages', { start, end, equipe, produto }),
};

// ═════════════════════════════════════════════════════════════════════════════
// THROTTLING (semáforo + delay inicial)
// ═════════════════════════════════════════════════════════════════════════════

// Timestamp antes do qual nenhum job pode rodar (só no boot; rotações
// subsequentes usam Date.now() imediato).
let WARMUP_START_AT = 0;
let _bootDone = false;

// Semáforo de concorrência
let _activeLoaders = 0;
const _loaderQueue = [];

function _acquireSlot() {
  if (_activeLoaders < CONFIG.maxConcurrent) {
    _activeLoaders++;
    return Promise.resolve();
  }
  return new Promise((resolve) => _loaderQueue.push(resolve));
}

function _releaseSlot() {
  _activeLoaders--;
  const next = _loaderQueue.shift();
  if (next) {
    _activeLoaders++;
    next();
  }
}

/**
 * Envolve um loader para respeitar:
 *   • Delay inicial (WARMUP_START_DELAY_MS) — só no primeiro run de cada job
 *   • Semáforo de concorrência — sempre
 *
 * Por que delay só no primeiro run? Em runs subsequentes o scheduler do
 * warmup.js dispara a cada `intervalMs`, que já passou do delay inicial.
 * Se o delay fosse aplicado sempre, o loader esperaria 30s TODO ciclo,
 * atrasando refreshes e potencialmente estourando o `intervalMs`.
 */
function wrapLoaderWithThrottle(loader) {
  let isFirstRun = true;
  return async (...args) => {
    if (isFirstRun) {
      isFirstRun = false;
      const wait = WARMUP_START_AT - Date.now();
      if (wait > 0) {
        await new Promise((r) => setTimeout(r, wait));
      }
    }
    await _acquireSlot();
    try {
      return await loader(...args);
    } finally {
      _releaseSlot();
    }
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// CÁLCULO DE PERÍODOS
// ═════════════════════════════════════════════════════════════════════════════

function toISODate(d) {
  return d.toISOString().slice(0, 10);
}

function computePeriods(reference = new Date()) {
  const y = reference.getFullYear();
  const m = reference.getMonth();
  const d = reference.getDate();

  const todayStart = new Date(y, m, d);
  const todayEnd = new Date(y, m, d + 1);

  const dow = reference.getDay();
  const offsetToMonday = dow === 0 ? -6 : 1 - dow;
  const currentWeekStart = new Date(y, m, d + offsetToMonday);
  const currentWeekEnd = new Date(y, m, d + offsetToMonday + 7);

  const currentMonthStart = new Date(y, m, 1);
  const currentMonthEnd = new Date(y, m + 1, 1);

  const previousMonthStart = new Date(y, m - 1, 1);
  const previousMonthEnd = new Date(y, m, 1);

  return {
    today: {
      start: toISODate(todayStart),
      end: toISODate(todayEnd),
      granularities: ['none'],
      ttlMs: 90_000,
      intervalMs: 60_000,
    },
    currentWeek: {
      start: toISODate(currentWeekStart),
      end: toISODate(currentWeekEnd),
      granularities: ['none', 'daily'],
      ttlMs: 120_000,
      intervalMs: 60_000,
    },
    currentMonth: {
      start: toISODate(currentMonthStart),
      end: toISODate(currentMonthEnd),
      granularities: ['none', 'daily'],
      ttlMs: 120_000,
      intervalMs: 90_000,
    },
    previousMonth: {
      start: toISODate(previousMonthStart),
      end: toISODate(previousMonthEnd),
      granularities: ['none', 'daily'],
      ttlMs: 1_800_000,
      intervalMs: 1_800_000,
    },
  };
}

function periodSignature(periods) {
  return Object.entries(periods)
    .map(([name, p]) => `${name}:${p.start}|${p.end}`)
    .sort()
    .join(';');
}

// ═════════════════════════════════════════════════════════════════════════════
// HELPERS DE REGISTRO
// ═════════════════════════════════════════════════════════════════════════════

function registerMainMetricsJob({ tipo, loader, period, granularity, equipe, produto }) {
  // IMPORTANTE: routes/metrics.js deve estar passando `equipe: undefined` /
  // `produto: undefined` / `granularity: undefined` quando o usuário NÃO
  // filtra (ou filtrando por 'todas'/'Todos'/'none' ANTES de chamar o loader).
  // Se a rota passar `equipe: 'todas'` como string, metricCacheKey gera
  // `equipe=todas` e esta key do warmup NÃO vai bater.
  //
  // Verificação: após boot, `GET /api/metrics/emitidos` (sem filtros) deve
  // retornar `X-Cache: HIT` (ou `STALE`), nunca `MISS`.
  const params = {
    start: period.start,
    end: period.end,
    equipe: equipe === 'todas' ? undefined : equipe,
    produto: produto === 'Todos' ? undefined : produto,
    granularity: granularity === 'none' ? undefined : granularity,
  };
  const key = metricCacheKey(tipo, params);
  const name = `${tipo}:${equipe}:${produto}:${granularity}:${period.start}`;

  const baseLoader = () => loader({
    start: period.start,
    end: period.end,
    equipe: params.equipe,
    produto: params.produto,
    granularity: params.granularity,
  });

  registerWarmup(name, {
    key,
    loader: wrapLoaderWithThrottle(baseLoader),
    ttlMs: period.ttlMs,
    staleMs: period.ttlMs * 5,
    intervalMs: period.intervalMs,
  });
  return name;
}

function registerSimpleJob({ name, key, loader, ttlMs, intervalMs }) {
  registerWarmup(name, {
    key,
    loader: wrapLoaderWithThrottle(loader),
    ttlMs,
    staleMs: ttlMs * 5,
    intervalMs,
  });
  return name;
}

// ═════════════════════════════════════════════════════════════════════════════
// VALIDAÇÃO (sanity check do formato de key)
// ─────────────────────────────────────────────────────────────────────────────
// Compara o output de metricCacheKey() contra formato genérico v\d+:tipo:.
// NÃO tenta validar contra routes/metrics.js — essa validação só é possível
// com teste de integração real (enviar request e verificar X-Cache: HIT).
// ═════════════════════════════════════════════════════════════════════════════

function validateWarmupKeys() {
  const fakePeriod = { start: '2026-01-01', end: '2026-02-01' };
  const checks = [
    ['metricCacheKey(emitidos)',
      metricCacheKey('emitidos', fakePeriod),
      /^v\d+:emitidos:/],
    ['metricCacheKey(leads-recebidos-gran)',
      metricCacheKey('leads-recebidos-gran', { ...fakePeriod, granularity: 'daily' }),
      /^v\d+:leads-recebidos-gran:/],
    ['metricCacheKey(ligacoes)',
      metricCacheKey('ligacoes', fakePeriod),
      /^v\d+:ligacoes:/],
    ['routeKeyBuilders.leadsRecebidosGran',
      routeKeyBuilders.leadsRecebidosGran({ ...fakePeriod, equipe: 'todas', produto: 'Todos', granularity: 'daily' }),
      /^v\d+:leads-recebidos-gran:/],
  ];

  let failures = 0;
  for (const [name, produced, expected] of checks) {
    if (!expected.test(produced)) {
      console.error(`[warmupSetup] ⚠️ formato inesperado em ${name}: "${produced}"`);
      failures++;
    }
  }

  if (failures > 0) {
    console.error(
      `[warmupSetup] ⚠️ ${failures} key(s) em formato inesperado. ` +
      `Verifique se metricCacheKey() foi alterado (ex: bump de schema).`
    );
  } else {
    console.log('[warmupSetup] ✅ key builders consistentes com metricCacheKey');
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// SETUP PRINCIPAL
// ═════════════════════════════════════════════════════════════════════════════

let lastPeriodSignature = null;

/**
 * Registra (ou re-registra) todos os jobs de warmup.
 *
 * @param {{ silent?: boolean, force?: boolean }} [opts]
 * @returns {number} quantidade de jobs registrados
 */
export function setupWarmups({ silent = false, force = false } = {}) {
  if (!CONFIG.enabled && !force) {
    if (!silent) {
      console.log('[warmupSetup] ⏸️ desabilitado (WARMUP_ENABLED=false)');
    }
    return 0;
  }

  // Delay só no boot. Rotações de período (meia-noite) não esperam — o pool
  // já está aquecido e a carga do horário é menor.
  if (!_bootDone) {
    WARMUP_START_AT = Date.now() + CONFIG.startDelayMs;
    _bootDone = true;
  } else {
    WARMUP_START_AT = Date.now();
  }

  const periods = computePeriods();
  const sig = periodSignature(periods);
  lastPeriodSignature = sig;

  validateWarmupKeys();

  const registered = [];
  let skipped = 0;

  // ── GRUPO 1: main 5 metrics ──────────────────────────────────────────────
  const mainLoaders = {
    emitidos:     loadEmitidos,
    assinados:    loadAssinados,
    protocolados: loadProtocolados,
    ganhos:       loadGanhos,
    perdidos:     loadPerdidos,
  };

  if (CONFIG.enableMainMetrics) {
    for (const [tipo, loader] of Object.entries(mainLoaders)) {
      for (const [, period] of Object.entries(periods)) {
        for (const granularity of period.granularities) {
          if (!CONFIG.GRANULARITIES.includes(granularity)) { skipped++; continue; }
          for (const equipe of CONFIG.EQUIPES) {
            for (const produto of CONFIG.PRODUTOS) {
              const name = registerMainMetricsJob({
                tipo, loader, period, granularity, equipe, produto,
              });
              registered.push(name);
            }
          }
        }
      }
    }
  }

  // ── GRUPO 2: leads-recebidos ─────────────────────────────────────────────
  if (CONFIG.enableLeads) {
    const { currentWeek, currentMonth } = periods;
    for (const period of [currentWeek, currentMonth]) {
      for (const equipe of CONFIG.EQUIPES) {
        for (const produto of CONFIG.PRODUTOS) {
          const granularity = 'daily';
          const nameGran = `leads-recebidos:gran:${equipe}:${produto}:${period.start}`;
          registerSimpleJob({
            name: nameGran,
            key: routeKeyBuilders.leadsRecebidosGran({
              start: period.start, end: period.end, equipe, produto, granularity,
            }),
            loader: () => loadLeadsRecebidosGran({
              start: period.start, end: period.end, equipe, produto, granularity,
            }),
            ttlMs: 90_000,
            intervalMs: 90_000,
          });
          registered.push(nameGran);

          if (period === currentMonth) {
            const nameAgg = `leads-recebidos:agg:${equipe}:${produto}:${period.start}`;
            registerSimpleJob({
              name: nameAgg,
              key: routeKeyBuilders.leadsRecebidosAgg({
                start: period.start, end: period.end, equipe, produto,
              }),
              loader: () => loadLeadsRecebidosAgg({
                start: period.start, end: period.end, equipe, produto,
              }),
              ttlMs: 180_000,
              intervalMs: 180_000,
            });
            registered.push(nameAgg);
          }
        }
      }
    }
  }

  // ── GRUPO 3: ligações ────────────────────────────────────────────────────
  if (CONFIG.enableLigacoes) {
    const { currentWeek, currentMonth } = periods;
    for (const period of [currentWeek, currentMonth]) {
      const granularity = 'none';
      const name = `ligacoes:${period.start}`;
      registerSimpleJob({
        name,
        key: routeKeyBuilders.ligacoes({
          start: period.start, end: period.end, granularity,
        }),
        loader: () => loadLigacoes({
          start: period.start, end: period.end, granularity,
        }),
        ttlMs: 300_000,
        intervalMs: 300_000,
      });
      registered.push(name);
    }
  }

  // ── GRUPO 4: leads/stages (opcional) ─────────────────────────────────────
  if (CONFIG.enableLeadsStages) {
    const { currentWeek, currentMonth } = periods;
    for (const period of [currentWeek, currentMonth]) {
      for (const equipe of CONFIG.EQUIPES) {
        for (const produto of CONFIG.PRODUTOS) {
          const name = `leads-stages:${equipe}:${produto}:${period.start}`;
          registerSimpleJob({
            name,
            key: routeKeyBuilders.leadsStages({
              start: period.start, end: period.end, equipe, produto,
            }),
            loader: () => loadLeadsStages({
              start: period.start, end: period.end, equipe, produto,
            }),
            ttlMs: 180_000,
            intervalMs: 180_000,
          });
          registered.push(name);
        }
      }
    }
  }

  if (!silent) {
    const startIn = Math.max(0, WARMUP_START_AT - Date.now());
    console.log(
      `[warmupSetup] ✅ ${registered.length} jobs registrados ` +
      `(${skipped} ignorados por filtro) | período=${sig}`
    );
    console.log(
      `[warmupSetup] ⏱️ primeiro run em ${Math.round(startIn / 1000)}s, ` +
      `concorrência máxima=${CONFIG.maxConcurrent}`
    );

    const byGroup = {};
    for (const name of registered) {
      const group = name.split(':')[0];
      byGroup[group] = (byGroup[group] || 0) + 1;
    }
    console.log('[warmupSetup] distribuição:', byGroup);

    const MAX_JOBS = 80;
    if (registered.length > MAX_JOBS) {
      console.warn(
        `[warmupSetup] ⚠️ ${registered.length} jobs (> ${MAX_JOBS}). ` +
        `Considere reduzir CONFIG.EQUIPES/PRODUTOS ou desabilitar grupos. ` +
        `Cada job = 1 query periódica. Verifique WARMUP_* env vars.`
      );
    }
  }

  schedulePeriodRotation();
  return registered.length;
}

// ═════════════════════════════════════════════════════════════════════════════
// ROTAÇÃO DE PERÍODO
// ═════════════════════════════════════════════════════════════════════════════

let periodRotationTimer = null;

function schedulePeriodRotation() {
  if (periodRotationTimer) clearTimeout(periodRotationTimer);

  const now = new Date();
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 1, 0);
  const delayMs = nextMidnight.getTime() - now.getTime();

  periodRotationTimer = setTimeout(() => {
    console.log('[warmupSetup] 🌅 rotacionando períodos (novo dia)');
    try {
      setupWarmups({ silent: true });
    } catch (err) {
      console.error('[warmupSetup] falha na rotação:', err.message);
    }
    schedulePeriodRotation();
  }, delayMs);

  if (periodRotationTimer.unref) periodRotationTimer.unref();
}

export function stopPeriodRotation() {
  if (periodRotationTimer) {
    clearTimeout(periodRotationTimer);
    periodRotationTimer = null;
  }
}