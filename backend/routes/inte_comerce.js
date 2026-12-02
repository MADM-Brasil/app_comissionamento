// backend/routes/inte_comerce.js
// ─────────────────────────────────────────────────────────────────────────────
// Rotas HTTP. Lógica de cache/analytics em ../services/.
//
// CORREÇÕES APLICADAS (vs. versão anterior):
//   1. sendWithEtag + Cache-Control — 304 em revalidações. Reduz tráfego de
//      rede para payloads grandes (ex: /all chega a >1MB).
//   2. loadCommercialCollaborators cacheado via cacheFirst (2h fresco / 4h
//      stale). Antes: DB query a cada request; agora: 1ª paga, próximas HIT.
//   3. Erros de getInteComerceRawAnalytics retornam 503 + `_partial: true`
//      + `Cache-Control: no-store` em vez de cair no error handler genérico
//      (500 com stack). Frontend pode reagir.
//   4. /collaborators: modo LEAN opcional (INTE_COMERCE_COLLABORATORS_LEAN=true)
//      pula getInteComerceRawAnalytics (3× 15s em HubSpot) e consulta
//      core.colaboradores direto. 44s → ~200ms. Default: false (compatível).
//      ATENÇÃO: modo LEAN retorna shape reduzido — só ative se o frontend
//      consome { id, nome, equipe, email }.
//   5. /debug/data: 404 em produção (NODE_ENV=production).
//   6. Cache-Control: no-store em respostas de erro.
// ─────────────────────────────────────────────────────────────────────────────

import express from 'express';
import { createHash } from 'node:crypto';
import { storageQuery } from '../services/storageApi.js';
import { cacheFirst } from '../services/bd/cacheFirst.js';
import {
  getInteComerceRawAnalytics,
  getInteComercePeriodSummary,
} from '../services/bd/inteComerceRawAnalytics.js';

const router = express.Router();

const IS_PROD = process.env.NODE_ENV === 'production';
const LEAN_COLLABORATORS = String(process.env.INTE_COMERCE_COLLABORATORS_LEAN || '')
  .trim().toLowerCase() === 'true';

// Colaboradores comerciais mudam raramente — 2h fresco, 4h stale.
const SCOPE_CACHE_OPTS = Object.freeze({
  ttlMs: 7_200_000,
  staleMs: 14_400_000,
});

// ─────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────

function badRequest(res, message) {
  return res.status(400).json({ success: false, error: message });
}

function readStartEnd(req) {
  const start = req.query.start || req.query.inicio || req.query.data_inicio;
  const end = req.query.end || req.query.fim_exclusivo || req.query.data_fim;
  return { start, end };
}

/**
 * ETag + 304. Espelha metrics.js.
 *
 * `no-cache, must-revalidate` = browser sempre revalida, mas 304 (se
 * aplicável) é ~5ms vs payload completo. Ideal para dashboards onde os
 * dados mudam com frequência mas o cliente costuma fazer polling.
 */
function sendWithEtag(
  req, res, payload,
  cacheControl = 'private, no-cache, must-revalidate',
) {
  const body = JSON.stringify(payload);
  const etag = '"' + createHash('md5').update(body).digest('hex') + '"';
  res.set('ETag', etag);
  res.set('Cache-Control', cacheControl);
  if (req.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }
  res.type('application/json').send(body);
}

/**
 * Decide se o usuário atual pode ver a conta inteira.
 * (comportamento mantido)
 */
function canSeeWholeAccount(req) {
  const u = req.user;
  if (!u) return true;

  if (u.isAdmin === true) return true;
  if (u.is_admin === true) return true;
  if (u.role === 'admin') return true;
  if (u.perfil === 'admin') return true;
  if (u.nivel_acesso === 'admin') return true;

  if (Array.isArray(u.permissions)) {
    if (u.permissions.includes('inte_comerce.conta_inteira')) return true;
    if (u.permissions.includes('admin')) return true;
  }
  if (Array.isArray(u.permissoes)) {
    if (u.permissoes.includes('inte_comerce.conta_inteira')) return true;
    if (u.permissoes.includes('admin')) return true;
  }
  return false;
}

function parseUnidadeId(req) {
  const raw = req.query.unidadeId ?? req.query.unidade_id ?? req.query.unidade;
  if (raw == null) return { unidadeId: undefined };
  const s = String(raw).trim();
  if (s === '' || s.toLowerCase() === 'todas' || s.toLowerCase() === 'all') {
    return { unidadeId: undefined };
  }
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) {
    return { error: `unidadeId inválido: "${s}"` };
  }
  return { unidadeId: n };
}

// ─────────────────────────────────────────────────────────
// loadCommercialCollaborators (com cache)
// ─────────────────────────────────────────────────────────

async function loadCommercialCollaborators(unidadeId) {
  // Chave inclui `unidadeId` porque a query muda quando há filtro.
  const cacheKey = `inte-comerce:commercial-collabs:unit=${unidadeId ?? 'all'}`;

  return cacheFirst(
    cacheKey,
    async () => {
      const hasUnit = unidadeId != null;
      const where = `
        WHERE LOWER(TRIM(departamento)) = 'comercial'
          AND LOWER(TRIM(cargo)) IN ('assessor','supervisor')
          ${hasUnit ? 'AND unidade_id = $1' : ''}
      `;
      const values = hasUnit ? [unidadeId] : [];

      try {
        const { rows } = await storageQuery(`
          SELECT colaborador_id::text                  AS id,
                 LOWER(TRIM(COALESCE(nome_equipe,''))) AS team_key,
                 LOWER(TRIM(COALESCE(nome,'')))        AS nome_key,
                 LOWER(TRIM(COALESCE(email,'')))       AS email_key
            FROM core.colaboradores
            ${where}
        `, values);
        return rows;
      } catch (e1) {
        if (e1.code !== '42703') throw e1;
        try {
          const { rows } = await storageQuery(`
            SELECT colaborador_id::text                  AS id,
                   LOWER(TRIM(COALESCE(nome_equipe,''))) AS team_key,
                   LOWER(TRIM(COALESCE(nome,'')))        AS nome_key
              FROM core.colaboradores
              ${where}
          `, values);
          return rows.map((r) => ({ ...r, email_key: '' }));
        } catch (e2) {
          if (e2.code !== '42703') throw e2;
          if (hasUnit) {
            console.warn(
              '[inte-comerce] Falha ao filtrar por unidade_id — coluna ausente? ' +
              'Filtro de unidade será ignorado. Erro:', e2?.message,
            );
          }
          try {
            const { rows } = await storageQuery(`
              SELECT colaborador_id::text                  AS id,
                     LOWER(TRIM(COALESCE(nome_equipe,''))) AS team_key,
                     LOWER(TRIM(COALESCE(nome,'')))        AS nome_key,
                     ''                                    AS email_key
                FROM core.colaboradores
               WHERE LOWER(TRIM(departamento)) = 'comercial'
                 AND LOWER(TRIM(cargo)) IN ('assessor','supervisor')
            `);
            return rows;
          } catch (e3) {
            throw new AggregateError(
              [e1, e2, e3],
              'Falha ao consultar colaboradores comerciais no MADM_armazenamento.',
            );
          }
        }
      }
    },
    SCOPE_CACHE_OPTS,
  );
}

async function resolveScope({ equipe, colaboradorId, unidadeId }) {
  const rows = await loadCommercialCollaborators(unidadeId);
  const eqKey = equipe ? String(equipe).trim().toLowerCase() : null;
  const colabKey = colaboradorId ? String(colaboradorId).trim().toLowerCase() : null;

  const matched = rows
    .filter((r) => !eqKey || r.team_key === eqKey)
    .filter(
      (r) =>
        !colabKey ||
        r.id === colabKey ||
        r.nome_key === colabKey ||
        (r.email_key && r.email_key === colabKey),
    );

  let resolvedColabId = null;
  if (colabKey) {
    const exact = matched.find((r) => r.id === colabKey);
    if (exact) resolvedColabId = exact.id;
    else if (matched.length === 1) resolvedColabId = matched[0].id;
    else if (/^\d+$/.test(colabKey)) resolvedColabId = colabKey;
  }

  return {
    activeIds: matched.map((r) => r.id),
    resolvedColabId,
    unmatched: {
      equipe: eqKey && matched.length === 0,
      colaborador: colabKey && !resolvedColabId,
    },
  };
}

async function buildServiceParams(req) {
  const { start, end } = readStartEnd(req);
  const { mode, equipe, colaboradorId, produto, selectedDay } = req.query;

  const parsedUnit = parseUnidadeId(req);
  if (parsedUnit.error) {
    return { error: { status: 400, message: parsedUnit.error } };
  }
  const unidadeIdNum = parsedUnit.unidadeId;

  const eq = equipe && equipe !== 'todas' ? String(equipe).trim() : undefined;
  const rawColab = colaboradorId && String(colaboradorId).trim() !== ''
    ? String(colaboradorId).trim()
    : undefined;
  const prod = produto && produto !== 'Todos' ? produto : undefined;

  const scope = await resolveScope({
    equipe: eq,
    colaboradorId: rawColab,
    unidadeId: unidadeIdNum,
  });

  if (scope.unmatched.colaborador) {
    return {
      error: {
        status: 404,
        message:
          `Colaborador "${rawColab}" não encontrado em core.colaboradores ` +
          `(tentou ID, nome e email).`,
      },
    };
  }
  if (scope.unmatched.equipe) {
    return {
      error: {
        status: 404,
        message:
          `Equipe "${eq}" não possui colaboradores Assessor/Supervisor ativos.`,
      },
    };
  }
  if (unidadeIdNum != null && scope.activeIds.length === 0) {
    return {
      error: {
        status: 404,
        message:
          `Unidade ${unidadeIdNum} não possui colaboradores Assessor/Supervisor ativos.`,
      },
    };
  }

  const normalizedColabId = scope.resolvedColabId ?? rawColab;
  const scopedIds = scope.activeIds.length > 0 ? scope.activeIds : undefined;

  const hasUnitFilter = unidadeIdNum != null;
  const hasScopeFilter = Boolean(eq) || normalizedColabId != null || hasUnitFilter;
  const podeVerContaInteira = canSeeWholeAccount(req) && !hasScopeFilter;

  const colaboradorIdsEscopo = podeVerContaInteira
    ? null
    : (scopedIds ?? []);

  const params = {
    inicio: start,
    fim_exclusivo: end,
    mode: mode || 'safra',
    equipe: eq,
    colaborador_id: normalizedColabId,
    unidade_id: unidadeIdNum,
    produto: prod,
    colaborador_ids_ativos: scopedIds,
    colaborador_ids_escopo: colaboradorIdsEscopo,
    pode_ver_conta_inteira: podeVerContaInteira,
    refresh: req.query.refresh === 'true',
    include_unassigned: !hasScopeFilter,
  };

  if (params.mode === 'producao') {
    params.production_month_inicio = start;
    params.production_month_fim = end;
    if (selectedDay) {
      params.selected_day = selectedDay;
      params.selected_day_end = end;
    }
  } else {
    params.cohort_inicio = start;
    params.cohort_fim = end;
    params.result_inicio = start;
    params.result_fim = end;
    if (selectedDay) {
      params.selected_day = selectedDay;
      params.selected_day_end = end;
    }
  }

  return { params };
}

async function prepare(req, res) {
  const { start, end } = readStartEnd(req);
  if (!start || !end) {
    badRequest(res, 'start e end obrigatórios');
    return null;
  }
  const built = await buildServiceParams(req);
  if (built.error) {
    res.status(built.error.status).json({
      success: false,
      error: built.error.message,
    });
    return null;
  }
  return built.params;
}

// ─────────────────────────────────────────────────────────
// Wrapper: erro do serviço → 503 com _partial:true (não 500)
// ─────────────────────────────────────────────────────────
// Motivo: `getInteComerceRawAnalytics` pode falhar por HubSpot timeout
// (36-44s) ou Postgres lento. Cair no `next(e)` gera 500 com stack trace
// e sem `Cache-Control: no-store` (navegador pode cachear o erro).
// Este wrapper garante 503 + `_partial: true` + `no-store` para que:
//   • o frontend possa reagir (banner "dados indisponíveis");
//   • o browser não cacheie o erro;
//   • os logs fiquem claros (o erro real vai para o console).
async function callRawAnalytics(params) {
  try {
    const data = await getInteComerceRawAnalytics(params);
    return { data, partial: false, error: null };
  } catch (err) {
    const msg = err?.message || String(err);
    console.error('[inte-comerce] getInteComerceRawAnalytics falhou:', msg);
    return { data: null, partial: true, error: msg };
  }
}

function respondPartial(res, error) {
  res.set('Cache-Control', 'no-store');
  return res.status(503).json({
    success: false,
    error: error || 'dados temporariamente indisponíveis',
    _partial: true,
  });
}

// ─────────────────────────────────────────────────────────
// Endpoints
// ─────────────────────────────────────────────────────────

router.get('/overview', async (req, res, next) => {
  try {
    const params = await prepare(req, res); if (!params) return;
    const { data, partial, error } = await callRawAnalytics(params);
    if (partial) return respondPartial(res, error);
    return sendWithEtag(req, res, { success: true, data: data.overview });
  } catch (e) { next(e); }
});

router.get('/strategic', async (req, res, next) => {
  try {
    const params = await prepare(req, res); if (!params) return;
    const { data, partial, error } = await callRawAnalytics(params);
    if (partial) return respondPartial(res, error);
    return sendWithEtag(req, res, { success: true, data: data.strategic });
  } catch (e) { next(e); }
});

router.get('/funnel', async (req, res, next) => {
  try {
    const params = await prepare(req, res); if (!params) return;
    const { data, partial, error } = await callRawAnalytics(params);
    if (partial) return respondPartial(res, error);
    return sendWithEtag(req, res, { success: true, data: data.funnel });
  } catch (e) { next(e); }
});

router.get('/disqualify-reasons', async (req, res, next) => {
  try {
    const params = await prepare(req, res); if (!params) return;
    const { data, partial, error } = await callRawAnalytics(params);
    if (partial) return respondPartial(res, error);
    return sendWithEtag(req, res, { success: true, data: data.reasons });
  } catch (e) { next(e); }
});

router.get('/daily', async (req, res, next) => {
  try {
    const params = await prepare(req, res); if (!params) return;
    const { data, partial, error } = await callRawAnalytics(params);
    if (partial) return respondPartial(res, error);
    return sendWithEtag(req, res, { success: true, data: data.daily });
  } catch (e) { next(e); }
});

// ─── COLLABORATORS ──────────────────────────────────────────────────────────
router.get('/collaborators', async (req, res, next) => {
  try {
    const params = await prepare(req, res); if (!params) return;

    // ── Modo LEAN (opt-in): pula getInteComerceRawAnalytics (HubSpot).
    //    Retorna lista direta de colaboradores comerciais.
    //    44s → ~200ms. ATIVAR só se o frontend consome { id, nome, equipe, email }.
    if (LEAN_COLLABORATORS) {
      const unitId = params.unidade_id ?? undefined;
      const rows = await loadCommercialCollaborators(unitId);
      // `nome_key` está lowercase por design (matching). Retornamos campo
      // `nome` exibível e `nome_key` para o frontend fazer matching.
      return sendWithEtag(req, res, {
        success: true,
        data: rows.map((r) => ({
          id: r.id,
          nome: r.nome_key ? titleCase(r.nome_key) : '',
          nome_key: r.nome_key,
          equipe: r.team_key || '',
          email: r.email_key || '',
        })),
        _lean: true,
      }, 'private, max-age=300, must-revalidate');
    }

    // ── Modo FULL (default): compatível com versão anterior.
    const { data, partial, error } = await callRawAnalytics(params);
    if (partial) return respondPartial(res, error);
    return sendWithEtag(req, res, {
      success: true,
      data: data.collaborators ?? [],
    }, 'private, max-age=300, must-revalidate');
  } catch (e) { next(e); }
});

router.get('/teams', async (req, res, next) => {
  try {
    const params = await prepare(req, res); if (!params) return;
    const { data, partial, error } = await callRawAnalytics(params);
    if (partial) return respondPartial(res, error);
    return sendWithEtag(req, res, {
      success: true,
      data: data.teams ?? [],
    }, 'private, max-age=300, must-revalidate');
  } catch (e) { next(e); }
});

// ─── ALL ────────────────────────────────────────────────────────────────────
router.get('/all', async (req, res, next) => {
  try {
    const params = await prepare(req, res); if (!params) return;
    const { data, partial, error } = await callRawAnalytics(params);
    if (partial) return respondPartial(res, error);
    return sendWithEtag(req, res, {
      success: true,
      data: {
        overview: data.overview,
        strategic: data.strategic,
        funnel: data.funnel,
        daily: data.daily,
        reasons: data.reasons,
        collaborators: data.collaborators ?? [],
        teams: data.teams ?? [],
        dataAsOf: data.asOf,
        safraComparison: data.safraComparison,
        productionComparison: data.productionComparison,
        hubspot: data.hubspot ?? null,
        hubspotCards: data.hubspotCards ?? null,
      },
    });
  } catch (e) { next(e); }
});

// ─── PERIOD SUMMARY ─────────────────────────────────────────────────────────
router.get('/period-summary', async (req, res, next) => {
  try {
    const params = await prepare(req, res); if (!params) return;
    try {
      const r = await getInteComercePeriodSummary(params);
      return sendWithEtag(req, res, { success: true, data: r });
    } catch (err) {
      console.error('[inte-comerce] getInteComercePeriodSummary falhou:', err?.message);
      res.set('Cache-Control', 'no-store');
      return res.status(503).json({
        success: false,
        error: err?.message || 'dados temporariamente indisponíveis',
        _partial: true,
      });
    }
  } catch (e) { next(e); }
});

// ─── DEBUG (bloqueado em produção) ──────────────────────────────────────────
router.get('/debug/data', async (req, res, next) => {
  if (IS_PROD) {
    // 404 (não 403) para não revelar que o endpoint existe.
    return res.status(404).json({ success: false, error: 'not found' });
  }

  try {
    const { start, end } = readStartEnd(req);
    if (!start || !end) return badRequest(res, 'start e end obrigatórios');

    const parsedUnit = parseUnidadeId(req);
    if (parsedUnit.error) return badRequest(res, parsedUnit.error);

    const scope = await resolveScope({
      equipe: req.query.equipe && req.query.equipe !== 'todas'
        ? String(req.query.equipe).trim() : undefined,
      colaboradorId: req.query.colaboradorId
        ? String(req.query.colaboradorId).trim() : undefined,
      unidadeId: parsedUnit.unidadeId,
    });

    const built = await buildServiceParams(req);

    let sample = null;
    let errorMessage = null;
    if (!built.error) {
      try {
        const r = await getInteComerceRawAnalytics(built.params);
        sample = {
          overview: r.overview,
          funnel: r.funnel,
          dailyLength: Array.isArray(r.daily) ? r.daily.length : 0,
          collaboratorsLength: Array.isArray(r.collaborators) ? r.collaborators.length : 0,
          teamsLength: Array.isArray(r.teams) ? r.teams.length : 0,
          asOf: r.asOf,
          hubspot: r.hubspot ?? null,
          hubspotCards: r.hubspotCards ?? null,
        };
      } catch (e) {
        errorMessage = e?.message || String(e);
      }
    }

    return res.json({
      success: true,
      data: {
        query: {
          start, end,
          mode: req.query.mode || 'safra',
          equipe: req.query.equipe || null,
          colaboradorId: req.query.colaboradorId || null,
          unidadeId: parsedUnit.unidadeId ?? null,
          produto: req.query.produto || null,
          refresh: req.query.refresh || null,
        },
        scope: {
          activeIdsCount: scope.activeIds.length,
          activeIdsSample: scope.activeIds.slice(0, 5),
          resolvedColabId: scope.resolvedColabId,
          unmatched: scope.unmatched,
        },
        serviceParams: built.error ? null : {
          colaborador_id: built.params.colaborador_id,
          unidade_id: built.params.unidade_id,
          colaborador_ids_ativos_count: (built.params.colaborador_ids_ativos || []).length,
          colaborador_ids_escopo: built.params.colaborador_ids_escopo,
          pode_ver_conta_inteira: built.params.pode_ver_conta_inteira,
          refresh: built.params.refresh,
          equipe: built.params.equipe,
          mode: built.params.mode,
          include_unassigned: built.params.include_unassigned,
        },
        buildError: built.error || null,
        sample,
        serviceError: errorMessage,
      },
    });
  } catch (e) { next(e); }
});

router.get('/health', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    success: true,
    data: {
      router: 'inte-comerce',
      mode: { leanCollaborators: LEAN_COLLABORATORS },
      endpoints: [
        'overview', 'strategic', 'funnel', 'disqualify-reasons',
        'daily', 'collaborators', 'teams', 'all', 'period-summary',
        'debug/data', 'health',
      ],
    },
  });
});

// ─────────────────────────────────────────────────────────
// Util
// ─────────────────────────────────────────────────────────
function titleCase(s) {
  return String(s || '').replace(/\b\w/g, (c) => c.toUpperCase());
}

export default router;