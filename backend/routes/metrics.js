import express from 'express';
import { createHash } from 'node:crypto';
import db from '../services/bd/db.js';
import {
  resolveNomesPorEquipe,
  loadEmitidos,
  loadAssinados,
  loadProtocolados,
  loadGanhos,
  loadPerdidos,
  loadLeadsRecebidosGran,
  loadLeadsRecebidosAgg,
  loadLigacoes,
  loadLigacoesTabulacoes,
  loadLigacoesProdutivas,
  loadLeadsStages,
  loadLeadsStagesCatalog,
  loadWeekly,
  loadAssinadosDiarioPorEquipe,
  loadAssinadosDiarioColaborador,
  loadDemanda,
} from '../services/bd/metricsLoaders.js';

const router = express.Router();

// ═════════════════════════════════════════════════════════════════════════════
// HELPERS
// ═════════════════════════════════════════════════════════════════════════════

function requireAuth(req, res, next) {
  if (!req.session.isAuthenticated || !req.session.userId) {
    return res.status(401).json({ success: false, error: 'Não autenticado' });
  }
  next();
}

async function getColaboradorNomeFromId(colaboradorId) {
  return null;
}

// ← recebe o objeto query (não o req) e normaliza o nome
async function resolveColaboradorNome(query) {
  const raw = query.colaborador;
  if (raw) return normalize(raw);
  if (query.colaboradorId) {
    const nome = await getColaboradorNomeFromId(query.colaboradorId);
    if (nome) return normalize(nome);
  }
  return null;
}

function normalize(str) {
  return (str || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function applyColaboradorFilter(rows, colaboradorNome, keyCandidates = ['colaborador', 'agent_name']) {
  if (!colaboradorNome) return rows;
  const normFilter = normalize(colaboradorNome);
  const filterTokens = normFilter.split(/\s+/).filter(Boolean);

  const exact = rows.filter(row => {
    for (const key of keyCandidates) {
      const raw = row[key];
      if (!raw) continue;
      if (normalize(raw) === normFilter) return true;
    }
    return false;
  });
  if (exact.length > 0) return exact;

  return rows.filter(row => {
    for (const key of keyCandidates) {
      const raw = row[key];
      if (!raw) continue;
      const rowTokens = new Set(normalize(raw).split(/\s+/).filter(Boolean));
      if (filterTokens.every(token => rowTokens.has(token))) return true;
    }
    return false;
  });
}

function filterByNomesEquipe(rows, nomesEquipe, keyCandidates = ['colaborador', 'agent_name']) {
  if (!Array.isArray(nomesEquipe) || nomesEquipe.length === 0) return [];
  const normNomes = nomesEquipe.map(n => ({
    full: normalize(n),
    tokens: normalize(n).split(/\s+/).filter(Boolean),
  }));
  return rows.filter(row => {
    for (const key of keyCandidates) {
      const raw = row[key];
      if (!raw) continue;
      const normRow = normalize(raw);
      const rowTokens = new Set(normRow.split(/\s+/).filter(Boolean));
      for (const nome of normNomes) {
        if (nome.full === normRow) return true;
        if (nome.tokens.every(t => rowTokens.has(t))) return true;
      }
    }
    return false;
  });
}

function normalizeMode(rawMode) {
  const mode = String(rawMode || 'producao').toLowerCase();
  if (!['producao', 'safra'].includes(mode)) return null;
  return mode;
}

// ═════════════════════════════════════════════════════════════════════════════
// PRESETS DE PERÍODO — chaves canônicas p/ hit entre usuários e entre dias
// ═════════════════════════════════════════════════════════════════════════════
// Retorna { start, end } no formato YYYY-MM-DD, semântica [start, end):
// end sempre é o dia seguinte ao último dia incluído.
// `range` tem prioridade sobre `start`/`end` explícitos.
function resolveRange(query) {
  const range = String(query.range || '').toLowerCase();
  if (!range) return null;

  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const iso = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

  if (range === 'this_month') {
    const y = now.getUTCFullYear(), m = now.getUTCMonth();
    return {
      start: iso(new Date(Date.UTC(y, m, 1))),
      end:   iso(new Date(Date.UTC(y, m + 1, 1))),
    };
  }
  if (range === 'last_7d') {
    const y = now.getUTCFullYear(), m = now.getUTCMonth(), d = now.getUTCDate();
    return {
      start: iso(new Date(Date.UTC(y, m, d - 6))),
      end:   iso(new Date(Date.UTC(y, m, d + 1))),
    };
  }
  if (range === 'last_30d') {
    const y = now.getUTCFullYear(), m = now.getUTCMonth(), d = now.getUTCDate();
    return {
      start: iso(new Date(Date.UTC(y, m, d - 29))),
      end:   iso(new Date(Date.UTC(y, m, d + 1))),
    };
  }
  if (range === 'this_quarter') {
    const y = now.getUTCFullYear();
    const q = Math.floor(now.getUTCMonth() / 3);
    return {
      start: iso(new Date(Date.UTC(y, q * 3, 1))),
      end:   iso(new Date(Date.UTC(y, q * 3 + 3, 1))),
    };
  }
  return null;
}

// ═════════════════════════════════════════════════════════════════════════════
// ETag + 304 — corta tráfego de resposta para clientes que revalidam
// ═════════════════════════════════════════════════════════════════════════════
function sendWithEtag(req, res, payload, cacheControl = 'private, max-age=0, must-revalidate') {
  const body = JSON.stringify(payload);
  const etag = '"' + createHash('md5').update(body).digest('hex') + '"';
  res.set('ETag', etag);
  res.set('Cache-Control', cacheControl);
  if (req.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }
  res.type('application/json').send(body);
}

// ═════════════════════════════════════════════════════════════════════════════
// Parse de paginação (usado em /demanda-*)
// ═════════════════════════════════════════════════════════════════════════════
function parsePagination(query, { defaultLimit = 200, maxLimit = 2000 } = {}) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit, 10) || defaultLimit));
  return { page, limit, offset: (page - 1) * limit };
}

// ═════════════════════════════════════════════════════════════════════════════
// ROTAS
// ═════════════════════════════════════════════════════════════════════════════

// ─── EMITIDOS ────────────────────────────────────────────────────────────────
router.get('/emitidos', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const start = preset?.start ?? req.query.start;
    const end   = preset?.end   ?? req.query.end;
    const { equipe, produto, granularity, mode } = req.query;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use ?range=)' });
    }
    const modeNorm = normalizeMode(mode);
    if (!modeNorm) {
      return res.status(400).json({ success: false, error: "mode deve ser 'producao' ou 'safra'" });
    }

    const colaboradorNome = await resolveColaboradorNome(req.query);
    const rows = await loadEmitidos({ start, end, equipe, produto, granularity, mode: modeNorm });

    sendWithEtag(req, res, {
      success: true,
      mode: modeNorm,
      data: applyColaboradorFilter(rows, colaboradorNome, ['colaborador']),
    });
  } catch (err) {
    console.error('Erro em /emitidos:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── ASSINADOS ───────────────────────────────────────────────────────────────
router.get('/assinados', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const start = preset?.start ?? req.query.start;
    const end   = preset?.end   ?? req.query.end;
    const { equipe, produto, granularity, mode } = req.query;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use ?range=)' });
    }
    const modeNorm = normalizeMode(mode);
    if (!modeNorm) {
      return res.status(400).json({ success: false, error: "mode deve ser 'producao' ou 'safra'" });
    }

    const colaboradorNome = await resolveColaboradorNome(req.query);
    const rows = await loadAssinados({ start, end, equipe, produto, granularity, mode: modeNorm });

    sendWithEtag(req, res, {
      success: true,
      mode: modeNorm,
      data: applyColaboradorFilter(rows, colaboradorNome, ['colaborador']),
    });
  } catch (err) {
    console.error('Erro em /assinados:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── ASSINADOS DIÁRIO POR EQUIPE ─────────────────────────────────────────────
router.get('/assinados-diario-por-equipe', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const inicio = preset?.start ?? req.query.inicio;
    const fim    = preset?.end   ?? req.query.fim;
    const { equipe } = req.query;

    if (!inicio || !fim) {
      return res.status(400).json({ success: false, error: 'inicio e fim obrigatórios (ou use ?range=)' });
    }

    const rows = await loadAssinadosDiarioPorEquipe({ inicio, fim, equipe });

    sendWithEtag(req, res, { success: true, data: rows });
  } catch (err) {
    console.error('Erro em /assinados-diario-por-equipe:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── ASSINADOS DIÁRIO POR COLABORADOR ────────────────────────────────────────
router.get('/assinados-diario-colaborador', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const inicio = preset?.start ?? req.query.inicio;
    const fim    = preset?.end   ?? req.query.fim;

    if (!inicio || !fim) {
      return res.status(400).json({ success: false, error: 'inicio e fim obrigatórios (ou use ?range=)' });
    }

    const rows = await loadAssinadosDiarioColaborador({ inicio, fim });

    sendWithEtag(req, res, { success: true, data: rows });
  } catch (err) {
    console.error('Erro em /assinados-diario-colaborador:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── PROTOCOLADOS ────────────────────────────────────────────────────────────
router.get('/protocolados', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const start = preset?.start ?? req.query.start;
    const end   = preset?.end   ?? req.query.end;
    const { equipe, produto, granularity, mode } = req.query;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use ?range=)' });
    }
    const modeNorm = normalizeMode(mode);
    if (!modeNorm) {
      return res.status(400).json({ success: false, error: "mode deve ser 'producao' ou 'safra'" });
    }

    const colaboradorNome = await resolveColaboradorNome(req.query);
    const rows = await loadProtocolados({ start, end, equipe, produto, granularity, mode: modeNorm });

    sendWithEtag(req, res, {
      success: true,
      mode: modeNorm,
      data: applyColaboradorFilter(rows, colaboradorNome, ['colaborador']),
    });
  } catch (err) {
    console.error('Erro em /protocolados:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── GANHOS ──────────────────────────────────────────────────────────────────
router.get('/ganhos', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const start = preset?.start ?? req.query.start;
    const end   = preset?.end   ?? req.query.end;
    const { equipe, produto, granularity, demanda, mode } = req.query;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use ?range=)' });
    }
    const modeNorm = normalizeMode(mode);
    if (!modeNorm) {
      return res.status(400).json({ success: false, error: "mode deve ser 'producao' ou 'safra'" });
    }

    const colaboradorNome = await resolveColaboradorNome(req.query);
    const rows = await loadGanhos({ start, end, equipe, produto, granularity, demanda, mode: modeNorm });

    sendWithEtag(req, res, {
      success: true,
      mode: modeNorm,
      data: applyColaboradorFilter(rows, colaboradorNome, ['colaborador']),
    });
  } catch (err) {
    console.error('Erro em /ganhos:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── PERDIDOS ────────────────────────────────────────────────────────────────
router.get('/perdidos', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const start = preset?.start ?? req.query.start;
    const end   = preset?.end   ?? req.query.end;
    const { equipe, produto, granularity } = req.query;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use ?range=)' });
    }

    const colaboradorNome = await resolveColaboradorNome(req.query);
    const rows = await loadPerdidos({ start, end, equipe, produto, granularity });

    sendWithEtag(req, res, {
      success: true,
      data: applyColaboradorFilter(rows, colaboradorNome, ['colaborador']),
    });
  } catch (err) {
    console.error('Erro em /perdidos:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── LEADS RECEBIDOS ─────────────────────────────────────────────────────────
router.get('/leads-recebidos', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const start = preset?.start ?? req.query.start;
    const end   = preset?.end   ?? req.query.end;
    const { equipe, produto, granularity } = req.query;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use ?range=)' });
    }

    const colaboradorNome = await resolveColaboradorNome(req.query);

    if (granularity) {
      const rows = await loadLeadsRecebidosGran({ start, end, equipe, produto, granularity });
      return sendWithEtag(req, res, {
        success: true,
        data: applyColaboradorFilter(rows, colaboradorNome, ['colaborador']),
      });
    }

    const rows = await loadLeadsRecebidosAgg({ start, end, equipe, produto });
    return sendWithEtag(req, res, {
      success: true,
      data: applyColaboradorFilter(rows, colaboradorNome, ['colaborador']),
    });
  } catch (err) {
    console.error('Erro em /leads-recebidos:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── LIGAÇÕES ────────────────────────────────────────────────────────────────
router.get('/ligacoes', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const start = preset?.start ?? req.query.start;
    const end   = preset?.end   ?? req.query.end;
    const { equipe, colaborador, granularity } = req.query;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use ?range=)' });
    }

    let rows = await loadLigacoes({ start, end, granularity });

    if (equipe && equipe !== 'todas') {
      const nomesEquipe = await resolveNomesPorEquipe(equipe);
      rows = filterByNomesEquipe(rows, nomesEquipe, ['colaborador', 'agent_name']);
    }
    rows = applyColaboradorFilter(rows, colaborador, ['colaborador', 'agent_name']);

    sendWithEtag(req, res, { success: true, data: rows });
  } catch (err) {
    console.error('Erro em /ligacoes:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/ligacoes/tabulacoes', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const start = preset?.start ?? req.query.start;
    const end   = preset?.end   ?? req.query.end;
    const { equipe, colaborador, categoria } = req.query;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use ?range=)' });
    }

    let filtered = await loadLigacoesTabulacoes({ start, end, categoria });

    if (equipe && equipe !== 'todas') {
      const nomesEquipe = await resolveNomesPorEquipe(equipe);
      filtered = filterByNomesEquipe(filtered, nomesEquipe, ['colaborador', 'agent_name']);
    }
    filtered = applyColaboradorFilter(filtered, colaborador, ['colaborador', 'agent_name']);

    const agg = new Map();
    filtered.forEach(row => {
      const k = row.tabulacao;
      agg.set(k, (agg.get(k) || 0) + (Number(row.total) || 0));
    });
    const data = Array.from(agg.entries())
      .map(([tabulacao, total]) => ({ tabulacao, total }))
      .sort((a, b) => b.total - a.total || a.tabulacao.localeCompare(b.tabulacao));

    sendWithEtag(req, res, { success: true, data });
  } catch (err) {
    console.error('Erro em /ligacoes/tabulacoes:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

router.get('/ligacoes-produtivas', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const start = preset?.start ?? req.query.start;
    const end   = preset?.end   ?? req.query.end;
    const { equipe, colaborador } = req.query;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use ?range=)' });
    }

    const rows = await loadLigacoesProdutivas({ start, end, equipe, colaborador });

    res.json({ success: true, total: Number(rows[0]?.total) || 0 });
  } catch (err) {
    console.error('Erro em /ligacoes-produtivas:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── LEADS POR ETAPA ─────────────────────────────────────────────────────────
router.get('/leads/stages', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const start = preset?.start ?? req.query.start;
    const end   = preset?.end   ?? req.query.end;
    const { equipe, produto } = req.query;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use ?range=)' });
    }

    const colaboradorNome = await resolveColaboradorNome(req.query);
    const rows = await loadLeadsStages({ start, end, equipe, produto });

    sendWithEtag(req, res, {
      success: true,
      data: applyColaboradorFilter(rows, colaboradorNome, ['colaborador']),
    });
  } catch (err) {
    console.error('Erro em /leads/stages:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/leads/stages/catalog', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const start = preset?.start ?? req.query.start;
    const end   = preset?.end   ?? req.query.end;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use ?range=)' });
    }

    const rows = await loadLeadsStagesCatalog({ start, end });

    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Erro em /leads/stages/catalog:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── PERFORMANCE SEMANAL ─────────────────────────────────────────────────────
router.get('/weekly', requireAuth, async (req, res) => {
  try {
    const preset = resolveRange(req.query);
    const start = preset?.start ?? req.query.start;
    const end   = preset?.end   ?? req.query.end;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use ?range=)' });
    }

    try {
      const rows = await loadWeekly({ start, end });
      return sendWithEtag(req, res, { success: true, data: rows });
    } catch (innerErr) {
      console.error('Erro em /weekly (fallback mock):', innerErr.message);
      // ← em produção, propaga o erro real; mock só em dev
      if (process.env.NODE_ENV === 'production') throw innerErr;
      const mock = [
        { semana: '2026-05-04', vendas: 0, meta: 5 },
        { semana: '2026-05-11', vendas: 0, meta: 5 },
        { semana: '2026-05-18', vendas: 0, meta: 5 },
        { semana: '2026-05-25', vendas: 0, meta: 5 },
      ];
      return sendWithEtag(req, res, { success: true, data: mock, _mock: true });
    }
  } catch (err) {
    console.error('Erro em /weekly:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── DASHBOARD — batch de métricas em 1 round-trip ───────────────────────────
// Aceita start/end ou range, mais equipe/produto/mode/granularity.
// Retorna { emitidos, assinados, ganhos, perdidos } em paralelo.
// Reaproveita todas as entradas de cache existentes — não duplica carga no DB.
router.post('/dashboard/metrics', requireAuth, async (req, res) => {
  try {
    const params = { ...(req.query || {}), ...(req.body || {}) };
    const preset = resolveRange(params);
    const start = preset?.start ?? params.start;
    const end   = preset?.end   ?? params.end;
    const { equipe, produto, granularity, mode } = params;

    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start e end obrigatórios (ou use range=)' });
    }
    const modeNorm = normalizeMode(mode);
    if (!modeNorm) {
      return res.status(400).json({ success: false, error: "mode deve ser 'producao' ou 'safra'" });
    }

    const colaboradorNome = await resolveColaboradorNome(params);

    const [emitidos, assinados, ganhos, perdidos] = await Promise.all([
      loadEmitidos  ({ start, end, equipe, produto, granularity, mode: modeNorm }),
      loadAssinados ({ start, end, equipe, produto, granularity, mode: modeNorm }),
      loadGanhos    ({ start, end, equipe, produto, granularity, mode: modeNorm }),
      loadPerdidos  ({ start, end, equipe, produto, granularity }),
    ]);

    sendWithEtag(req, res, {
      success: true,
      mode: modeNorm,
      start, end,
      data: {
        emitidos:  applyColaboradorFilter(emitidos,  colaboradorNome, ['colaborador']),
        assinados: applyColaboradorFilter(assinados, colaboradorNome, ['colaborador']),
        ganhos:    applyColaboradorFilter(ganhos,    colaboradorNome, ['colaborador']),
        perdidos:  applyColaboradorFilter(perdidos,  colaboradorNome, ['colaborador']),
      },
    });
  } catch (err) {
    console.error('Erro em /dashboard/metrics:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── DEMANDA ─────────────────────────────────────────────────────────────────
router.get('/demanda-atual', requireAuth, async (req, res) => {
  try {
    const { equipe, produto } = req.query;
    const { page, limit, offset } = parsePagination(req.query);
    const colaboradorNome = await resolveColaboradorNome(req.query);

    const rows = await loadDemanda({ tipo: 'atual', equipe, produto });
    const filtered = applyColaboradorFilter(rows, colaboradorNome, ['colaborador']);

    const total = filtered.length;
    const data = filtered.slice(offset, offset + limit);

    sendWithEtag(req, res, {
      success: true,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      data,
    });
  } catch (err) {
    console.error('Erro em /demanda-atual:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/demanda-reprimida', requireAuth, async (req, res) => {
  try {
    const { equipe, produto } = req.query;
    const { page, limit, offset } = parsePagination(req.query);
    const colaboradorNome = await resolveColaboradorNome(req.query);

    const rows = await loadDemanda({ tipo: 'reprimida', equipe, produto });
    const filtered = applyColaboradorFilter(rows, colaboradorNome, ['colaborador']);

    const total = filtered.length;
    const data = filtered.slice(offset, offset + limit);

    sendWithEtag(req, res, {
      success: true,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      data,
    });
  } catch (err) {
    console.error('Erro em /demanda-reprimida:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/demanda-resumo', requireAuth, async (req, res) => {
  try {
    const { equipe, produto } = req.query;
    const colaboradorNome = await resolveColaboradorNome(req.query);

    const [atualRows, reprimidaRows] = await Promise.all([
      loadDemanda({ tipo: 'atual', equipe, produto }),
      loadDemanda({ tipo: 'reprimida', equipe, produto }),
    ]);

    const agg = (rows) => {
      const map = new Map();
      for (const r of rows) {
        const k = `${r.colaborador}||${r.equipe || ''}`;
        const cur = map.get(k) || { colaborador: r.colaborador, equipe: r.equipe || '', total: 0 };
        cur.total += 1;
        map.set(k, cur);
      }
      return Array.from(map.values());
    };

    const atual = applyColaboradorFilter(agg(atualRows), colaboradorNome, ['colaborador']);
    const reprimida = applyColaboradorFilter(agg(reprimidaRows), colaboradorNome, ['colaborador']);

    sendWithEtag(req, res, {
      success: true,
      data: {
        atual,
        reprimida,
        totalAtual: atual.reduce((s, x) => s + x.total, 0),
        totalReprimida: reprimida.reduce((s, x) => s + x.total, 0),
      },
    });
  } catch (err) {
    console.error('Erro em /demanda-resumo:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;