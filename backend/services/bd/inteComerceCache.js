// backend/services/inteComerceCache.js
//
// Cache in-memory com:
//   • TTL curto (fresh) + stale-while-revalidate (background refresh)
//   • Deduplicação de fetches concorrentes (inFlight)
//   • Eviction LRU-ish quando passa de MAX_ENTRIES
//   • Métricas (hits / misses / stale / joins / evictions / errors)
//     expostas via getCacheStats()
//
// Variáveis de ambiente:
//   INTE_COMERCE_CACHE_MAX        — capacidade máxima de entries (default 500)
//   INTE_COMERCE_CACHE_SLOW_MS    — limiar em ms para logar "fetcher lento" (default 3000)
//   INTE_COMERCE_CACHE_TTL_MS     — TTL padrão "fresh" (default 5 min)
//   INTE_COMERCE_CACHE_STALE_MS   — janela stale-while-revalidate (default 1h)

export const DEFAULT_TTL_MS = Math.max(
  0,
  Number(process.env.INTE_COMERCE_CACHE_TTL_MS) || 5 * 60_000,
);
export const DEFAULT_STALE_MS = Math.max(
  DEFAULT_TTL_MS,
  Number(process.env.INTE_COMERCE_CACHE_STALE_MS) || 60 * 60_000,
);

// 100 → 500. Com raw-v2 + hubspot-overview + stage-counts + assinaturas-funil
// + ganhos-ref-v4 + protocolados-ref-v4 + métricas canônicas (assinados,
// ganhos, protocolados, emitidos, desqualificados), 100 entradas estouravam
// rapidamente e o cache evictava dados ainda válidos.
const MAX_ENTRIES = Math.max(10, Number(process.env.INTE_COMERCE_CACHE_MAX) || 500);
const SLOW_FETCH_LOG_MS = Math.max(0, Number(process.env.INTE_COMERCE_CACHE_SLOW_MS) || 3_000);

const cache = new Map();
const inFlight = new Map();

const stats = {
  hits: 0,          // entrada fresca (< ttl)
  staleHits: 0,     // entrada stale (ttl <= age < staleMs) devolvida + refresh em bg
  misses: 0,        // entrada inexistente OU expirada além do staleMs
  inFlightJoins: 0, // quantas chamadas se juntaram a um fetch já em voo
  evictions: 0,     // entradas removidas por exceder MAX_ENTRIES
  errors: 0,        // fetchers que rejeitaram
};

function store(key, data) {
  cache.delete(key); // reposiciona como MRU antes do set
  cache.set(key, { data, at: Date.now(), refreshing: false });
  while (cache.size > MAX_ENTRIES) {
    cache.delete(cache.keys().next().value);
    stats.evictions++;
  }
}

function load(key, fetcher) {
  const pending = inFlight.get(key);
  if (pending) {
    stats.inFlightJoins++;
    return pending;
  }

  const t0 = Date.now();
  const request = Promise.resolve()
    .then(fetcher)
    .then((data) => {
      store(key, data);
      return data;
    })
    .catch((error) => {
      stats.errors++;
      throw error;
    })
    .finally(() => {
      inFlight.delete(key);
      const elapsed = Date.now() - t0;
      if (elapsed > SLOW_FETCH_LOG_MS) {
        console.warn(
          `[inte-comerce-cache] fetcher lento: ${key} (${elapsed}ms)`,
        );
      }
    });

  inFlight.set(key, request);
  return request;
}

export async function cached(key, fetcher, options = {}) {
  const forceRefresh = options.forceRefresh === true;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;

  // Refresh manual: sempre dispara fetch; inFlight dedupa cliques repetidos.
  if (forceRefresh) {
    return load(key, fetcher);
  }

  const entry = cache.get(key);
  const age = entry ? Date.now() - entry.at : Infinity;

  if (entry && age < ttlMs) {
    stats.hits++;
    return entry.data;
  }

  if (entry && age < staleMs) {
    stats.staleHits++;
    if (!entry.refreshing) {
      entry.refreshing = true;
      void load(key, fetcher).catch((error) => {
        entry.refreshing = false;
        console.error(
          '[inte-comerce-cache] Atualização em segundo plano falhou:',
          error instanceof Error ? error.message : String(error),
        );
      });
    }
    return entry.data;
  }

  stats.misses++;
  return load(key, fetcher);
}

/**
 * Invalida uma chave específica do cache.
 *
 * Observação: NÃO cancela um fetch já em voo (inFlight). Se houver um
 * `load()` pendente para essa chave, ele vai re-popular o cache quando
 * terminar. Use forceRefresh na próxima leitura se precisar de dados
 * pós-invalidação garantidamente novos.
 */
export function invalidate(key) {
  cache.delete(key);
}

/** Estatísticas de operação do cache (para diagnóstico/log/métricas). */
export function getCacheStats() {
  return {
    ...stats,
    entries: cache.size,
    inFlight: inFlight.size,
    maxEntries: MAX_ENTRIES,
    hitRate:
      stats.hits + stats.staleHits + stats.misses > 0
        ? (stats.hits + stats.staleHits) /
          (stats.hits + stats.staleHits + stats.misses)
        : 0,
  };
}

/** Reseta somente os contadores (não apaga entradas). */
export function resetCacheStats() {
  for (const k of Object.keys(stats)) stats[k] = 0;
}

/** Limpa tudo: entries + inFlight + estatísticas. Útil em testes/restart. */
export function clearCache() {
  cache.clear();
  inFlight.clear();
  resetCacheStats();
}