// backend/services/inteComerceCache.js — dentro de load()

const request = Promise.resolve()
  .then(fetcher)
  .then((data) => {
    store(key, data);
    return data;
  })
  .catch((error) => {
    stats.errors++;
    // ← NOVO: se há qualquer entrada (mesmo stale expirado), usa como fallback
    const fallback = cache.get(key);
    if (fallback && fallback.data != null) {
      stats.staleOverloadFallbacks = (stats.staleOverloadFallbacks || 0) + 1;
      console.warn(
        `[inte-comerce-cache] fetcher falhou em "${key}", servindo stale expirado: ${error.message}`
      );
      // Não re-lança. Retorna o que tiver.
      return fallback.data;
    }
    throw error;
  })
  .finally(() => {
    inFlight.delete(key);
    /* ... */
  });