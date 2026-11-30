// backend/services/bd/cache.js
// ─────────────────────────────────────────────────────────────────────────────
// Cache híbrido Redis + L1 de EMERGÊNCIA (memória local) COM CIRCUIT BREAKER.
//
// Papel do L1 neste arquivo:
//   - O L1 *quente* vive em cacheFirst.js (stale-while-revalidate + fast-timeout).
//   - Este L1 é apenas fallback quando o Redis está degradado (circuit aberto
//     ou operação com falha recente). Em operação normal ele fica vazio, para
//     não duplicar memória nem invalidação com o cacheFirst.
//
// Circuit breaker:
//   • Sliding window de 5s — 3 falhas DENTRO dessa janela abrem o circuit.
//     Falhas espalhadas no tempo (GC pauses, blips) não abrem.
//   • Half-open com probe MUTEX: apenas UMA requisição sonda o Redis após o
//     período de 60s. As demais continuam em fallback (L1 de emergência).
//   • isCacheCircuitOpen() exportado — cacheFirst usa para pular o L2
//     enquanto o circuit está bloqueando.
//
// IMPORTANTE (fix de timeout):
//   REDIS_OP_TIMEOUT_MS (aqui) deve ser MAIOR que o commandTimeout configurado
//   no ioredis (redis.js). Assim o ioredis cancela o comando primeiro
//   (eliminando órfãos) e este timeout vira apenas rede de segurança.
//   Ex: redis.js commandTimeout=200, aqui REDIS_OP_TIMEOUT_MS=300.
// ─────────────────────────────────────────────────────────────────────────────
import 'dotenv/config';
import { redis } from './redis.js';

const DEFAULT_TTL_MS = 60_000;
const LOCAL_MAX_SIZE = 100;
const LOCAL_MAX_ENTRY_BYTES = 256 * 1024;

// Cap DURO: nunca aceita > 1s. Evita que um env mal configurado
// (REDIS_OP_TIMEOUT_MS=2000, como aconteceu) segure requests por segundos
// antes do circuit abrir.
const REDIS_OP_TIMEOUT_MS = (() => {
  const raw = Number(process.env.REDIS_OP_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return 300;
  return Math.min(Math.max(raw, 50), 1_000);
})();

// ─── L1 de emergência: Map em memória com LRU ───────────────────────────────
const localCache = new Map(); // key → { value, expiresAt, sizeBytes }

// ─── Contadores ──────────────────────────────────────────────────────────────
const stats = {
  hitsRedis: 0,
  hitsLocal: 0,
  misses: 0,          // miss verdadeiro (nem Redis nem L1 tinham)
  missesRedis: 0,     // Redis respondeu null ou JSON inválido
  missesLocal: 0,     // L1 consultado e vazio (inclui casos de fallback)
  errorsRedis: 0,
  setsRedis: 0,
  setsLocal: 0,
  evictions: 0,
  parseErrors: 0,
  circuitOpens: 0,
  circuitSkips: 0,
  probesAcquired: 0,
  probesSuccess: 0,
  probesFailed: 0,
};

// ═════════════════════════════════════════════════════════════════════════════
// CIRCUIT BREAKER (sliding window + probe mutex)
// ═════════════════════════════════════════════════════════════════════════════
const CB = {
  failures: [],          // timestamps das falhas (dentro da janela)
  failureThreshold: 3,
  failureWindowMs: 5_000,
  openUntil: 0,          // 0 = fechado; >now = aberto; <=now (>0) = half-open
  openDurationMs: 60_000,
  lastOpenLog: 0,
  probeInFlight: false,  // garante no máximo 1 probe no half-open
};

function _pruneFailures(now) {
  const cutoff = now - CB.failureWindowMs;
  while (CB.failures.length > 0 && CB.failures[0] < cutoff) {
    CB.failures.shift();
  }
}

/**
 * Estado do circuit (função pura, sem side-effects):
 *   'closed'          → operação normal
 *   'open'            → dentro da janela de 60s; não tentar Redis
 *   'half-open-free'  → janela venceu, ninguém sondou ainda
 *   'half-open-busy'  → alguém está sondando agora
 */
function _circuitState() {
  const now = Date.now();
  _pruneFailures(now);
  if (CB.failures.length < CB.failureThreshold) return 'closed';
  if (now < CB.openUntil) return 'open';
  if (CB.probeInFlight) return 'half-open-busy';
  return 'half-open-free';
}

/**
 * Query pública (sem side-effects) — usada pelo cacheFirst para decidir se
 * vale a pena tentar o L2.
 *
 * Retorna true quando o circuit está BLOQUEANDO novas tentativas (aberto ou
 * half-open-busy). Em half-open-free retorna false — esta request ainda pode
 * se tornar a sonda.
 */
export function isCacheCircuitOpen() {
  const s = _circuitState();
  return s === 'open' || s === 'half-open-busy';
}

/**
 * Gate-check antes de qualquer operação Redis.
 *
 * Retorna { proceed, isProbe }:
 *   - proceed=false             → caller vai direto ao fallback (L1)
 *   - proceed=true, isProbe=true → caller é a sonda half-open
 *   - proceed=true, isProbe=false → caminho normal (closed)
 */
function _gateCheck() {
  const state = _circuitState();
  if (state === 'closed') return { proceed: true, isProbe: false };
  if (state === 'open') return { proceed: false, isProbe: false };
  if (state === 'half-open-busy') return { proceed: false, isProbe: false };
  // half-open-free: reivindica a sonda (mutex síncrono — atômico no event loop)
  CB.probeInFlight = true;
  stats.probesAcquired++;
  return { proceed: true, isProbe: true };
}

function _gateRelease(isProbe) {
  if (isProbe) CB.probeInFlight = false;
}

function recordSuccess() {
  const hadFailures = CB.failures.length;
  if (hadFailures > 0) {
    console.log(`[cache] circuit FECHADO — Redis voltou (${hadFailures} falhas resolvidas)`);
  }
  CB.failures = [];
  CB.openUntil = 0;
  // NÃO mexe em probeInFlight — _gateRelease cuida disso no finally
}

function recordFailure(isProbe = false) {
  const now = Date.now();
  _pruneFailures(now);
  CB.failures.push(now);
  stats.errorsRedis++;
  if (isProbe) stats.probesFailed++;

  // Reabre quando atingir o threshold e o circuit não estiver já aberto
  if (CB.failures.length >= CB.failureThreshold && CB.openUntil <= now) {
    CB.openUntil = now + CB.openDurationMs;
    stats.circuitOpens++;
    if (now - CB.lastOpenLog > 5_000) {
      console.warn(
        `[cache] circuit ABERTO por ${CB.openDurationMs / 1000}s ` +
        `(${CB.failures.length} falhas em ${CB.failureWindowMs / 1000}s) — ` +
        `operando só com L1 de emergência`
      );
      CB.lastOpenLog = now;
    }
  }
  // probeInFlight é resetado por _gateRelease() no finally
}

// ═════════════════════════════════════════════════════════════════════════════
// HELPERS
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Rede de segurança sobre `redis.*`. O cancelamento REAL do comando é feito
 * pelo commandTimeout do ioredis (redis.js). Este timer só existe para os
 * casos em que o ioredis não cancela (bug, estado inesperado).
 *
 * IMPORTANTE: mantenha REDIS_OP_TIMEOUT_MS > commandTimeout do ioredis.
 */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`[cache] ${label} timeout após ${ms}ms`)),
      ms
    );
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function estimateBytes(str) {
  // Aproximação UTF-8: ~2 bytes/char na média
  return str.length * 2;
}

// ─── LRU (só para o L1 de emergência) ───────────────────────────────────────
function lruTouch(key) {
  const entry = localCache.get(key);
  if (!entry) return;
  localCache.delete(key);
  localCache.set(key, entry);
}

function lruEvictIfNeeded() {
  while (localCache.size > LOCAL_MAX_SIZE) {
    const oldestKey = localCache.keys().next().value;
    if (oldestKey === undefined) break;
    localCache.delete(oldestKey);
    stats.evictions++;
  }
}

// ─── L1 de emergência ───────────────────────────────────────────────────────
function localGet(key) {
  const entry = localCache.get(key);
  if (!entry) {
    stats.missesLocal++;
    return null;
  }
  if (Date.now() > entry.expiresAt) {
    localCache.delete(key);
    stats.missesLocal++;
    return null;
  }
  lruTouch(key);
  stats.hitsLocal++;
  return entry.value;
}

// Só grava no L1 quando o Redis está degradado (falhou nesta op ou circuit
// aberto/half-open-busy). Fora disso, o L1 quente do cacheFirst é quem
// guarda o valor.
// `forceWrite` cobre o caso "Redis falhou agora mas o circuit ainda não abriu
// (precisa de 3 falhas para abrir)".
function localSetIfDegraded(key, value, expiresAt, sizeBytes, forceWrite = false) {
  if (!forceWrite && !isCacheCircuitOpen()) return;
  if (sizeBytes > LOCAL_MAX_ENTRY_BYTES) return;
  localCache.delete(key); // garante posição MRU em updates
  localCache.set(key, { value, expiresAt, sizeBytes });
  lruEvictIfNeeded();
  stats.setsLocal++;
}

// ═════════════════════════════════════════════════════════════════════════════
// GET
// ═════════════════════════════════════════════════════════════════════════════
export async function cacheGet(key) {
  if (redis) {
    const gate = _gateCheck();
    if (!gate.proceed) {
      stats.circuitSkips++;
    } else {
      try {
        const raw = await withTimeout(redis.get(key), REDIS_OP_TIMEOUT_MS, 'get');
        recordSuccess();

        if (raw != null) {
          try {
            const parsed = JSON.parse(raw);
            stats.hitsRedis++;
            return parsed;
          } catch (parseErr) {
            stats.parseErrors++;
            console.warn(`[cache] JSON inválido em "${key}":`, parseErr.message);
            redis.del(key).catch(() => {});
            // cai como miss
          }
        }
        stats.missesRedis++;
      } catch (err) {
        recordFailure(gate.isProbe);
        if (CB.failures.length === 1) {
          console.warn('[cache] get falhou, usando L1 de emergência:', err.message);
        }
      } finally {
        _gateRelease(gate.isProbe);
      }
    }
  }

  // fallback L1 (usado quando Redis falhou, circuit aberto, ou Redis miss)
  const local = localGet(key);
  if (local != null) return local;

  stats.misses++;
  return null;
}

// ═════════════════════════════════════════════════════════════════════════════
// SET (single key)
// ═════════════════════════════════════════════════════════════════════════════
export async function cacheSet(key, value, ttlMs = DEFAULT_TTL_MS) {
  const jittered = Math.max(
    1_000,
    Math.round(ttlMs + (Math.random() * 0.3 - 0.15) * ttlMs)
  );

  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch (err) {
    console.warn(`[cache] não serializável "${key}":`, err.message);
    return;
  }

  const sizeBytes = estimateBytes(serialized);
  let redisFailed = false;

  if (redis) {
    const gate = _gateCheck();
    if (!gate.proceed) {
      stats.circuitSkips++;
    } else {
      try {
        await withTimeout(
          redis.set(key, serialized, 'PX', jittered),
          REDIS_OP_TIMEOUT_MS,
          'set'
        );
        recordSuccess();
        stats.setsRedis++;
      } catch (err) {
        recordFailure(gate.isProbe);
        redisFailed = true;
        if (CB.failures.length === 1) {
          console.warn('[cache] set Redis falhou, mantendo só L1 de emergência:', err.message);
        }
      } finally {
        _gateRelease(gate.isProbe);
      }
    }
  }

  if (redisFailed || isCacheCircuitOpen()) {
    localSetIfDegraded(key, value, Date.now() + jittered, sizeBytes, redisFailed);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// SET EM LOTE (pipeline — 1 round-trip para N SETs)
// ═════════════════════════════════════════════════════════════════════════════
export async function cacheSetMany(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return;

  const prepared = [];
  for (const { key, value, ttlMs = DEFAULT_TTL_MS } of entries) {
    try {
      const serialized = JSON.stringify(value);
      const sizeBytes = estimateBytes(serialized);
      const jittered = Math.max(
        1_000,
        Math.round(ttlMs + (Math.random() * 0.3 - 0.15) * ttlMs)
      );
      prepared.push({ key, serialized, jittered, value, sizeBytes });
    } catch (err) {
      console.warn(`[cache] setMany: não serializável "${key}":`, err.message);
    }
  }

  if (prepared.length === 0) return;

  let redisFailed = false;

  if (redis) {
    const gate = _gateCheck();
    if (!gate.proceed) {
      stats.circuitSkips += prepared.length;
    } else {
      try {
        const pipeline = redis.pipeline();
        for (const e of prepared) {
          pipeline.set(e.key, e.serialized, 'PX', e.jittered);
        }
        await withTimeout(pipeline.exec(), REDIS_OP_TIMEOUT_MS, 'setMany');
        recordSuccess();
        stats.setsRedis += prepared.length;
      } catch (err) {
        recordFailure(gate.isProbe);
        redisFailed = true;
        if (CB.failures.length === 1) {
          console.warn('[cache] setMany Redis falhou, mantendo só L1 de emergência:', err.message);
        }
      } finally {
        _gateRelease(gate.isProbe);
      }
    }
  }

  if (redisFailed || isCacheCircuitOpen()) {
    for (const e of prepared) {
      localSetIfDegraded(e.key, e.value, Date.now() + e.jittered, e.sizeBytes, redisFailed);
    }
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// GET em lote (MGET — 1 round-trip para N GETs)
// ═════════════════════════════════════════════════════════════════════════════
export async function cacheGetMany(keys) {
  if (!Array.isArray(keys) || keys.length === 0) return {};
  const result = {};
  let redisFailed = false;

  if (redis) {
    const gate = _gateCheck();
    if (!gate.proceed) {
      stats.circuitSkips += keys.length;
    } else {
      try {
        const raws = await withTimeout(
          redis.mget(...keys),
          REDIS_OP_TIMEOUT_MS,
          'mget'
        );
        recordSuccess();
        raws.forEach((raw, i) => {
          if (raw == null) return;
          try {
            result[keys[i]] = JSON.parse(raw);
            stats.hitsRedis++;
          } catch {
            stats.parseErrors++;
            redis.del(keys[i]).catch(() => {});
          }
        });
      } catch (err) {
        recordFailure(gate.isProbe);
        redisFailed = true;
      } finally {
        _gateRelease(gate.isProbe);
      }
    }
  }

  // fallback de emergência: só faz sentido quando o Redis está degradado
  if (redisFailed || isCacheCircuitOpen()) {
    for (const key of keys) {
      if (key in result) continue;
      const entry = localCache.get(key);
      if (!entry) {
        stats.misses++;
        stats.missesLocal++;
        continue;
      }
      if (Date.now() > entry.expiresAt) {
        localCache.delete(key);
        stats.misses++;
        stats.missesLocal++;
        continue;
      }
      lruTouch(key);
      result[key] = entry.value;
      stats.hitsLocal++;
    }
  }

  return result;
}

// ═════════════════════════════════════════════════════════════════════════════
// DELETE por key exata
// ═════════════════════════════════════════════════════════════════════════════
export async function cacheDelete(key) {
  if (redis) {
    const gate = _gateCheck();
    if (!gate.proceed) {
      stats.circuitSkips++;
    } else {
      try {
        await withTimeout(redis.del(key), REDIS_OP_TIMEOUT_MS, 'del');
        recordSuccess();
      } catch (err) {
        recordFailure(gate.isProbe);
        if (CB.failures.length === 1) {
          console.warn('[cache] delete falhou:', err.message);
        }
      } finally {
        _gateRelease(gate.isProbe);
      }
    }
  }
  localCache.delete(key);
}

// ═════════════════════════════════════════════════════════════════════════════
// DELETE por prefixo (SCAN — não bloqueia Redis)
// ═════════════════════════════════════════════════════════════════════════════
export async function cacheDeleteByPrefix(prefix) {
  if (redis) {
    const gate = _gateCheck();
    if (!gate.proceed) {
      stats.circuitSkips++;
    } else {
      try {
        let cursor = '0';
        let deleted = 0;
        do {
          // Se o circuit abrir no MEIO do loop (falhas concorrentes), para.
          if (isCacheCircuitOpen()) {
            stats.misses++;
            bumpBucket(prefix, 'miss');
            const value = await loadAndCache(key, loader, opts);
            return { value, source: 'miss-circuit' };
          }
          const [next, keys] = await withTimeout(
            redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100),
            REDIS_OP_TIMEOUT_MS,
            'scan'
          );
          cursor = next;
          if (keys.length > 0) {
            await withTimeout(redis.del(...keys), REDIS_OP_TIMEOUT_MS, 'del');
            deleted += keys.length;
          }
        } while (cursor !== '0');
        recordSuccess();
        if (deleted > 0) {
          console.log(`[cache] deleteByPrefix "${prefix}" → ${deleted} keys no Redis`);
        }
      } catch (err) {
        recordFailure(gate.isProbe);
        if (CB.failures.length === 1) {
          console.warn('[cache] deleteByPrefix Redis falhou:', err.message);
        }
      } finally {
        _gateRelease(gate.isProbe);
      }
    }
  }

  // L1 de emergência limpa SEMPRE: pode ter cópia stale de quando o circuit
  // estava aberto. Custo é O(100) no pior caso — desprezível.
  let localDeleted = 0;
  for (const k of [...localCache.keys()]) {
    if (k.startsWith(prefix)) {
      localCache.delete(k);
      localDeleted++;
    }
  }
  if (localDeleted > 0) {
    console.log(`[cache] deleteByPrefix "${prefix}" → ${localDeleted} keys no L1 de emergência`);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Key determinística
// ═════════════════════════════════════════════════════════════════════════════
export function cacheKeyOf(prefix, params) {
  const sorted = Object.keys(params || {})
    .sort()
    .reduce((acc, k) => {
      const v = params[k];
      if (v !== undefined && v !== null && v !== '') acc[k] = v;
      return acc;
    }, {});
  return `${prefix}:${JSON.stringify(sorted)}`;
}

// ═════════════════════════════════════════════════════════════════════════════
// Stats (usado por /api/health/warmup)
// ═════════════════════════════════════════════════════════════════════════════
export function cacheStats() {
  const total = stats.hitsRedis + stats.hitsLocal + stats.misses;

  let localBytes = 0;
  for (const entry of localCache.values()) localBytes += entry.sizeBytes || 0;

  const state = _circuitState();

  return {
    redisConfigured: Boolean(redis),
    redisConnected: Boolean(redis && redis.status === 'ready'),
    // L1 de EMERGÊNCIA — o L1 quente fica em cacheFirstStats()
    emergencyL1Size: localCache.size,
    emergencyL1MaxSize: LOCAL_MAX_SIZE,
    emergencyL1Bytes: localBytes,
    redisHitRatio: total > 0
      ? Number((stats.hitsRedis / total).toFixed(4))
      : null,
    circuit: {
      open: state === 'open' || state === 'half-open-busy',
      state,
      failuresInWindow: CB.failures.length,
      failureThreshold: CB.failureThreshold,
      failureWindowMs: CB.failureWindowMs,
      openDurationMs: CB.openDurationMs,
      openUntil: CB.openUntil,
      probeInFlight: CB.probeInFlight,
      opens: stats.circuitOpens,
      skips: stats.circuitSkips,
      probesAcquired: stats.probesAcquired,
      probesSuccess: stats.probesSuccess,
      probesFailed: stats.probesFailed,
    },
    limits: {
      redisOpTimeoutMs: REDIS_OP_TIMEOUT_MS,
      localMaxSize: LOCAL_MAX_SIZE,
      localMaxEntryBytes: LOCAL_MAX_ENTRY_BYTES,
    },
    counters: { ...stats },
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Limpeza interna (graceful shutdown)
// ═════════════════════════════════════════════════════════════════════════════
export function cacheClearLocal() {
  localCache.clear();
}