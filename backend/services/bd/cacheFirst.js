// backend/services/bd/cacheFirst.js
// ─────────────────────────────────────────────────────────────────────────────
// Cache-first com stale-while-revalidate + singleflight + L1 in-process.
//
// Este arquivo é o DONO do L1 quente. O cache.js mantém apenas um L1 de
// emergência (populado quando o Redis degrada / circuit abre).
// ─────────────────────────────────────────────────────────────────────────────
import { gzip, gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { cacheGet, cacheDelete, cacheSetMany } from './cache.js';
import { singleflight } from './singleflight.js';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

// ─── Constantes ──────────────────────────────────────────────────────────────
const STALE_PREFIX = 'stale:';
const DEFAULT_TTL_MS = 60_000;
const DEFAULT_STALE_MS = 300_000;       // 5min
const MIN_REFRESH_INTERVAL_MS = 5_000;
const MAX_REFRESH_TRACK_ENTRIES = 10_000;
// Após sobrecarga do analytics, espera este tempo antes de tentar de novo em bg
const OVERLOAD_BACKOFF_MS =
  Number(process.env.CACHE_FIRST_OVERLOAD_BACKOFF_MS) || 60_000; // 1min

// ─── L1 (in-process) ─────────────────────────────────────────────────────────
// L1 agora é o cache quente do processo — 500 estoura fácil com filtros
// variados e múltiplos usuários simultâneos. 3000 cobre folgado.
const L1_MAX_ENTRIES = 3000;
// Cap por entrada: um agregado gigante não deve expulsar 50 entradas
// pequenas e úteis. Acima disso, o valor vai só para o L2 (Redis).
const L1_MAX_ENTRY_BYTES = 256 * 1024;
const L1_DEFAULT_STALE_MS = 300_000;

// ─── Limites configuráveis ───────────────────────────────────────────────────
// 4MB: payload de range longo (ex.: daily de 90 dias) cabe no Redis
// comprimido e é servido cross-process sem re-query.
const MAX_L2_BYTES =
  Number(process.env.CACHE_FIRST_MAX_L2_BYTES) || 4_000_000;
const FAST_SIZE_CHECK_THRESHOLD = 5000; // heurística rápida para arrays grandes
// Sob carga, esperar 300ms por um GET lento é pior que desistir e ir ao
// loader (singleflight + circuit breaker cuida do resto). 150ms é o teto.
const CACHE_GET_FAST_TIMEOUT_MS =
  Number(process.env.CACHE_FIRST_FAST_TIMEOUT_MS) || 150;

// ─── Compressão para L2 ──────────────────────────────────────────────────────
const L2_COMPRESS_ENABLED = process.env.CACHE_FIRST_L2_COMPRESS !== '0';
// Acima disso nem tenta comprimir (evita travar CPU com payloads absurdos).
const MAX_L2_COMPRESS_INPUT_BYTES =
  Number(process.env.CACHE_FIRST_MAX_L2_COMPRESS_INPUT_BYTES) || 50_000_000; // 50 MB
const GZ_MARKER = '__cacheFirstGz';

// ─── Estado interno (por processo) ───────────────────────────────────────────
const l1Cache = new Map(); // key → { value, at, ttlMs, staleMs }
const lastRefreshAttempt = new Map(); // key → timestamp da última tentativa em bg
const refreshBackoffUntil = new Map(); // key → timestamp até quando não tentar refresh (sobrecarga)
const TIMEOUT_SENTINEL = Symbol('cache-timeout');

const stats = {
  l1Hits: 0,
  l1StaleHits: 0,
  freshHits: 0,
  staleHits: 0,
  staleOverloadHits: 0,
  misses: 0,
  refreshesTriggered: 0,
  refreshesSkipped: 0,
  refreshesDeferredOverload: 0,
  loaderErrors: 0,
  fastTimeouts: 0,
  l2SkipsDueToSize: 0,
  l2WriteFailures: 0,
  l2Compressed: 0,
  l2CompressFailures: 0,
  l2DecompressFailures: 0,
};

// ─── Estatísticas por prefixo de key (diagnóstico) ──────────────────────────
// Ex.: prefixOf('v3:assinados:start=...') → 'assinados'
const prefixStats = Object.create(null); // prefix → { hits, staleHits, misses, errors, loaderMs: [] }

function prefixOf(key) {
  const parts = String(key).split(':');
  let i = 0;
  if (parts[i] === 'stale') i++;
  if (parts[i] && /^v\d+$/.test(parts[i])) i++;
  return parts[i] || 'other';
}

function bumpBucket(prefix, kind, loaderMs) {
  let b = prefixStats[prefix];
  if (!b) {
    b = { hits: 0, staleHits: 0, misses: 0, errors: 0, loaderMs: [] };
    prefixStats[prefix] = b;
  }
  if (kind === 'hit')        b.hits++;
  else if (kind === 'stale') b.staleHits++;
  else if (kind === 'miss')  b.misses++;
  else if (kind === 'error') b.errors++;
  if (typeof loaderMs === 'number') {
    b.loaderMs.push(loaderMs);
    if (b.loaderMs.length > 1000) b.loaderMs.shift(); // janela deslizante
  }
}

// ─── Helpers internos ────────────────────────────────────────────────────────
// Resultado vazio (sem linhas) — não deve virar cache "bom", senão
// uma consulta que voltou vazia durante sobrecarga fica servindo 0
// e o refresh em bg nunca consegue substituir.
function isEmptyValue(v) {
  if (v == null) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') {
    if (isCompressedEnvelope(v)) return false;
    for (const k of ['rows', 'data', 'items', 'series', 'result']) {
      if (Array.isArray(v[k])) return v[k].length === 0;
    }
    return Object.keys(v).length === 0;
  }
  return false;
}

function staleKeyOf(key) {
  return STALE_PREFIX + key;
}

function trackRefreshAttempt(key) {
  lastRefreshAttempt.set(key, Date.now());
  if (lastRefreshAttempt.size > MAX_REFRESH_TRACK_ENTRIES) {
    const oldest = lastRefreshAttempt.keys().next().value;
    if (oldest !== undefined) lastRefreshAttempt.delete(oldest);
  }
}

function isOverload(err) {
  return err?.code === 'ANALYTICS_OVERLOAD' || err?.code === 'ANALYTICS_QUEUE_TIMEOUT';
}

function setOverloadBackoff(key) {
  refreshBackoffUntil.set(key, Date.now() + OVERLOAD_BACKOFF_MS);
  if (refreshBackoffUntil.size > MAX_REFRESH_TRACK_ENTRIES) {
    const oldest = refreshBackoffUntil.keys().next().value;
    if (oldest !== undefined) refreshBackoffUntil.delete(oldest);
  }
}

function shouldAttemptRefresh(key) {
  const now = Date.now();
  const until = refreshBackoffUntil.get(key) || 0;
  if (until > now) return false;
  if (until) refreshBackoffUntil.delete(key);
  const last = lastRefreshAttempt.get(key) || 0;
  return now - last >= MIN_REFRESH_INTERVAL_MS;
}

function resolveOptions(opts = {}) {
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const staleMs = opts.staleMs ?? Math.max(ttlMs * 5, DEFAULT_STALE_MS);
  if (staleMs <= ttlMs) {
    // stale deveria ser maior que fresco — se não for, corrige silenciosamente
    return { ttlMs, staleMs: ttlMs * 5 };
  }
  return { ttlMs, staleMs };
}

function validate(key, loader) {
  if (!key || typeof key !== 'string') {
    throw new Error('[cacheFirst] key deve ser uma string não-vazia');
  }
  if (typeof loader !== 'function') {
    throw new Error(`[cacheFirst] loader deve ser função (key="${key}")`);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// L1 (in-process)
// ═════════════════════════════════════════════════════════════════════════════
function l1Get(key) {
  const entry = l1Cache.get(key);
  if (!entry) return null;

  const age = Date.now() - entry.at;
  if (age > entry.staleMs) {
    l1Cache.delete(key);
    return null;
  }

  return {
    value: entry.value,
    // 'fresh' quando ainda dentro do TTL; 'stale' quando está na janela
    // de stale-while-revalidate (TTL expirou mas ainda pode servir).
    isFresh: age <= entry.ttlMs,
    isStale: age > entry.ttlMs && age <= entry.staleMs,
  };
}

function l1Set(key, value, ttlMs, staleMs, precomputedBytes = null) {
  // cap por entrada: agregações gigantes vão só para o L2 (Redis).
  // `precomputedBytes` evita estimateSize duplo no caminho de miss.
  const approxBytes = precomputedBytes ?? estimateSize(value);
  if (approxBytes > L1_MAX_ENTRY_BYTES) {
    l1Cache.delete(key);
    return;
  }

  l1Cache.delete(key);
  l1Cache.set(key, {
    value,
    at: Date.now(),
    ttlMs: ttlMs ?? DEFAULT_TTL_MS,
    staleMs: staleMs ?? Math.max((ttlMs ?? DEFAULT_TTL_MS) * 5, L1_DEFAULT_STALE_MS),
  });
  while (l1Cache.size > L1_MAX_ENTRIES) {
    const oldest = l1Cache.keys().next().value;
    if (oldest === undefined) break;
    l1Cache.delete(oldest);
  }
}

function l1Invalidate(key) {
  l1Cache.delete(key);
}

// ═════════════════════════════════════════════════════════════════════════════
// Size estimation — evita JSON.stringify de payloads gigantes
// ═════════════════════════════════════════════════════════════════════════════
function estimateSize(value) {
  if (value == null) return 0;
  try {
    if (typeof value === 'string') return value.length * 2;

    if (Array.isArray(value)) {
      if (value.length > FAST_SIZE_CHECK_THRESHOLD) {
        // Sample 100 itens para estimar sem serializar o array inteiro
        const sampleSize = Math.min(100, value.length);
        const sampleBytes = JSON.stringify(value.slice(0, sampleSize)).length;
        return Math.round((sampleBytes / sampleSize) * value.length);
      }
      return JSON.stringify(value).length;
    }
    if (typeof value === 'object' && Array.isArray(value.rows)) {
      const rows = value.rows;
      if (rows.length > FAST_SIZE_CHECK_THRESHOLD) {
        const sampleSize = Math.min(100, rows.length);
        const sampleBytes = JSON.stringify(rows.slice(0, sampleSize)).length;
        return Math.round((sampleBytes / sampleSize) * rows.length) + 200;
      }
    }

    return JSON.stringify(value).length;
  } catch {
    return Infinity;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Compressão L2
// ═════════════════════════════════════════════════════════════════════════════
function isCompressedEnvelope(v) {
  return (
    v != null &&
    typeof v === 'object' &&
    v[GZ_MARKER] === 1 &&
    typeof v.data === 'string'
  );
}

async function compressForL2(value, key) {
  if (!L2_COMPRESS_ENABLED) return null;
  try {
    const json = JSON.stringify(value);
    if (json == null || json.length > MAX_L2_COMPRESS_INPUT_BYTES) return null;
    // nível 1: ~3-5× mais rápido que nível 6. JSON comprime bem mesmo assim,
    // e a compressão fica no caminho do miss (usuário esperando a resposta).
    const buf = await gzipAsync(json, { level: 1 });
    const data = buf.toString('base64');
    // +60B do envelope JSON
    const l2Bytes = data.length + 60;
    if (l2Bytes > MAX_L2_BYTES) return { envelope: null, rawBytes: json.length, l2Bytes };
    return {
      envelope: { [GZ_MARKER]: 1, enc: 'gzip-base64', data },
      rawBytes: json.length,
      l2Bytes,
    };
  } catch (err) {
    stats.l2CompressFailures++;
    console.warn(
      `[cacheFirst] falha ao comprimir para L2 (key="${key}"):`,
      err?.message || err,
    );
    return null;
  }
}

async function decodeFromL2(v, key) {
  if (!isCompressedEnvelope(v)) return v;
  try {
    const buf = await gunzipAsync(Buffer.from(v.data, 'base64'));
    return JSON.parse(buf.toString('utf8'));
  } catch (err) {
    stats.l2DecompressFailures++;
    console.warn(
      `[cacheFirst] falha ao descomprimir L2 (key="${key}") — tratando como miss:`,
      err?.message || err,
    );
    return null;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Fast-fail cacheGet
// ═════════════════════════════════════════════════════════════════════════════
async function cacheGetSafe(key) {
  let timeoutId;
  try {
    const result = await Promise.race([
      cacheGet(key).catch(() => null),
      new Promise((resolve) => {
        timeoutId = setTimeout(
          () => resolve(TIMEOUT_SENTINEL),
          CACHE_GET_FAST_TIMEOUT_MS,
        );
      }),
    ]);
    if (result === TIMEOUT_SENTINEL) {
      stats.fastTimeouts++;
      return null;
    }
    return await decodeFromL2(result, key);
  } catch {
    return null;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// loadAndCache
// ═════════════════════════════════════════════════════════════════════════════
function loadAndCache(key, loader, opts, meta = { background: false }) {
  const { ttlMs, staleMs } = opts;

  return singleflight(`fetch:${key}`, async () => {
    try {
      // meta.background=true permite ao loader usar priority 'low'
      const t0 = Date.now();
      const value = await loader(meta);
      bumpBucket(prefixOf(key), 'loader', Date.now() - t0);

      const size = estimateSize(value);
      l1Set(key, value, ttlMs, staleMs, size);
      let l2Value = value;
      if (size > MAX_L2_BYTES) {
        const compressed = await compressForL2(value, key);
        if (compressed?.envelope) {
          stats.l2Compressed++;
          l2Value = compressed.envelope;
        } else {
          l2Value = null;
          stats.l2SkipsDueToSize++;
          const detail = compressed
            ? ` (comprimido: ${compressed.l2Bytes}B)`
            : '';
          console.warn(
            `[cacheFirst] payload ${size}B${detail} excede MAX_L2_BYTES=${MAX_L2_BYTES} — ` +
            `mantendo só L1 (key="${key}")`,
          );
        }
      }

      // Não persiste vazio no L2/stale: evita "travar" métricas em 0.
      if (isEmptyValue(value)) {
        l1Invalidate(key);
        l2Value = null;
      }

      if (l2Value != null) {
        try {
          await cacheSetMany([
            { key: staleKeyOf(key), value: l2Value, ttlMs: staleMs },
            { key, value: l2Value, ttlMs },
          ]);
        } catch (err) {
          stats.l2WriteFailures++;
          console.warn(
            `[cacheFirst] cacheSetMany falhou (key="${key}"):`,
            err?.message || err,
          );
        }
      }

      // Sucesso → libera o backoff desta key para futuras tentativas
      lastRefreshAttempt.delete(key);
      refreshBackoffUntil.delete(key);

      return value;
    } catch (err) {
      stats.loaderErrors++;
      bumpBucket(prefixOf(key), 'error');
      if (isOverload(err)) setOverloadBackoff(key);
      // Mantém o backoff ativo — próxima tentativa só após MIN_REFRESH_INTERVAL_MS
      throw err;
    }
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// Resolução interna
// ═════════════════════════════════════════════════════════════════════════════
function bgRefresh(key, loader, opts, label) {
  if (!shouldAttemptRefresh(key)) {
    stats.refreshesSkipped++;
    return;
  }
  trackRefreshAttempt(key);
  stats.refreshesTriggered++;
  // Fire-and-forget em prioridade baixa. singleflight deduplica.
  loadAndCache(key, loader, opts, { background: true }).catch((err) => {
    if (isOverload(err)) {
      stats.refreshesDeferredOverload++;
      console.warn(
        `[cacheFirst] ${label} adiado ${OVERLOAD_BACKOFF_MS / 1000}s por sobrecarga (key="${key}")`,
      );
      return;
    }
    console.error(`[cacheFirst] ${label} falhou (key="${key}"):`, err?.message || err);
  });
}

async function resolve(key, loader, opts) {
  const prefix = prefixOf(key);

  // ── 0. L1 in-process (fast path) ───────────────────────────
  const l1 = l1Get(key);
  if (l1 && !isEmptyValue(l1.value)) {
    if (l1.isFresh) {
      stats.l1Hits++;
      bumpBucket(prefix, 'hit');
      return { value: l1.value, source: 'l1' };
    }
    if (l1.isStale) {
      stats.l1StaleHits++;
      bumpBucket(prefix, 'stale');
      // Stale-while-revalidate em L1: retorna já + refresh em background
      bgRefresh(key, loader, opts, 'L1-stale bg refresh');
      return { value: l1.value, source: 'l1-stale' };
    }
  }

  // ── 1. cache fresco (Redis) ────────────────────────────────
  const fresh = await cacheGetSafe(key);
  if (fresh != null && !isEmptyValue(fresh)) {
    stats.freshHits++;
    bumpBucket(prefix, 'hit');
    // Popula L1 para próximo request evitar Redis
    l1Set(key, fresh, opts.ttlMs, opts.staleMs);
    return { value: fresh, source: 'fresh' };
  }

  // ── 2. cache stale + refresh em background ─────────────────
  const stale = await cacheGetSafe(staleKeyOf(key));
  if (stale != null && !isEmptyValue(stale)) {
    stats.staleHits++;
    bumpBucket(prefix, 'stale');
    l1Set(key, stale, opts.ttlMs, opts.staleMs);

    bgRefresh(key, loader, opts, 'refresh bg');

    return { value: stale, source: 'stale' };
  }

  // ── 3. cache vazio: espera o loader (singleflight) ─────────
  stats.misses++;
  bumpBucket(prefix, 'miss');
  try {
    const value = await loadAndCache(key, loader, opts);
    return { value, source: 'miss' };
  } catch (err) {
    // Sobrecarga do pool de analytics: NÃO propaga erro — serve stale
    // mesmo expirado (L1 e stale quente já foram checados acima).
    if (
      err?.code === 'ANALYTICS_OVERLOAD' ||
      err?.code === 'ANALYTICS_QUEUE_TIMEOUT'
    ) {
      const fallback = await cacheGetSafe(staleKeyOf(key));
      if (fallback != null && !isEmptyValue(fallback)) {
        stats.staleOverloadHits++;
        l1Set(key, fallback, opts.ttlMs, opts.staleMs);
        // Não dispara refresh — acabamos de falhar por sobrecarga.
        return { value: fallback, source: 'stale-overload' };
      }
      // Sem stale: registra para observabilidade e propaga
      console.warn(
        `[cacheFirst] sobrecarga em "${key}" sem stale disponível — propagando ${err.code}`,
      );
    }
    throw err;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// API PÚBLICA
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Cache-first com stale-while-revalidate + singleflight + L1 in-process.
 *
 * @template T
 * @param {string} key
 * @param {(meta?: { background: boolean }) => Promise<T>} loader
 * @param {{ ttlMs?: number, staleMs?: number }} [opts]
 * @returns {Promise<T>}
 */
export async function cacheFirst(key, loader, opts) {
  validate(key, loader);
  const resolved = resolveOptions(opts);
  const { value } = await resolve(key, loader, resolved);
  return value;
}

/**
 * Igual a cacheFirst, mas retorna `{ value, source }`.
 * Útil para endpoints que querem expor `X-Cache: HIT/STALE/MISS`.
 *
 * @template T
 * @param {string} key
 * @param {(meta?: { background: boolean }) => Promise<T>} loader
 * @param {{ ttlMs?: number, staleMs?: number }} [opts]
 * @returns {Promise<{ value: T, source: 'l1' | 'l1-stale' | 'fresh' | 'stale' | 'stale-overload' | 'miss' }>}
 */
export async function cacheFirstWithMeta(key, loader, opts) {
  validate(key, loader);
  const resolved = resolveOptions(opts);
  return resolve(key, loader, resolved);
}

/**
 * Força reload (ignora cache). Usado pelo warmup.js.
 * Se um load já está em voo para essa key, junta-se a ele
 * (graças ao singleflight) em vez de disparar outro.
 *
 * Invalida L1 antes do load para garantir que o novo valor
 * sobrescreve qualquer entrada antiga in-process.
 *
 * @template T
 * @param {string} key
 * @param {(meta?: { background: boolean }) => Promise<T>} loader
 * @param {{ ttlMs?: number, staleMs?: number }} [opts]
 * @returns {Promise<T>}
 */
export async function cacheRefresh(key, loader, opts) {
  validate(key, loader);
  const resolved = resolveOptions(opts);
  l1Invalidate(key);
  return loadAndCache(key, loader, resolved);
}

/**
 * Invalida uma key (remove L1 + fresh + stale do Redis + reseta backoff).
 * Use em endpoints de escrita quando os dados mudaram e você não
 * quer esperar o TTL expirar.
 *
 * @param {string} key
 * @returns {Promise<void>}
 */
export async function cacheInvalidate(key) {
  if (!key || typeof key !== 'string') return;
  lastRefreshAttempt.delete(key);
  refreshBackoffUntil.delete(key);
  l1Invalidate(key);
  await Promise.all([
    cacheDelete(key).catch(() => {}),
    cacheDelete(staleKeyOf(key)).catch(() => {}),
  ]);
}

// ═════════════════════════════════════════════════════════════════════════════
// Stats (hit ratio + p50/p95/p99 por prefixo de key)
// ═════════════════════════════════════════════════════════════════════════════
function pct(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(1));
}

export function cacheFirstStats() {
  const hits =
    stats.l1Hits +
    stats.l1StaleHits +
    stats.freshHits +
    stats.staleHits +
    stats.staleOverloadHits;
  const total = hits + stats.misses;
  const hitRatio = total > 0 ? Number((hits / total).toFixed(4)) : null;

  const byPrefix = {};
  for (const [prefix, b] of Object.entries(prefixStats)) {
    const sorted = [...b.loaderMs].sort((a, z) => a - z);
    const t = b.hits + b.staleHits + b.misses;
    byPrefix[prefix] = {
      hits: b.hits,
      staleHits: b.staleHits,
      misses: b.misses,
      errors: b.errors,
      hitRatio: t > 0 ? Number(((b.hits + b.staleHits) / t).toFixed(4)) : null,
      loaderMs: {
        p50: pct(sorted, 50),
        p95: pct(sorted, 95),
        p99: pct(sorted, 99),
        count: sorted.length,
      },
    };
  }

  return {
    ...stats,
    hitRatio,
    l1Size: l1Cache.size,
    l1MaxEntries: L1_MAX_ENTRIES,
    l1MaxEntryBytes: L1_MAX_ENTRY_BYTES,
    trackedRefreshKeys: lastRefreshAttempt.size,
    overloadBackoffKeys: refreshBackoffUntil.size,
    totalRequests: total,
    byPrefix,
    limits: {
      maxL2Bytes: MAX_L2_BYTES,
      fastGetTimeoutMs: CACHE_GET_FAST_TIMEOUT_MS,
      minRefreshIntervalMs: MIN_REFRESH_INTERVAL_MS,
      overloadBackoffMs: OVERLOAD_BACKOFF_MS,
    },
  };
}