// backend/services/bd/warmupSetup.js
// ─────────────────────────────────────────────────────────────────────────────
//
// NOTAS DE CORREÇÃO (v3):
//   • REMOVIDO wrapLoaderWithThrottle — ele segurava o SLOT do warmup.js
//     enquanto esperava, causando "fila saturada" exatamente como o incidente.
//   • Agora o stagger é feito via `initialOffsetMs` por job (passado para
//     registerWarmup). Cada job espera `index × WARMUP_STAGGER_MS` antes do
//     primeiro run — o slot NÃO é adquirido antes do offset.
//   • Loaders chamados com priority: 'low' → warmup não compete com usuários
//     no analyticsSemaphore lane HIGH (3 slots).
//   • Todos os keys via metricCacheKey() (idêntico aos loaders internos).
// ─────────────────────────────────────────────────────────────────────────────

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
  enabled: ENV_ENABLED('WARMUP_ENABLED', true),

  enableMainMetrics: ENV_ENABLED('WARMUP_MAIN_METRICS', true),
  enableLeads:       ENV_ENABLED('WARMUP_LEADS', true),
  enableLigacoes:    ENV_ENABLED('WARMUP_LIGACOES', true),
  enableLeadsStages: ENV_ENABLED('WARMUP_LEADS_STAGES', false),

  // Espaçamento entre o primeiro run de cada job (ms).
  // 1000ms → com 40 jobs, último dispara em t=initialDelay+40s.
  staggerMs: ENV_NUM('WARMUP_STAGGER_MS', 1_000, 0, 10_000),

  // Warmup usa lane 'low' por padrão (não compete com usuário).
  loaderPriority: String(process.env.WARMUP_PRIORITY || 'low').toLowerCase() === 'high'
    ? 'high'
    : 'low',

  EQUIPES:  ['todas'],
  PRODUTOS: ['Todos'],
  GRANULARITIES: ['none', 'daily'],
};

// ═════════════════════════════════════════════════════════════════════════════
// KEY BUILDERS — todos via metricCacheKey()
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
// HELPERS DE REGISTRO (com counter para stagger)
// ═════════════════════════════════════════════════════════════════════════════

function createRegistrar() {
  let index = 0;
  return {
    register(name, cfg) {
      const initialOffsetMs = index * CONFIG.staggerMs;
      index++;
      registerWarmup(name, { ...cfg, initialOffsetMs });
    },
    count: () => index,
  };
}

function registerMainMetricsJob(registrar, { tipo, loader, period, granularity, equipe, produto }) {
  const params = {
    start: period.start,
    end: period.end,
    equipe: equipe === 'todas' ? undefined : equipe,
    produto: produto === 'Todos' ? undefined : produto,
    granularity: granularity === 'none' ? undefined : granularity,
  };
  const key = metricCacheKey(tipo, params);
  const name = `${tipo}:${equipe}:${produto}:${granularity}:${period.start}`;

  registrar.register(name, {
    key,
    loader: () => loader({
      start: period.start,
      end: period.end,
      equipe: params.equipe,
      produto: params.produto,
      granularity: params.granularity,
      priority: CONFIG.loaderPriority,
    }),
    ttlMs: period.ttlMs,
    staleMs: period.ttlMs * 5,
    intervalMs: period.intervalMs,
  });
  return name;
}

function registerSimpleJob(registrar, { name, key, loader, ttlMs, intervalMs }) {
  registrar.register(name, {
    key,
    loader,
    ttlMs,
    staleMs: ttlMs * 5,
    intervalMs,
  });
  return name;
}

// ═════════════════════════════════════════════════════════════════════════════
// VALIDAÇÃO
// ═════════════════════════════════════════════════════════════════════════════

function validateWarmupKeys() {
  const fakePeriod = { start: '2026-01-01', end: '2026-02-01' };
  const checks = [
    ['metricCacheKey(emitidos)', metricCacheKey('emitidos', fakePeriod), /^v\d+:emitidos:/],
    ['metricCacheKey(leads-recebidos-gran)', metricCacheKey('leads-recebidos-gran', { ...fakePeriod, granularity: 'daily' }), /^v\d+:leads-recebidos-gran:/],
    ['metricCacheKey(ligacoes)', metricCacheKey('ligacoes', fakePeriod), /^v\d+:ligacoes:/],
    ['routeKeyBuilders.leadsRecebidosGran', routeKeyBuilders.leadsRecebidosGran({ ...fakePeriod, equipe: 'todas', produto: 'Todos', granularity: 'daily' }), /^v\d+:leads-recebidos-gran:/],
  ];
  let failures = 0;
  for (const [name, produced, expected] of checks) {
    if (!expected.test(produced)) {
      console.error(`[warmupSetup] ⚠️ formato inesperado em ${name}: "${produced}"`);
      failures++;
    }
  }
  if (failures > 0) {
    console.error(`[warmupSetup] ⚠️ ${failures} key(s) em formato inesperado.`);
  } else {
    console.log('[warmupSetup] ✅ key builders consistentes com metricCacheKey');
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// SETUP PRINCIPAL
// ═════════════════════════════════════════════════════════════════════════════

let lastPeriodSignature = null;
let periodRotationTimer = null;

export function setupWarmups({ silent = false, force = false } = {}) {
  if (!CONFIG.enabled && !force) {
    if (!silent) console.log('[warmupSetup] ⏸️ desabilitado (WARMUP_ENABLED=false)');
    return 0;
  }

  const periods = computePeriods();
  const sig = periodSignature(periods);
  lastPeriodSignature = sig;

  validateWarmupKeys();

  const registrar = createRegistrar();
  const registered = [];
  let skipped = 0;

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
              registered.push(registerMainMetricsJob(registrar, {
                tipo, loader, period, granularity, equipe, produto,
              }));
            }
          }
        }
      }
    }
  }

  if (CONFIG.enableLeads) {
    const { currentWeek, currentMonth } = periods;
    for (const period of [currentWeek, currentMonth]) {
      for (const equipe of CONFIG.EQUIPES) {
        for (const produto of CONFIG.PRODUTOS) {
          const granularity = 'daily';
          const nameGran = `leads-recebidos:gran:${equipe}:${produto}:${period.start}`;
          registerSimpleJob(registrar, {
            name: nameGran,
            key: routeKeyBuilders.leadsRecebidosGran({ start: period.start, end: period.end, equipe, produto, granularity }),
            loader: () => loadLeadsRecebidosGran({
              start: period.start, end: period.end, equipe, produto, granularity,
              priority: CONFIG.loaderPriority,
            }),
            ttlMs: 90_000,
            intervalMs: 90_000,
          });
          registered.push(nameGran);

          if (period === currentMonth) {
            const nameAgg = `leads-recebidos:agg:${equipe}:${produto}:${period.start}`;
            registerSimpleJob(registrar, {
              name: nameAgg,
              key: routeKeyBuilders.leadsRecebidosAgg({ start: period.start, end: period.end, equipe, produto }),
              loader: () => loadLeadsRecebidosAgg({
                start: period.start, end: period.end, equipe, produto,
                priority: CONFIG.loaderPriority,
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

  if (CONFIG.enableLigacoes) {
    const { currentWeek, currentMonth } = periods;
    for (const period of [currentWeek, currentMonth]) {
      const granularity = 'none';
      const name = `ligacoes:${period.start}`;
      registerSimpleJob(registrar, {
        name,
        key: routeKeyBuilders.ligacoes({ start: period.start, end: period.end, granularity }),
        loader: () => loadLigacoes({
          start: period.start, end: period.end, granularity,
          priority: CONFIG.loaderPriority,
        }),
        ttlMs: 300_000,
        intervalMs: 300_000,
      });
      registered.push(name);
    }
  }

  if (CONFIG.enableLeadsStages) {
    const { currentWeek, currentMonth } = periods;
    for (const period of [currentWeek, currentMonth]) {
      for (const equipe of CONFIG.EQUIPES) {
        for (const produto of CONFIG.PRODUTOS) {
          const name = `leads-stages:${equipe}:${produto}:${period.start}`;
          registerSimpleJob(registrar, {
            name,
            key: routeKeyBuilders.leadsStages({ start: period.start, end: period.end, equipe, produto }),
            loader: () => loadLeadsStages({
              start: period.start, end: period.end, equipe, produto,
              priority: CONFIG.loaderPriority,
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
    const spreadMs = registered.length * CONFIG.staggerMs;
    console.log(
      `[warmupSetup] ✅ ${registered.length} jobs registrados ` +
      `(${skipped} ignorados) | período=${sig}`
    );
    console.log(
      `[warmupSetup] ⏱️ stagger=${CONFIG.staggerMs}ms, spread total≈${Math.round(spreadMs / 1000)}s, ` +
      `priority=${CONFIG.loaderPriority}`
    );
    const byGroup = {};
    for (const name of registered) {
      const group = name.split(':')[0];
      byGroup[group] = (byGroup[group] || 0) + 1;
    }
    console.log('[warmupSetup] distribuição:', byGroup);
  }

  schedulePeriodRotation();
  return registered.length;
}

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