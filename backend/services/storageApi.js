const DEFAULT_TIMEOUT_MS = 180_000;

function getConfig() {
  const baseUrl = String(process.env.MADM_ARMAZENAMENTO_API_URL || "").trim();
  const token = String(process.env.MADM_ARMAZENAMENTO_API_TOKEN || "").trim();
  if (!baseUrl || !token) {
    throw new Error(
      "Configure MADM_ARMAZENAMENTO_API_URL e MADM_ARMAZENAMENTO_API_TOKEN para consultar métricas.",
    );
  }
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("MADM_ARMAZENAMENTO_API_URL não é uma URL válida.");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("MADM_ARMAZENAMENTO_API_URL deve usar HTTP ou HTTPS.");
  }
  return { baseUrl: url, token };
}

function getTimeoutMs() {
  const configured = Number(process.env.MADM_ARMAZENAMENTO_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_TIMEOUT_MS;
}

async function request(path, payload, method = "POST") {
  const { baseUrl, token } = getConfig();
  const url = new URL(path, baseUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), getTimeoutMs());
  try {
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(payload ? { "Content-Type": "application/json" } : {}),
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      signal: controller.signal,
    });
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error(`Resposta inválida do MADM_armazenamento (HTTP ${response.status}).`);
    }
    if (!response.ok) {
      const error = new Error(result.error || `MADM_armazenamento retornou HTTP ${response.status}.`);
      error.code = result.code || (response.status === 503 ? "STORAGE_API_UNAVAILABLE" : undefined);
      error.statusCode = response.status;
      throw error;
    }
    return result;
  } catch (error) {
    if (error.name === "AbortError") {
      const timeoutError = new Error(`Timeout ao consultar MADM_armazenamento após ${getTimeoutMs()} ms.`);
      timeoutError.code = "ETIMEDOUT";
      throw timeoutError;
    }
    if (error instanceof TypeError && !error.statusCode) {
      const connectionError = new Error(`Falha de comunicação com MADM_armazenamento: ${error.message}`);
      connectionError.code = "STORAGE_API_UNAVAILABLE";
      throw connectionError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function queryPayload(query, values, options = {}) {
  const statementTimeoutMs = options.statementTimeoutMs;
  if (typeof query === "string") {
    return {
      sql: query,
      params: values || [],
      ...(statementTimeoutMs !== undefined ? { statementTimeoutMs } : {}),
    };
  }
  if (!query || typeof query.text !== "string") {
    throw new TypeError("Consulta de métricas inválida.");
  }
  return {
    sql: query.text,
    params: query.values || values || [],
    ...(statementTimeoutMs !== undefined ? { statementTimeoutMs } : {}),
  };
}

export async function storageQuery(query, values = [], options = {}) {
  const result = await request("/api/metrics/query", queryPayload(query, values, options));
  if (!Array.isArray(result.rows)) {
    throw new Error("Resposta do MADM_armazenamento sem a lista de resultados esperada.");
  }
  return { rows: result.rows, rowCount: result.rowCount };
}

export async function storageConnect() {
  const created = await request("/api/metrics/session", {});
  if (!created.sessionId) {
    throw new Error("MADM_armazenamento não retornou o identificador da sessão de métricas.");
  }
  let released = false;
  return {
    async query(query, values) {
      if (released) throw new Error("Sessão de métricas já encerrada.");
      const result = await request(
        `/api/metrics/session/${created.sessionId}`,
        queryPayload(query, values),
      );
      if (!Array.isArray(result.rows)) {
        throw new Error("Resposta do MADM_armazenamento sem a lista de resultados esperada.");
      }
      return { rows: result.rows, rowCount: result.rowCount };
    },
    async release() {
      if (released) return;
      released = true;
      await request(`/api/metrics/session/${created.sessionId}`, undefined, "DELETE");
    },
  };
}

export const storageAnalyticsPool = Object.freeze({
  query: storageQuery,
  connect: storageConnect,
});
