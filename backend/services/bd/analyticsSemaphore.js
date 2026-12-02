// backend/services/bd/analyticsSemaphore.js
import { storageQuery as rawQuery } from '../storageApi.js';

const HIGH_MAX_INFLIGHT = Number(process.env.ANALYTICS_MAX_INFLIGHT) || 3;
const HIGH_MAX_QUEUE    = Number(process.env.ANALYTICS_MAX_QUEUE)    || 30;
const LOW_MAX_INFLIGHT  = Number(process.env.ANALYTICS_LOW_MAX_INFLIGHT)  || 2;
const LOW_MAX_QUEUE     = Number(process.env.ANALYTICS_LOW_MAX_QUEUE)     || 20;
const QUEUE_WAIT_MS     = Number(process.env.ANALYTICS_QUEUE_WAIT_MS)     || 5_000;
const STATEMENT_TIMEOUT_MS = Number(process.env.DB_ANALYTICS_STATEMENT_TIMEOUT_MS) || 20_000;

function makeLane(maxInflight, maxQueue) {
  return { maxInflight, maxQueue, inflight: 0, waiters: [] };
}

const HIGH = makeLane(HIGH_MAX_INFLIGHT, HIGH_MAX_QUEUE);
const LOW  = makeLane(LOW_MAX_INFLIGHT,  LOW_MAX_QUEUE);

function acquire(lane) {
  if (lane.inflight < lane.maxInflight) {
    lane.inflight++;
    return Promise.resolve();
  }
  if (lane.waiters.length >= lane.maxQueue) {
    return Promise.reject(Object.assign(
      new Error('[analytics] sobrecarga — fila cheia'),
      { code: 'ANALYTICS_OVERLOAD' },
    ));
  }
  return new Promise((resolve, reject) => {
    const entry = () => {
      clearTimeout(t);
      lane.inflight++;
      resolve();
    };
    const t = setTimeout(() => {
      const i = lane.waiters.indexOf(entry);
      if (i >= 0) lane.waiters.splice(i, 1);
      reject(Object.assign(
        new Error(`[analytics] timeout na fila (${QUEUE_WAIT_MS}ms)`),
        { code: 'ANALYTICS_QUEUE_TIMEOUT' },
      ));
    }, QUEUE_WAIT_MS);
    lane.waiters.push(entry);
  });
}

function release(lane) {
  lane.inflight--;
  const next = lane.waiters.shift();
  if (next) next();
}

// ─── Normalização de erros de pg ─────────────────────────────────────────────
// O cacheFirst só sabe servir stale quando vê `code: ANALYTICS_OVERLOAD`.
// Erros crus do `pg` (pool saturado, timeout, connection killed) precisam
// ser mapeados, senão viram 500 para o usuário em vez de servir stale.
function normalizePgError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');

  // Já é nosso
  if (code === 'ANALYTICS_OVERLOAD' || code === 'ANALYTICS_QUEUE_TIMEOUT') {
    return err;
  }

  // Erros transitórios de pool/conexão — tratados como overload
  const isTransient =
    code === 'ETIMEDOUT' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENOTFOUND' ||
    code === 'STORAGE_API_UNAVAILABLE' ||
    code === '57014' ||   // query_canceled / statement timeout
    code === '57P01' ||   // admin_shutdown
    code === '57P02' ||   // crash_shutdown
    code === '57P03' ||   // cannot_connect_now
    code === '08000' ||   // connection_exception
    code === '08003' ||   // connection_does_not_exist
    code === '08006' ||   // connection_failure
    /Connection terminated/i.test(msg) ||
    /Query read timeout/i.test(msg) ||
    /timeout exceeded when trying to connect/i.test(msg) ||
    /cannot acquire connection/i.test(msg) ||
    /timeout.*connect/i.test(msg);

  if (isTransient) {
    const wrapped = new Error(`[analytics] transitório: ${msg}`);
    wrapped.code = 'ANALYTICS_OVERLOAD';
    wrapped.cause = err;
    return wrapped;
  }

  return err;
}

/**
 * @param {string} text
 * @param {any[]} params
 * @param {'high'|'low'} [priority='high']
 * @param {{ statementTimeoutMs?: number }} [opts]
 */
export async function analyticsQuery(text, params, priority = 'high', opts = {}) {
  const statementTimeoutMs = opts.statementTimeoutMs ?? STATEMENT_TIMEOUT_MS;
  return withAnalyticsPermit(
    () => rawQuery(text, params, { statementTimeoutMs }),
    priority,
  );
}

/** Keeps one analytics slot for the full lifetime of a multi-query operation. */
export async function withAnalyticsPermit(fn, priority = 'high') {
  const lane = priority === 'low' ? LOW : HIGH;
  await acquire(lane);
  try {
    return await fn();
  } catch (err) {
    throw normalizePgError(err);
  } finally {
    release(lane);
  }
}

export function analyticsSemaphoreStats() {
  return {
    high: {
      inflight: HIGH.inflight, queued: HIGH.waiters.length,
      maxInflight: HIGH.maxInflight, maxQueue: HIGH.maxQueue,
    },
    low: {
      inflight: LOW.inflight, queued: LOW.waiters.length,
      maxInflight: LOW.maxInflight, maxQueue: LOW.maxQueue,
    },
    queueWaitMs: QUEUE_WAIT_MS,
  };
}