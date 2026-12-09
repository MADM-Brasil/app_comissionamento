// backend/services/bd/metricsLoaders.js

import { analyticsQuery } from './analyticsSemaphore.js';
import { cacheFirst, cacheRefresh } from './cacheFirst.js';


// ═════════════════════════════════════════════════════════════════════════════
// TTLs DE CACHE (explícitos por loader; NÃO alteram o default global)
// ═════════════════════════════════════════════════════════════════════════════
// Calibragem seguiu o plano:
//   • dashboard "quente"          → 3min fresco / 15min stale
//   • loaders de leads/stages     → 2min / 10min
//   • loaders pesados (funil,dem) → 5min / 30min  ou  10min / 30min
//   • resolveNomesPorEquipe       → 2h / 4h
// ═════════════════════════════════════════════════════════════════════════════

const TTL_DASHBOARD = Object.freeze({ ttlMs: 180_000, staleMs: 900_000 });     // 3min / 15min
const TTL_LEADS     = Object.freeze({ ttlMs: 120_000, staleMs: 600_000 });     // 2min / 10min
const TTL_HEAVY     = Object.freeze({ ttlMs: 300_000, staleMs: 1_800_000 });   // 5min / 30min
const TTL_DEMANDA   = Object.freeze({ ttlMs: 600_000, staleMs: 1_800_000 });   // 10min / 30min
const TTL_EQUIPE    = Object.freeze({ ttlMs: 7_200_000, staleMs: 14_400_000 }); // 2h / 4h
const TTL_DISC      = Object.freeze({ ttlMs: 180_000, staleMs: 900_000 });     // 3min / 15min

// ═════════════════════════════════════════════════════════════════════════════
// HELPERS DE SQL
// ═════════════════════════════════════════════════════════════════════════════

function loadCached(key, loaderFn, ttlOpts, { forceRefresh } = {}) {
  return forceRefresh
    ? cacheRefresh(key, loaderFn, ttlOpts)
    : cacheFirst(key, loaderFn, ttlOpts);
}

function withLoaderPriority(options, meta) {
  return {
    ...options,
    priority: meta?.background ? 'low' : (options.priority ?? 'high'),
  };
}

function normalize(str) {
  return (str || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function mapGranularity(granularity) {
  const map = { daily: 'day', weekly: 'week', monthly: 'month' };
  return map[granularity] || null;
}

const PRODUCT_VARIANTS = {
  'Auxilio Acidente': ['Auxilio Acidente', 'Auxílio Acidente'],
  'Quinquenio':       ['Quinquenio', 'Quinquênio'],
  'Concomitante':     ['Concomitante', 'concomitante'],
  'BPC/LOAS':         ['BPC/LOAS', 'BPC / LOAS', 'BPC_LOAS'],
  'Isenção de IR Aposentadoria': ['Isenção de IR Aposentadoria', 'Isencao de IR Aposentadoria'],
};

const EXCLUDED_PROD_PRODUCTS_SQL = `('QUINQUENIO', 'QUINQUÊNIO')`;

// ← lookup normalizado (resolve Quinquenio / Quinquênio / QUINQUENIO etc.)
function buildProdutoClause(produto, columnExpr, startIdx, { excludeQuinquenio = false } = {}) {
  const produtoNorm = normalize(String(produto ?? ''));
  if (!produtoNorm || ['todos', 'todas', 'all', 'geral'].includes(produtoNorm)) {
    if (excludeQuinquenio) {
      return {
        clause: ` AND UPPER(TRIM(${columnExpr})) NOT IN ${EXCLUDED_PROD_PRODUCTS_SQL}`,
        params: [],
        nextIdx: startIdx,
      };
    }
    return { clause: '', params: [], nextIdx: startIdx };
  }
  const variants = Object.entries(PRODUCT_VARIANTS)
    .find(([k]) => normalize(k) === produtoNorm)?.[1];
  const normalizedColumn = `LOWER(TRIM(${columnExpr}))`;
  if (variants) {
    const list = variants.map(v => v.trim().toLowerCase());
    const placeholders = list.map((_, i) => `$${startIdx + i}`).join(', ');
    return {
      clause: ` AND ${normalizedColumn} IN (${placeholders})`,
      params: list,
      nextIdx: startIdx + list.length,
    };
  }
  return {
    clause: ` AND ${normalizedColumn} = $${startIdx}`,
    params: [String(produto).trim().toLowerCase()],
    nextIdx: startIdx + 1,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Resolve dinamicamente a coluna de etapa em core.view_app_juridico_auditoria
// ═════════════════════════════════════════════════════════════════════════════
let cachedJuridicoEtapaLeadCol = null;
let cachedJuridicoEtapaLeadAt = 0;
const JURIDICO_COL_CACHE_TTL_MS = 10 * 60_000;

export async function resolveJuridicoEtapaLeadColumn() {
  const now = Date.now();
  if (cachedJuridicoEtapaLeadCol && now - cachedJuridicoEtapaLeadAt < JURIDICO_COL_CACHE_TTL_MS) {
    return cachedJuridicoEtapaLeadCol;
  }
  try {
    // Bootstrap — prioridade baixa. Se o pool estiver saturado, isto pode
    // esperar/falhar sem impactar telas (há fallback para 'etapa').
    const r = await analyticsQuery(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'core'
          AND table_name = 'view_app_juridico_auditoria'
          AND column_name IN ('etapa_lead', 'etapa')`,
      [],
      'low',
    );
    const cols = new Set((r.rows || []).map(row => row.column_name));
    cachedJuridicoEtapaLeadCol = cols.has('etapa_lead') ? 'etapa_lead' : 'etapa';
    cachedJuridicoEtapaLeadAt = now;
    return cachedJuridicoEtapaLeadCol;
  } catch (err) {
    console.warn('[metricsLoaders] falha ao inspecionar colunas de view_app_juridico_auditoria, usando etapa:', err?.message);
    return cachedJuridicoEtapaLeadCol || 'etapa';
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// FILTRO SAFRA vs PRODUÇÃO
// ═════════════════════════════════════════════════════════════════════════════

// ← filtros de data sargáveis: SEM ::date na coluna. Semântica preservada:
//   [ $1::date , $2::date ) — $2 continua exclusivo, como no original.
function buildPeriodFilter(mode, aliasedColumns = {}) {
  const isSafra = String(mode || '').toLowerCase() === 'safra';
  const viewAlias = aliasedColumns.view || 'l';
  const dealAlias = aliasedColumns.deal || 'd';

  if (isSafra) {
    return {
      isSafra: true,
      joinClause: `INNER JOIN core.deals ${dealAlias} ON ${dealAlias}.deal_id = ${viewAlias}.deal_id`,
      whereClause: `${dealAlias}.created_at >= $1::date
        AND ${dealAlias}.created_at <  $2::date
        AND ${dealAlias}.is_deleted IS NOT TRUE`,
      dateColumn: `${dealAlias}.created_at`,
      needsAtTimeZone: false,
    };
  }

  return {
    isSafra: false,
    joinClause: '',
    whereClause: `${viewAlias}.data_ganho >= $1::date
      AND ${viewAlias}.data_ganho <  $2::date`,
    dateColumn: `${viewAlias}.data_ganho`,
    needsAtTimeZone: false,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// PROTEÇÃO CONTRA PAYLOAD GIGANTE
// ═════════════════════════════════════════════════════════════════════════════

const CAP_SERIES = 10_000;
const CAP_AGG = 8_000;
const CAP_DETAIL = 20_000;
const WARN_BYTES_THRESHOLD = 2 * 1024 * 1024;

function capRows(rows, limit, label) {
  if (!Array.isArray(rows)) return rows;
  if (rows.length <= limit) return rows;
  console.warn(
    `[loader:${label}] TRUNCANDO ${rows.length} → ${limit} linhas. ` +
    `Isso indica filtro sem equipe ou período muito longo. ` +
    `A resposta pode estar incompleta — investigue.`
  );
  return rows.slice(0, limit);
}

function warnIfLarge(rows, label) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  try {
    const approxBytes = JSON.stringify(rows).length;
    if (approxBytes > WARN_BYTES_THRESHOLD) {
      console.warn(
        `[loader:${label}] payload grande: ${rows.length} linhas, ` +
        `~${(approxBytes / 1024 / 1024).toFixed(2)} MB — pode causar timeout no Redis`
      );
    }
  } catch {
    // ignora
  }
  return rows;
}

// ═════════════════════════════════════════════════════════════════════════════
// HELPERS ESCALARES
// ═════════════════════════════════════════════════════════════════════════════

function sumTotal(rows) {
  if (Array.isArray(rows)) {
    let acc = 0;
    for (const r of rows) {
      const n = Number(r?.total);
      if (Number.isFinite(n)) acc += n;
    }
    return acc;
  }
  if (typeof rows === 'number' && Number.isFinite(rows)) return rows;
  return null;
}

// ═════════════════════════════════════════════════════════════════════════════
// QUALIFICATIONS
// ═════════════════════════════════════════════════════════════════════════════

export const QUALIFICATIONS = {
  productive: [
    'Transferida a Outro Módulo',
    'SMS Enviado',
    'Pediu contato via WhatsApp',
    'Coleta de documentacao',
    'Emissao de contrato',
    'Tratativa via WhatsApp',
  ],
  appointments: [
    'Retornar ligacao', 'Trabalhando',
  ],
  occurrences: [
    'Nao tabulada - tempo excedido', 'Não tabulada - tempo excedido',
    'Mudo', 'Queda de ligacao', 'Queda de ligação', 'Caixa postal',
  ],
  failures: [
    'Ja tem advogado','Ja revisado','Ja em processo de revisao',
    'Sem interesse', 'Nao pertence ao cliente', 'Faleceu', 'Ja tem acao',
    'Nao tem direito', 'Nunca trabalhou de carteira assinada', 'Nunca sofreu acidente',
    'Cliente desconhece o cadastro', 'Nao quer mais contato', 'Nao concomitante',
    'Nao aposentado', 'Fora do periodo aquisitivo', 'Pensionista', 'Aposentadoria RPPS',
    'Aposentado antes de 2015', 'BPC - LOAS Desqualificado', 'BPC - LOAS Ganho',
    'Ja recebe o auxilio-acidente', 'Em processo com a MADM', 'Sem sequela',
    'Aposentado', 'Sem documentacao', 'Contribuinte individual - autonomo',
    'Acidente a mais de 20 anos', 'Ja tem processo de auxilio acidente',
    'Cliente Atritado', 'Ja em processo de revisao', 'Recebendo auxilio-doenca',
    'Acidente recente', 'Fora do periodo de graca', 'Cliente desqualificado',
  ],
};

// ═════════════════════════════════════════════════════════════════════════════
// CACHE KEY (serialização determinística; produto/equipe normalizados)
// ═════════════════════════════════════════════════════════════════════════════

// ← normaliza produto/equipe para colapsar Quinquenio/Quinquênio, Equipe X/equipe x
function cacheKeyValue(k, v) {
  if ((k === 'produto' || k === 'equipe') && typeof v === 'string') {
    return normalize(v);
  }
  return v;
}

export function metricCacheKey(tipo, params) {
  // v3: invalida caches anteriores (sem produto em /assinados, sem normalização)
  const parts = ['v3', tipo];
  const keys = Object.keys(params || {}).sort();
  for (const k of keys) {
    const v = params[k];
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      const serialized = JSON.stringify([...v].map(String).sort());
      parts.push(`${k}=${serialized}`);
    } else {
      parts.push(`${k}=${cacheKeyValue(k, v)}`);
    }
  }
  return parts.join(':');
}

// ═════════════════════════════════════════════════════════════════════════════
// resolveNomesPorEquipe — CACHEADO (2h fresco / 4h stale)
// ═════════════════════════════════════════════════════════════════════════════

const STOPWORDS_EQUIPE = new Set([
  'equipe', 'time', 'grupo', 'setor', 'area', 'área',
  'comercial', 'discadora', 'judit', 'olos', 'crm',
  '-', '–', '—', 'de', 'da', 'do', 'das', 'dos', 'e', '&',
]);

function tokenizeEquipe(str) {
  return normalize(str)
    .split(/\s+/)
    .filter(t => t && !STOPWORDS_EQUIPE.has(t));
}

export async function resolveNomesPorEquipe(equipeNome) {
  if (!equipeNome || equipeNome === 'todas') return [];

  return cacheFirst(
    `equipe-membros:${equipeNome}`,
    async (meta) => {
      const r = await analyticsQuery(
        `SELECT nome, nome_equipe
           FROM core.view_app_colaboradores
          WHERE nome IS NOT NULL`,
        [],
        meta?.background ? 'low' : 'high',
      );
      const filtroTokens = tokenizeEquipe(equipeNome);
      if (filtroTokens.length === 0) return [];
      return r.rows
        .filter(row => {
          const normRow = normalize(row.nome_equipe || '');
          if (normRow === normalize(equipeNome)) return true;
          const rowTokens = new Set(tokenizeEquipe(row.nome_equipe || ''));
          return filtroTokens.every(t => rowTokens.has(t));
        })
        .map(row => row.nome)
        .filter(Boolean);
    },
    TTL_EQUIPE,
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// EMITIDOS
// ═════════════════════════════════════════════════════════════════════════════

export async function loadEmitidos(options = {}) {
  const { priority, forceRefresh, ...cacheParams } = options;
  const key = metricCacheKey('emitidos', cacheParams);
  return loadCached(
    key,
    (meta) => loadEmitidosUncached(withLoaderPriority(options, meta)),
    TTL_DASHBOARD,
    { forceRefresh },
  );
}

async function loadEmitidosUncached({ start, end, equipe, produto, granularity, mode, priority = 'high' }) {
  const gran = mapGranularity(granularity);
  const isSafra = String(mode || '').toLowerCase() === 'safra';

  if (isSafra) {
    const params = [start, end];
    let idx = 3;
    let filters = '';
    if (equipe && equipe !== 'todas') {
      filters += ` AND LOWER(TRIM(c.nome_equipe)) = LOWER(TRIM($${idx}))`;
      params.push(equipe); idx++;
    }
    const prod = buildProdutoClause(produto, 'pr.nome_produto', idx);
    filters += prod.clause;
    params.push(...prod.params);

    const dateExpr = gran ? `(DATE_TRUNC('${gran}', b.data_criacao_deal))::date` : null;
    const query = `
      WITH base AS (
        SELECT
          a.assinatura_id,
          a.produto_id,
          COALESCE(d1.deal_id, d2.deal_id)                     AS deal_id,
          COALESCE(d1.data_criacao_deal, d2.data_criacao_deal) AS data_criacao_deal,
          COALESCE(a.consultor_responsavel_emissao_id,
                   a.consultor_responsavel_assinatura_id,
                   d1.closer_id, d1.responsavel_id,
                   d2.closer_id, d2.responsavel_id)            AS dono_id,
          a.data_emissao
        FROM core.assinaturas a
        LEFT JOIN core.deals d1 ON d1.deal_id = a.deal_id
        LEFT JOIN core.deals d2
          ON a.deal_id IS NULL
         AND d2.hubspot_deal_id = a.hubspot_deal_id
         AND d2.crm_origem = 'HUBSPOT'
         AND d2.is_deleted IS NOT TRUE
        WHERE a.tipo_emissao = 'ORIGINAL'
          AND a.data_cancelamento IS NULL
          AND a.data_emissao IS NOT NULL
      )
      SELECT
        COALESCE(NULLIF(TRIM(c.nome), ''), 'Sem responsável') AS colaborador,
        COALESCE(c.nome_equipe, '')                           AS equipe${gran ? `,
        ${dateExpr} AS periodo` : ''},
        COUNT(DISTINCT COALESCE(b.deal_id::text, 'assinatura:' || b.assinatura_id::text))::int AS total
      FROM base b
      LEFT JOIN core.colaboradores c ON c.colaborador_id = b.dono_id
      LEFT JOIN core.produtos pr     ON pr.produto_id    = b.produto_id
      WHERE b.data_criacao_deal IS NOT NULL
        AND b.data_criacao_deal >= $1::date
        AND b.data_criacao_deal <  $2::date
        AND b.data_emissao      >= $1::date
        AND b.data_emissao      <  $2::date${filters}
      GROUP BY colaborador, c.nome_equipe${gran ? `, ${dateExpr}` : ''}
      ORDER BY ${gran ? 'periodo, colaborador' : 'colaborador'}
    `;
    const result = await analyticsQuery(query, params, priority);
    const label = `emitidos:${gran || 'agg'}:safra`;
    warnIfLarge(result.rows, label);
    return capRows(result.rows, gran ? CAP_SERIES : CAP_AGG, label);
  }

  let query = gran
    ? `SELECT
         COALESCE(NULLIF(TRIM(e.consultor_responsavel_emissao), ''), 'Sem responsável') as colaborador,
         COALESCE(e.equipe_responsavel_emissao, '') as equipe,
         (DATE_TRUNC('${gran}', e.data_emissao))::date as periodo,
         COUNT(*)::int as total`
    : `SELECT
         COALESCE(NULLIF(TRIM(e.consultor_responsavel_emissao), ''), 'Sem responsável') as colaborador,
         COALESCE(e.equipe_responsavel_emissao, '') as equipe,
         COUNT(*)::int as total`;
  query += `
    FROM core.view_emitidos e
    WHERE e.data_emissao >= $1::date
      AND e.data_emissao <  $2::date
  `;
  const params = [start, end];
  let idx = 3;
  if (equipe && equipe !== 'todas') {
    query += ` AND LOWER(TRIM(e.equipe_responsavel_emissao)) = LOWER(TRIM($${idx}))`;
    params.push(equipe); idx++;
  }
  const prod = buildProdutoClause(produto, 'e.produto', idx, { excludeQuinquenio: false });
  query += prod.clause;
  params.push(...prod.params);
  query += gran
    ? ` GROUP BY colaborador, e.equipe_responsavel_emissao,
         (DATE_TRUNC('${gran}', e.data_emissao))::date
         ORDER BY periodo, colaborador`
    : ` GROUP BY colaborador, e.equipe_responsavel_emissao ORDER BY colaborador`;
  const result = await analyticsQuery(query, params, priority);
  const label = `emitidos:${gran || 'agg'}:prod`;
  warnIfLarge(result.rows, label);
  return capRows(result.rows, gran ? CAP_SERIES : CAP_AGG, label);
}

export async function loadEmitidosTotal(params = {}) {
  const rows = await loadEmitidos({ ...params, granularity: null });
  return sumTotal(rows);
}

// ═════════════════════════════════════════════════════════════════════════════
// ASSINADOS  (corrigido: produto no SELECT e GROUP BY)
// ═════════════════════════════════════════════════════════════════════════════

export async function loadAssinados(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('assinados', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadAssinadosUncached(withLoaderPriority(options, meta)),
    TTL_DASHBOARD,
  );
}

async function loadAssinadosUncached({ start, end, equipe, produto, granularity, mode, priority = 'high' }) {
  const gran = mapGranularity(granularity);
  const isSafra = String(mode || '').toLowerCase() === 'safra';

  if (isSafra) {
    const params = [start, end];
    let idx = 3;
    let filters = '';
    if (equipe && equipe !== 'todas') {
      filters += ` AND LOWER(TRIM(c.nome_equipe)) = LOWER(TRIM($${idx}))`;
      params.push(equipe); idx++;
    }
    const prod = buildProdutoClause(produto, 'pr.nome_produto', idx);
    filters += prod.clause;
    params.push(...prod.params);

    const dateExpr = gran ? `(DATE_TRUNC('${gran}', b.data_criacao_deal))::date` : null;
    const query = `
      WITH base AS (
        SELECT
          a.assinatura_id,
          a.produto_id,
          COALESCE(d1.deal_id, d2.deal_id)                     AS deal_id,
          COALESCE(d1.data_criacao_deal, d2.data_criacao_deal) AS data_criacao_deal,
          COALESCE(a.consultor_responsavel_assinatura_id,
                   d1.closer_id, d1.responsavel_id,
                   d2.closer_id, d2.responsavel_id)            AS dono_id,
          a.data_assinatura
        FROM core.assinaturas a
        LEFT JOIN core.deals d1 ON d1.deal_id = a.deal_id
        LEFT JOIN core.deals d2
          ON a.deal_id IS NULL
         AND d2.hubspot_deal_id = a.hubspot_deal_id
         AND d2.crm_origem = 'HUBSPOT'
         AND d2.is_deleted IS NOT TRUE
        WHERE a.tipo_emissao = 'ORIGINAL'
          AND a.data_cancelamento IS NULL
          AND a.data_assinatura IS NOT NULL
          AND UPPER(TRIM(COALESCE(a.status_assinatura, ''))) = 'ASSINADO'
      )
      SELECT
        COALESCE(NULLIF(TRIM(c.nome), ''), 'Sem responsável') AS colaborador,
        COALESCE(c.nome_equipe, '')                           AS equipe,
        COALESCE(pr.nome_produto, '(sem produto)')            AS produto,
        ${gran ? `${dateExpr} AS periodo,` : ''}
        COUNT(DISTINCT COALESCE(b.deal_id::text, 'assinatura:' || b.assinatura_id::text))::int AS total
      FROM base b
      LEFT JOIN core.colaboradores c ON c.colaborador_id = b.dono_id
      LEFT JOIN core.produtos pr     ON pr.produto_id    = b.produto_id
      WHERE b.data_criacao_deal IS NOT NULL
        AND b.data_criacao_deal >= $1::date
        AND b.data_criacao_deal <  $2::date
        AND b.data_assinatura   >= $1::date
        AND b.data_assinatura   <  $2::date${filters}
      GROUP BY colaborador, c.nome_equipe, pr.nome_produto${gran ? `, ${dateExpr}` : ''}
      ORDER BY ${gran ? 'periodo, colaborador' : 'colaborador'}
    `;
    const result = await analyticsQuery(query, params, priority);
    const label = `assinados:${gran || 'agg'}:safra`;
    warnIfLarge(result.rows, label);
    return capRows(result.rows, gran ? CAP_SERIES : CAP_AGG, label);
  }

  let query = gran
    ? `SELECT
         COALESCE(NULLIF(TRIM(consultor_responsavel_assinatura), ''), 'Sem responsável') as colaborador,
         COALESCE(equipe_responsavel_assinatura, '') as equipe,
         COALESCE(NULLIF(TRIM(produto), ''), '(sem produto)') as produto,
         (DATE_TRUNC('${gran}', data_assinatura))::date as periodo,
         COUNT(*)::int as total`
    : `SELECT
         COALESCE(NULLIF(TRIM(consultor_responsavel_assinatura), ''), 'Sem responsável') as colaborador,
         COALESCE(equipe_responsavel_assinatura, '') as equipe,
         COALESCE(NULLIF(TRIM(produto), ''), '(sem produto)') as produto,
         COUNT(*)::int as total`;
  query += `
    FROM core.view_assinados
    WHERE data_assinatura >= $1::date
      AND data_assinatura <  $2::date
  `;
  const params = [start, end];
  let idx = 3;
  if (equipe && equipe !== 'todas') {
    query += ` AND LOWER(TRIM(equipe_responsavel_assinatura)) = LOWER(TRIM($${idx}))`;
    params.push(equipe); idx++;
  }
  const prod = buildProdutoClause(produto, 'produto', idx, { excludeQuinquenio: false });
  query += prod.clause;
  params.push(...prod.params);
  query += gran
    ? ` GROUP BY colaborador, equipe_responsavel_assinatura, produto,
         (DATE_TRUNC('${gran}', data_assinatura))::date
         ORDER BY periodo, colaborador`
    : ` GROUP BY colaborador, equipe_responsavel_assinatura, produto ORDER BY colaborador`;
  const result = await analyticsQuery(query, params, priority);
  const label = `assinados:${gran || 'agg'}:prod`;
  warnIfLarge(result.rows, label);
  return capRows(result.rows, gran ? CAP_SERIES : CAP_AGG, label);
}

export async function loadAssinadosTotal(params = {}) {
  const rows = await loadAssinados({ ...params, granularity: null });
  return sumTotal(rows);
}

// ═════════════════════════════════════════════════════════════════════════════
// PROTOCOLADOS
// ═════════════════════════════════════════════════════════════════════════════

export const PROTOCOLADO_ETAPA_ID = '6669';

const COLABORADORES_UNICOS_JOIN = `LEFT JOIN (
      SELECT DISTINCT ON (nome) nome, nome_equipe
      FROM core.view_app_colaboradores
      ORDER BY nome, nome_equipe
    ) c ON l.responsavel_lead = c.nome`;

function buildProtocoladosSafraFilter() {
  return {
    isSafra: true,
    joinClause: `INNER JOIN core.deals d ON d.deal_id = l.deal_id`,
    whereClause: `d.data_criacao_deal >= $1::date
      AND d.data_criacao_deal <  $2::date
      AND d.data_ganho        >= $1::date
      AND d.data_ganho        <  $2::date
      AND d.is_deleted IS NOT TRUE
      AND l.etapa = 'Protocolado'
      AND d.etapa_id = '${PROTOCOLADO_ETAPA_ID}'`,
    dateColumn: `d.data_criacao_deal`,
    needsAtTimeZone: false,
    colaboradoresJoin: COLABORADORES_UNICOS_JOIN,
  };
}

export async function loadProtocolados(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('protocolados', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadProtocoladosUncached(withLoaderPriority(options, meta)),
    TTL_DASHBOARD,
  );
}

async function loadProtocoladosUncached({ start, end, equipe, produto, granularity, mode, priority = 'high' }) {
  const gran = mapGranularity(granularity);
  const isSafra = String(mode || '').toLowerCase() === 'safra';
  const etapaColProd = isSafra ? 'etapa' : await resolveJuridicoEtapaLeadColumn();
  const periodFilter = isSafra
    ? buildProtocoladosSafraFilter()
    : {
        ...buildPeriodFilter(mode),
        colaboradoresJoin: COLABORADORES_UNICOS_JOIN,
      };
  const etapaClause = isSafra ? '' : `AND LOWER(TRIM(l.${etapaColProd})) = 'protocolado'`;

  const dateExpr = gran
    ? (periodFilter.needsAtTimeZone
        ? `(DATE_TRUNC('${gran}', ${periodFilter.dateColumn}) AT TIME ZONE 'UTC')::date`
        : `(DATE_TRUNC('${gran}', ${periodFilter.dateColumn}))::date`)
    : null;

  let query = gran
    ? `SELECT
         COALESCE(NULLIF(TRIM(l.responsavel_lead), ''), 'Sem responsável') as colaborador,
         COALESCE(c.nome_equipe, '') as equipe,
         ${dateExpr} as periodo,
         COUNT(*)::int as total`
    : `SELECT
         COALESCE(NULLIF(TRIM(l.responsavel_lead), ''), 'Sem responsável') as colaborador,
         COALESCE(c.nome_equipe, '') as equipe,
         COUNT(*)::int as total`;

  query += `
    FROM core.view_app_juridico_auditoria l
    ${periodFilter.joinClause}
    ${periodFilter.colaboradoresJoin}
    WHERE ${periodFilter.whereClause}
      ${etapaClause}
  `;

  const params = [start, end];
  let idx = 3;
  if (equipe && equipe !== 'todas') {
    query += ` AND LOWER(TRIM(c.nome_equipe)) = LOWER(TRIM($${idx}))`;
    params.push(equipe); idx++;
  }
  const prod = buildProdutoClause(produto, 'l.produto', idx);
  query += prod.clause;
  params.push(...prod.params);

  query += gran
    ? ` GROUP BY colaborador, c.nome_equipe, ${dateExpr}
         ORDER BY periodo, colaborador`
    : ` GROUP BY colaborador, c.nome_equipe ORDER BY colaborador`;

  const result = await analyticsQuery(query, params, priority);
  const label = `protocolados:${gran || 'agg'}:${periodFilter.isSafra ? 'safra' : 'prod'}`;
  warnIfLarge(result.rows, label);
  return capRows(result.rows, gran ? CAP_SERIES : CAP_AGG, label);
}

export async function loadProtocoladosTotal(params = {}) {
  const rows = await loadProtocolados({ ...params, granularity: null });
  return sumTotal(rows);
}

// ═════════════════════════════════════════════════════════════════════════════
// GANHOS
// ═════════════════════════════════════════════════════════════════════════════

export const GANHO_SAFRA_ETAPA_ID_EXCLUIDA = '6673';

function buildGanhosSafraFilter() {
  return {
    isSafra: true,
    joinClause: `INNER JOIN core.deals d ON d.deal_id = l.deal_id`,
    whereClause: `d.data_criacao_deal >= $1::date
      AND d.data_criacao_deal <  $2::date
      AND d.data_ganho        >= $1::date
      AND d.data_ganho        <  $2::date
      AND d.etapa_id <> '${GANHO_SAFRA_ETAPA_ID_EXCLUIDA}'
      AND LOWER(TRIM(l.etapa)) <> 'venda perdida'
      AND l.responsavel_lead IS NOT NULL`,
    dateColumn: `d.data_criacao_deal`,
    needsAtTimeZone: false,
    colaboradoresJoin: COLABORADORES_UNICOS_JOIN,
    etapaClause: '',
    countExpr: 'COUNT(DISTINCT l.deal_id)::int',
  };
}

export async function loadGanhos(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('ganhos', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadGanhosUncached(withLoaderPriority(options, meta)),
    TTL_DASHBOARD,
  );
}

async function loadGanhosUncached({ start, end, equipe, produto, granularity, demanda, mode, priority = 'high' }) {
  const gran = mapGranularity(granularity);
  const somenteDemandaAtual = String(demanda || '').toLowerCase() === 'atual';
  const isSafra = String(mode || '').toLowerCase() === 'safra';
  const etapaColProd = isSafra ? 'etapa' : await resolveJuridicoEtapaLeadColumn();
  const periodFilter = isSafra
    ? buildGanhosSafraFilter()
    : {
        ...buildPeriodFilter(mode),
        colaboradoresJoin: COLABORADORES_UNICOS_JOIN,
        etapaClause: `AND LOWER(TRIM(l.${etapaColProd})) <> 'venda perdida'`,
        countExpr: 'COUNT(*)::int',
      };

  const dateExpr = gran
    ? (periodFilter.needsAtTimeZone
        ? `(DATE_TRUNC('${gran}', ${periodFilter.dateColumn}) AT TIME ZONE 'UTC')::date`
        : `(DATE_TRUNC('${gran}', ${periodFilter.dateColumn}))::date`)
    : null;

  let query = gran
    ? `SELECT
         COALESCE(NULLIF(TRIM(l.responsavel_lead), ''), 'Sem responsável') as colaborador,
         COALESCE(c.nome_equipe, '') as equipe,
         ${dateExpr} as periodo,
         ${periodFilter.countExpr} as total`
    : `SELECT
         COALESCE(NULLIF(TRIM(l.responsavel_lead), ''), 'Sem responsável') as colaborador,
         COALESCE(c.nome_equipe, '') as equipe,
         ${periodFilter.countExpr} as total`;

  query += `
    FROM core.view_app_juridico_auditoria l
    ${periodFilter.joinClause}
    ${periodFilter.colaboradoresJoin}
    WHERE ${periodFilter.whereClause}
      ${periodFilter.etapaClause}
  `;

  if (somenteDemandaAtual) {
    // ← sargável preservando a semântica "mês corrente em UTC"
    query += ` AND EXISTS (
      SELECT 1 FROM core.assinaturas a
      WHERE a.deal_id = l.deal_id
        AND a.data_assinatura >= ((DATE_TRUNC('month', $1::date)::timestamp) AT TIME ZONE 'UTC')
        AND a.data_assinatura <  (((DATE_TRUNC('month', $1::date) + INTERVAL '1 month')::timestamp) AT TIME ZONE 'UTC')
    )`;
  }

  const params = [start, end];
  let idx = 3;
  if (equipe && equipe !== 'todas') {
    query += ` AND LOWER(TRIM(c.nome_equipe)) = LOWER(TRIM($${idx}))`;
    params.push(equipe); idx++;
  }
  const prod = buildProdutoClause(produto, 'l.produto', idx);
  query += prod.clause;
  params.push(...prod.params);

  query += gran
    ? ` GROUP BY colaborador, c.nome_equipe, ${dateExpr}
         ORDER BY periodo, colaborador`
    : ` GROUP BY colaborador, c.nome_equipe ORDER BY colaborador`;

  const result = await analyticsQuery(query, params, priority);
  const label = `ganhos:${gran || 'agg'}:${periodFilter.isSafra ? 'safra' : 'prod'}`;
  warnIfLarge(result.rows, label);
  return capRows(result.rows, gran ? CAP_SERIES : CAP_AGG, label);
}

export async function loadGanhosTotal(params = {}) {
  const rows = await loadGanhos({ ...params, granularity: null });
  return sumTotal(rows);
}

// ═════════════════════════════════════════════════════════════════════════════
// PERDIDOS  (sargável preservando UTC explícito)
// ═════════════════════════════════════════════════════════════════════════════

export async function loadPerdidos(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('perdidos', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadPerdidosUncached(withLoaderPriority(options, meta)),
    TTL_DASHBOARD,
  );
}

async function loadPerdidosUncached({ start, end, equipe, produto, granularity, priority = 'high' }) {
  const gran = mapGranularity(granularity);
  let query = gran
    ? `SELECT
         COALESCE(NULLIF(TRIM(l.responsavel_lead), ''), 'Sem responsável') as colaborador,
         COALESCE(c.nome_equipe, '') as equipe,
         (DATE_TRUNC('${gran}', l.data_perda) AT TIME ZONE 'UTC')::date as periodo,
         COUNT(*)::int as total`
    : `SELECT
         COALESCE(NULLIF(TRIM(l.responsavel_lead), ''), 'Sem responsável') as colaborador,
         COALESCE(c.nome_equipe, '') as equipe,
         COUNT(*)::int as total`;
  query += `
    FROM core.view_app_juridico_auditoria l
    LEFT JOIN core.view_app_colaboradores c ON l.responsavel_lead = c.nome
    WHERE l.data_perda >= ($1::date::timestamp AT TIME ZONE 'UTC')
      AND l.data_perda <  ($2::date::timestamp AT TIME ZONE 'UTC')
      AND l.etapa = 'Venda perdida'
  `;
  const params = [start, end];
  let idx = 3;
  if (equipe && equipe !== 'todas') {
    query += ` AND LOWER(TRIM(c.nome_equipe)) = LOWER(TRIM($${idx}))`;
    params.push(equipe); idx++;
  }
  const prod = buildProdutoClause(produto, 'l.produto', idx);
  query += prod.clause;
  params.push(...prod.params);
  query += gran
    ? ` GROUP BY colaborador, c.nome_equipe,
         (DATE_TRUNC('${gran}', l.data_perda) AT TIME ZONE 'UTC')::date
         ORDER BY periodo, colaborador`
    : ` GROUP BY colaborador, c.nome_equipe ORDER BY colaborador`;
  const result = await analyticsQuery(query, params, priority);
  const label = `perdidos:${gran || 'agg'}`;
  warnIfLarge(result.rows, label);
  return capRows(result.rows, gran ? CAP_SERIES : CAP_AGG, label);
}

export async function loadPerdidosTotal(params = {}) {
  const rows = await loadPerdidos({ ...params, granularity: null });
  return sumTotal(rows);
}

// ═════════════════════════════════════════════════════════════════════════════
// DESQUALIFICADOS
// ═════════════════════════════════════════════════════════════════════════════

export const DESQ_ETAPA_ID = 6659;

export async function loadDesqualificados(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('desqualificados', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadDesqualificadosUncached(withLoaderPriority(options, meta)),
    TTL_DASHBOARD,
  );
}

async function loadDesqualificadosUncached({ start, end, equipe, produto, granularity, mode, priority = 'high' }) {
  const gran = mapGranularity(granularity);
  const isSafra = String(mode || '').toLowerCase() === 'safra';
  const safraClause = isSafra
    ? `
      AND d.data_criacao_deal >= $1::date
      AND d.data_criacao_deal <  $2::date`
    : '';

  let base = `
    SELECT DISTINCT ON (d.deal_id)
      d.deal_id,
      COALESCE(NULLIF(TRIM(c.nome), ''), 'Sem responsável') AS colaborador,
      COALESCE(c.nome_equipe, '') AS equipe,
      h.data_movimentacao::date AS data_entrada_etapa
    FROM core.historico_movimentacoes h
    INNER JOIN core.deals d ON d.deal_id = h.deal_id
    LEFT JOIN core.colaboradores c
      ON c.colaborador_id = COALESCE(d.closer_id, d.responsavel_id)
    LEFT JOIN core.produtos pr ON pr.produto_id = d.produto_id
    WHERE h.etapa_nova_id = ${DESQ_ETAPA_ID}
      AND d.etapa_id = ${DESQ_ETAPA_ID}
      AND h.data_movimentacao >= $1::date
      AND h.data_movimentacao <  $2::date${safraClause}
  `;

  const params = [start, end];
  let idx = 3;
  if (equipe && equipe !== 'todas') {
    base += ` AND LOWER(TRIM(c.nome_equipe)) = LOWER(TRIM($${idx}))`;
    params.push(equipe); idx++;
  }
  const prod = buildProdutoClause(produto, 'pr.nome_produto', idx);
  base += prod.clause;
  params.push(...prod.params);
  base += ` ORDER BY d.deal_id, h.data_movimentacao DESC`;

  const query = gran
    ? `SELECT colaborador, equipe,
              (DATE_TRUNC('${gran}', data_entrada_etapa))::date AS periodo,
              COUNT(*)::int AS total
        FROM (${base}) q
        GROUP BY colaborador, equipe, (DATE_TRUNC('${gran}', data_entrada_etapa))::date
        ORDER BY periodo, colaborador`
    : `SELECT colaborador, equipe, COUNT(*)::int AS total
        FROM (${base}) q
        GROUP BY colaborador, equipe
        ORDER BY colaborador`;

  const result = await analyticsQuery(query, params, priority);
  const label = `desqualificados:${gran || 'agg'}`;
  warnIfLarge(result.rows, label);
  return capRows(result.rows, gran ? CAP_SERIES : CAP_AGG, label);
}

export async function loadDesqualificadosTotal(params = {}) {
  const rows = await loadDesqualificados({ ...params, granularity: null });
  return sumTotal(rows);
}

// ═════════════════════════════════════════════════════════════════════════════
// LEADS RECEBIDOS — série temporal
// ═════════════════════════════════════════════════════════════════════════════

export async function loadLeadsRecebidosGran(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('leads-recebidos-gran', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadLeadsRecebidosGranUncached(withLoaderPriority(options, meta)),
    TTL_LEADS,
  );
}

async function loadLeadsRecebidosGranUncached({ start, end, equipe, produto, granularity, priority = 'high' }) {
  const gran = mapGranularity(granularity);
  let query = `
    SELECT
      COALESCE(NULLIF(TRIM(c.nome), ''), 'Sem responsável') AS colaborador,
      COALESCE(c.nome_equipe, '') AS equipe,
      (DATE_TRUNC('${gran}', d.data_distribuicao_comercial))::date AS periodo,
      COUNT(DISTINCT d.deal_id)::int AS total
    FROM core.deals d
    LEFT JOIN core.colaboradores c
      ON c.colaborador_id = COALESCE(d.closer_id, d.responsavel_id)
    LEFT JOIN core.produtos pr
      ON pr.produto_id = d.produto_id
    WHERE d.data_distribuicao_comercial IS NOT NULL
      AND d.data_distribuicao_comercial >= $1::date
      AND d.data_distribuicao_comercial <  $2::date
  `;
  const params = [start, end];
  let idx = 3;
  if (equipe && equipe !== 'todas') {
    query += ` AND LOWER(TRIM(c.nome_equipe)) = LOWER(TRIM($${idx}))`;
    params.push(equipe); idx++;
  }
  const prod = buildProdutoClause(produto, 'pr.nome_produto', idx);
  query += prod.clause;
  params.push(...prod.params);
  query += `
    GROUP BY
      COALESCE(NULLIF(TRIM(c.nome), ''), 'Sem responsável'),
      COALESCE(c.nome_equipe, ''),
      (DATE_TRUNC('${gran}', d.data_distribuicao_comercial))::date
    ORDER BY
      (DATE_TRUNC('${gran}', d.data_distribuicao_comercial))::date,
      COALESCE(NULLIF(TRIM(c.nome), ''), 'Sem responsável')
  `;
  const result = await analyticsQuery(query, params, priority);
  const label = `leads-recebidos:gran:${gran}`;
  warnIfLarge(result.rows, label);
  return capRows(result.rows, CAP_SERIES, label);
}

// ═════════════════════════════════════════════════════════════════════════════
// LEADS RECEBIDOS — agregado por colaborador
// ═════════════════════════════════════════════════════════════════════════════

export async function loadLeadsRecebidosAgg(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('leads-recebidos-agg', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadLeadsRecebidosAggUncached(withLoaderPriority(options, meta)),
    TTL_LEADS,
  );
}

async function loadLeadsRecebidosAggUncached({ start, end, equipe, produto, priority = 'high' }) {
  let query = `
    WITH assinatura_por_deal AS (
      SELECT deal_id,
        MIN(data_assinatura) FILTER (
          WHERE data_assinatura IS NOT NULL
            AND UPPER(COALESCE(status_assinatura, '')) = 'ASSINADO'
        ) AS data_assinatura
      FROM core.assinaturas
      WHERE deal_id IS NOT NULL
      GROUP BY deal_id
    ),
    protocolo_por_deal AS (
      SELECT deal_id,
        MIN(data_protocolo) FILTER (
          WHERE data_protocolo IS NOT NULL
            AND (NULLIF(BTRIM(numero_processo), '') IS NOT NULL
              OR NULLIF(BTRIM(numero_protocolo), '') IS NOT NULL)
        ) AS data_protocolo
      FROM core.processos
      WHERE deal_id IS NOT NULL
      GROUP BY deal_id
    ),
    base AS (
      SELECT
        d.deal_id,
        d.data_distribuicao_comercial::date AS data_recebimento,
        COALESCE(d.closer_id, d.responsavel_id) AS colaborador_id,
        c.nome AS colaborador,
        c.nome_equipe,
        c.unidade_id,
        COALESCE(p.nome_pipeline, 'Sem pipeline') AS pipeline,
        COALESCE(e.nome_etapa,    'Sem etapa')    AS etapa,
        COALESCE(pr.nome_produto, 'Sem produto')  AS produto,
        a.data_assinatura,
        d.data_ganho,
        pp.data_protocolo
      FROM core.deals d
      LEFT JOIN core.colaboradores c
        ON c.colaborador_id = COALESCE(d.closer_id, d.responsavel_id)
      LEFT JOIN ops.crm_pipelines p
        ON p.pipeline_id = d.pipeline_id
      LEFT JOIN ops.crm_etapas e
        ON e.etapa_id = d.etapa_id
       AND (p.crm IS NULL OR e.crm = p.crm)
      LEFT JOIN core.produtos pr
        ON pr.produto_id = d.produto_id
      LEFT JOIN assinatura_por_deal a
        ON a.deal_id = d.deal_id
      LEFT JOIN protocolo_por_deal pp
        ON pp.deal_id = d.deal_id
      WHERE d.data_distribuicao_comercial IS NOT NULL
        AND d.data_distribuicao_comercial >= $1::date
        AND d.data_distribuicao_comercial <  $2::date
  `;
  const params = [start, end];
  let idx = 3;
  if (equipe && equipe !== 'todas') {
    query += ` AND LOWER(TRIM(c.nome_equipe)) = LOWER(TRIM($${idx}))`;
    params.push(equipe); idx++;
  }
  const prod = buildProdutoClause(produto, 'pr.nome_produto', idx);
  query += prod.clause;
  params.push(...prod.params);
  query += `
    )
    SELECT
      colaborador_id,
      COALESCE(NULLIF(TRIM(colaborador), ''), 'Sem responsável') AS colaborador,
      COALESCE(nome_equipe, '') AS equipe,
      unidade_id,
      pipeline, etapa, produto,
      COUNT(DISTINCT deal_id)::int AS leads_recebidos,
      COUNT(DISTINCT deal_id)::int AS total,
      COUNT(DISTINCT deal_id) FILTER (WHERE data_assinatura IS NOT NULL)::int AS assinados,
      COUNT(DISTINCT deal_id) FILTER (WHERE data_ganho      IS NOT NULL)::int AS ganhos,
      COUNT(DISTINCT deal_id) FILTER (WHERE data_protocolo  IS NOT NULL)::int AS protocolados,
      ROUND(100.0 * COUNT(DISTINCT deal_id) FILTER (WHERE data_assinatura IS NOT NULL)
            / NULLIF(COUNT(DISTINCT deal_id), 0), 2) AS conversao_assinatura_pct,
      ROUND(100.0 * COUNT(DISTINCT deal_id) FILTER (WHERE data_ganho IS NOT NULL)
            / NULLIF(COUNT(DISTINCT deal_id), 0), 2) AS conversao_ganho_pct,
      ROUND(100.0 * COUNT(DISTINCT deal_id) FILTER (WHERE data_protocolo IS NOT NULL)
            / NULLIF(COUNT(DISTINCT deal_id), 0), 2) AS conversao_protocolo_pct
    FROM base
    GROUP BY colaborador_id, colaborador, nome_equipe, unidade_id, pipeline, etapa, produto
    ORDER BY colaborador, pipeline, etapa
  `;
  const result = await analyticsQuery(query, params, priority);
  const label = 'leads-recebidos:agg';
  warnIfLarge(result.rows, label);
  return capRows(result.rows, CAP_AGG, label);
}

// ═════════════════════════════════════════════════════════════════════════════
// LIGAÇÕES
// ═════════════════════════════════════════════════════════════════════════════

export async function loadLigacoes(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('ligacoes', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadLigacoesUncached(withLoaderPriority(options, meta)),
    TTL_LEADS,
  );
}

async function loadLigacoesUncached({ start, end, granularity, priority = 'high' }) {
  const gran = mapGranularity(granularity);
  let query = gran
    ? `SELECT
         (DATE_TRUNC('${gran}', call_date) AT TIME ZONE 'UTC')::date AS periodo,
         agent_name AS colaborador,
         equipe,
         campaign_name AS campanha,
         COUNT(*)::int AS total_ligacoes,
         COUNT(DISTINCT lead_id)::int AS leads_distintos,
         COUNT(*) FILTER (WHERE qualification_name = ANY($3::text[]))::int AS produtivas,
         COUNT(*) FILTER (WHERE qualification_name = ANY($4::text[]))::int AS agendamentos,
         COUNT(*) FILTER (WHERE LOWER(BTRIM(qualification_name)) = ANY($5::text[]))::int AS ocorrencias,
         COUNT(*) FILTER (WHERE qualification_name = ANY($6::text[]))::int AS insucessos,
         AVG(tma)::numeric(12, 2) AS tma_medio`
    : `SELECT
         agent_name AS colaborador,
         equipe,
         campaign_name AS campanha,
         COUNT(*)::int AS total_ligacoes,
         COUNT(DISTINCT lead_id)::int AS leads_distintos,
         COUNT(*) FILTER (WHERE qualification_name = ANY($3::text[]))::int AS produtivas,
         COUNT(*) FILTER (WHERE qualification_name = ANY($4::text[]))::int AS agendamentos,
         COUNT(*) FILTER (WHERE LOWER(BTRIM(qualification_name)) = ANY($5::text[]))::int AS ocorrencias,
         COUNT(*) FILTER (WHERE qualification_name = ANY($6::text[]))::int AS insucessos,
         AVG(tma)::numeric(12, 2) AS tma_medio`;
  query += `
    FROM madm.view_base_olos_temp
    WHERE call_date >= $1::date
      AND call_date <  $2::date
  `;
  const params = [
    start, end,
    QUALIFICATIONS.productive,
    QUALIFICATIONS.appointments,
    QUALIFICATIONS.occurrences.map(v => v.trim().toLowerCase()),
    QUALIFICATIONS.failures,
  ];
  query += gran
    ? ` GROUP BY (DATE_TRUNC('${gran}', call_date) AT TIME ZONE 'UTC')::date, agent_name, equipe, campaign_name ORDER BY periodo, colaborador`
    : ` GROUP BY agent_name, equipe, campaign_name ORDER BY colaborador`;
  const result = await analyticsQuery(query, params, priority);
  const label = `ligacoes:${gran || 'agg'}`;
  warnIfLarge(result.rows, label);
  return capRows(result.rows, gran ? CAP_SERIES : CAP_AGG, label);
}

// ═════════════════════════════════════════════════════════════════════════════
// LIGAÇÕES — tabulações
// ═════════════════════════════════════════════════════════════════════════════

export async function loadLigacoesTabulacoes(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('ligacoes-tab', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadLigacoesTabulacoesUncached(withLoaderPriority(options, meta)),
    TTL_LEADS,
  );
}

async function loadLigacoesTabulacoesUncached({ start, end, categoria, priority = 'high' }) {
  const categories = {
    productive:   QUALIFICATIONS.productive,
    appointments: QUALIFICATIONS.appointments,
    occurrences:  QUALIFICATIONS.occurrences,
    failures:     QUALIFICATIONS.failures,
  };
  const qualifications = categories[categoria];
  if (!qualifications) {
    const err = new Error('categoria inválida');
    err.status = 400;
    throw err;
  }
  const query = `
    SELECT qualification_name AS tabulacao,
           agent_name AS colaborador,
           equipe AS equipe,
           COUNT(*)::int AS total
    FROM madm.view_base_olos_temp
    WHERE call_date >= $1::date
      AND call_date <  $2::date
      AND LOWER(BTRIM(qualification_name)) = ANY($3::text[])
    GROUP BY qualification_name, agent_name, equipe
    ORDER BY total DESC, tabulacao
  `;
  const params = [start, end, qualifications.map(v => v.trim().toLowerCase())];
  const result = await analyticsQuery(query, params, priority);
  const label = `ligacoes-tab:${categoria}`;
  warnIfLarge(result.rows, label);
  return capRows(result.rows, CAP_AGG, label);
}

// ═════════════════════════════════════════════════════════════════════════════
// LIGAÇÕES PRODUTIVAS (retorna Array<{ total }> — cache com TTL curto)
// ═════════════════════════════════════════════════════════════════════════════

export async function loadLigacoesProdutivas(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('ligacoes-produtivas', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadLigacoesProdutivasUncached(withLoaderPriority(options, meta)),
    TTL_LEADS,
  );
}

async function loadLigacoesProdutivasUncached({ start, end, equipe, colaborador, priority = 'high' }) {
  let query = `
    SELECT COUNT(*)::int AS total
    FROM madm.view_base_olos_temp
    WHERE qualification_name = ANY($1::text[])
      AND call_date >= $2::date
      AND call_date <  $3::date
  `;
  const params = [QUALIFICATIONS.productive, start, end];
  let idx = 4;
  if (equipe && equipe !== 'todas') {
    const nomesEquipe = await resolveNomesPorEquipe(equipe);
    if (nomesEquipe.length === 0) return [{ total: 0 }];
    query += ` AND agent_name = ANY($${idx}::text[])`;
    params.push(nomesEquipe); idx++;
  }
  if (colaborador) {
    query += ` AND LOWER(TRIM(agent_name)) = LOWER(TRIM($${idx}))`;
    params.push(colaborador);
  }
  const result = await analyticsQuery(query, params, priority);
  return result.rows;
}

// ═════════════════════════════════════════════════════════════════════════════
// LEADS POR ETAPA
// ═════════════════════════════════════════════════════════════════════════════

export async function loadLeadsStages(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('leads-stages', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadLeadsStagesUncached(withLoaderPriority(options, meta)),
    TTL_LEADS,
  );
}

async function loadLeadsStagesUncached({ start, end, equipe, produto, priority = 'high' }) {
  let query = `
    SELECT
      COALESCE(NULLIF(TRIM(c.nome), ''), 'Sem responsável') AS colaborador,
      COALESCE(e.nome_etapa,    'Sem etapa')    AS etapa_lead,
      COALESCE(p.nome_pipeline, 'Sem pipeline') AS pipeline,
      COUNT(DISTINCT d.deal_id)::int            AS total
    FROM core.deals d
    LEFT JOIN core.colaboradores c
      ON c.colaborador_id = COALESCE(d.closer_id, d.responsavel_id)
    LEFT JOIN ops.crm_pipelines p
      ON p.pipeline_id = d.pipeline_id
    LEFT JOIN ops.crm_etapas e
      ON e.etapa_id = d.etapa_id
     AND (p.crm IS NULL OR e.crm = p.crm)
    LEFT JOIN core.produtos pr
      ON pr.produto_id = d.produto_id
    WHERE d.data_distribuicao_comercial IS NOT NULL
      AND d.data_distribuicao_comercial >= $1::date
      AND d.data_distribuicao_comercial <  $2::date
  `;
  const params = [start, end];
  let idx = 3;
  if (equipe && equipe !== 'todas') {
    query += ` AND LOWER(TRIM(c.nome_equipe)) = LOWER(TRIM($${idx}))`;
    params.push(equipe); idx++;
  }
  const prod = buildProdutoClause(produto, 'pr.nome_produto', idx);
  query += prod.clause;
  params.push(...prod.params);
  query += `
    GROUP BY
      COALESCE(NULLIF(TRIM(c.nome), ''), 'Sem responsável'),
      COALESCE(e.nome_etapa,    'Sem etapa'),
      COALESCE(p.nome_pipeline, 'Sem pipeline')
    ORDER BY colaborador, etapa_lead
  `;
  const result = await analyticsQuery(query, params, priority);
  const label = 'leads-stages';
  warnIfLarge(result.rows, label);
  return capRows(result.rows, CAP_AGG, label);
}

// ═════════════════════════════════════════════════════════════════════════════
// CATÁLOGO DE ETAPAS
// ═════════════════════════════════════════════════════════════════════════════

export async function loadLeadsStagesCatalog(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('leads-stages-catalog', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadLeadsStagesCatalogUncached(withLoaderPriority(options, meta)),
    TTL_HEAVY,
  );
}

async function loadLeadsStagesCatalogUncached({ start, end, priority = 'high' }) {
  const query = `
    SELECT DISTINCT
      COALESCE(p.nome_pipeline, 'Sem pipeline')  AS pipeline,
      COALESCE(p.crm,           '(sem crm)')     AS crm,
      COALESCE(e.nome_etapa,    'Sem etapa')     AS etapa,
      COALESCE(pr.nome_produto, '(sem produto)') AS produto
    FROM core.deals d
    LEFT JOIN ops.crm_pipelines p ON p.pipeline_id = d.pipeline_id
    LEFT JOIN ops.crm_etapas   e ON e.etapa_id   = d.etapa_id
                                AND (p.crm IS NULL OR e.crm = p.crm)
    LEFT JOIN core.produtos    pr ON pr.produto_id = d.produto_id
    WHERE d.data_distribuicao_comercial IS NOT NULL
      AND d.data_distribuicao_comercial >= $1::date
      AND d.data_distribuicao_comercial <  $2::date
    ORDER BY pipeline, etapa, produto
  `;
  const result = await analyticsQuery(query, [start, end], priority);
  return result.rows;
}

// ═════════════════════════════════════════════════════════════════════════════
// PERFORMANCE SEMANAL
// ═════════════════════════════════════════════════════════════════════════════

export async function loadWeekly(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('weekly', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadWeeklyUncached(withLoaderPriority(options, meta)),
    TTL_HEAVY,
  );
}

async function loadWeeklyUncached({ start, end, priority = 'high' }) {
  const query = `
    SELECT
      (DATE_TRUNC('week', data_assinatura))::date as semana,
      COUNT(*)::int as vendas
    FROM core.view_assinados
    WHERE data_assinatura >= $1::date
      AND data_assinatura <  $2::date
      AND UPPER(TRIM(produto)) NOT IN ${EXCLUDED_PROD_PRODUCTS_SQL}
    GROUP BY (DATE_TRUNC('week', data_assinatura))::date
    ORDER BY semana
  `;
  const result = await analyticsQuery(query, [start, end], priority);
  return result.rows.map(row => ({
    semana: row.semana,
    vendas: row.vendas,
    meta: 5,
  }));
}

// ═════════════════════════════════════════════════════════════════════════════
// ASSINADOS DIÁRIO POR EQUIPE
// ═════════════════════════════════════════════════════════════════════════════

export async function loadAssinadosDiarioPorEquipe(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('assinados-diario-eq', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadAssinadosDiarioPorEquipeUncached(withLoaderPriority(options, meta)),
    TTL_LEADS,
  );
}

async function loadAssinadosDiarioPorEquipeUncached({ inicio, fim, equipe, priority = 'high' }) {
  let query = `
    SELECT equipe_responsavel_assinatura as equipe,
           data_assinatura::date as dia,
           COUNT(*)::int as total
    FROM core.view_assinados
    WHERE data_assinatura >= $1::date
      AND data_assinatura <  $2::date
      AND UPPER(TRIM(produto)) NOT IN ${EXCLUDED_PROD_PRODUCTS_SQL}
  `;
  const params = [inicio, fim];
  if (equipe && equipe !== 'todas') {
    query += ` AND LOWER(TRIM(equipe_responsavel_assinatura)) = LOWER(TRIM($3))`;
    params.push(equipe);
  }
  query += ` GROUP BY equipe_responsavel_assinatura, dia ORDER BY dia, equipe_responsavel_assinatura`;
  const result = await analyticsQuery(query, params, priority);
  const label = 'assinados-diario-eq';
  warnIfLarge(result.rows, label);
  const capped = capRows(result.rows, CAP_SERIES, label);
  return capped.map(item => ({
    equipe: item.equipe,
    time: item.equipe,
    dia: item.dia instanceof Date ? item.dia.toISOString().slice(0, 10) : item.dia,
    total: Number(item.total) || 0,
  }));
}

// ═════════════════════════════════════════════════════════════════════════════
// ASSINADOS DIÁRIO POR COLABORADOR
// ═════════════════════════════════════════════════════════════════════════════

export async function loadAssinadosDiarioColaborador(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('assinados-diario-col', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadAssinadosDiarioColaboradorUncached(withLoaderPriority(options, meta)),
    TTL_LEADS,
  );
}

async function loadAssinadosDiarioColaboradorUncached({ inicio, fim, priority = 'high' }) {
  const query = `
    SELECT data_assinatura::date as dia,
           consultor_responsavel_assinatura as colaborador,
           COUNT(*)::int as total
    FROM core.view_assinados
    WHERE data_assinatura >= $1::date
      AND data_assinatura <  $2::date
    GROUP BY dia, consultor_responsavel_assinatura
    ORDER BY dia, consultor_responsavel_assinatura
  `;
  const result = await analyticsQuery(query, [inicio, fim], priority);
  const label = 'assinados-diario-col';
  warnIfLarge(result.rows, label);
  const capped = capRows(result.rows, CAP_SERIES, label);
  return capped.map(item => ({
    dia: item.dia instanceof Date ? item.dia.toISOString().slice(0, 10) : item.dia,
    colaborador: item.colaborador,
    total: Number(item.total) || 0,
  }));
}

// ═════════════════════════════════════════════════════════════════════════════
// DEMANDA — 10min fresco / 30min stale
// ═════════════════════════════════════════════════════════════════════════════

export async function loadDemanda(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('demanda', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadDemandaUncached(withLoaderPriority(options, meta)),
    TTL_DEMANDA,
  );
}

async function loadDemandaUncached({ tipo, equipe, produto, priority = 'high' }) {
  const baseSelect = `
    SELECT
      c.nome AS colaborador,
      COALESCE(cc.nome_equipe, '') AS equipe,
      a.lead_id,
      a.deal_id,
      (a.data_emissao    AT TIME ZONE 'UTC')::date AS data_emissao,
      (a.data_assinatura AT TIME ZONE 'UTC')::date AS data_assinatura,
      (d.data_ganho      AT TIME ZONE 'UTC')::date AS data_ganho,
      p.nome_pipeline AS pipeline,
      e.nome_etapa    AS etapa,
      COALESCE(pr.nome_produto, 'Sem produto') AS produto
    FROM core.assinaturas a
    INNER JOIN core.colaboradores c
      ON c.colaborador_id = a.consultor_responsavel_assinatura_id
    INNER JOIN core.deals d
      ON d.deal_id = a.deal_id
    LEFT JOIN core.view_app_colaboradores cc
      ON cc.nome = c.nome
    LEFT JOIN ops.crm_pipelines p
      ON p.pipeline_id = d.pipeline_id AND p.crm = 'HUBSPOT'
    LEFT JOIN ops.crm_etapas e
      ON e.etapa_id = d.etapa_id AND e.crm = 'HUBSPOT'
    LEFT JOIN core.produtos pr
      ON pr.produto_id = d.produto_id
  `;
  const where = tipo === 'atual'
    ? `WHERE a.data_assinatura >= DATE_TRUNC('month', CURRENT_DATE)`
    : `WHERE a.data_assinatura <  DATE_TRUNC('month', CURRENT_DATE)
         AND d.data_ganho IS NULL`;
  let query = `${baseSelect} ${where}`;
  const params = [];
  let idx = 1;
  if (equipe && equipe !== 'todas') {
    query += ` AND LOWER(TRIM(cc.nome_equipe)) = LOWER(TRIM($${idx}))`;
    params.push(equipe); idx++;
  }
  const prod = buildProdutoClause(produto, 'pr.nome_produto', idx);
  query += prod.clause;
  params.push(...prod.params);
  query += ` ORDER BY a.data_assinatura DESC`;
  const result = await analyticsQuery(query, params, priority);
  const label = `demanda:${tipo}`;
  warnIfLarge(result.rows, label);
  return capRows(result.rows, CAP_DETAIL, label);
}

// ═════════════════════════════════════════════════════════════════════════════
// QUANTIDADE DE CARDS POR ETAPA
// ═════════════════════════════════════════════════════════════════════════════

export const STAGE_COUNT_ETAPAS = Object.freeze({
  em_contato:           Object.freeze([6650, 8594, 14105]),
  coleta:               Object.freeze([8595, 6651, 14106]),
});

function etapaList(ids) {
  return ids.map((n) => {
    const v = Number(n);
    if (!Number.isInteger(v) || v <= 0) throw new Error(`etapa_id inválido: ${n}`);
    return v;
  }).join(', ');
}

export async function loadStageCounts(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('stage-counts', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadStageCountsUncached(withLoaderPriority(options, meta)),
    TTL_LEADS,
  );
}

async function loadStageCountsUncached({
  start,
  end,
  equipe,
  produto,
  mode,
  colaboradorIds = null,
  priority = 'high',
}) {
  if (Array.isArray(colaboradorIds) && colaboradorIds.length === 0) return [];

  const isSafra = String(mode || '').toLowerCase() === 'safra';
  const params = [start, end];
  let idx = 3;
  let filters = '';

  if (isSafra) {
    filters += `
      AND d.data_criacao_deal IS NOT NULL
      AND d.data_criacao_deal >= $1::date
      AND d.data_criacao_deal <  $2::date`;
  }
  if (equipe && equipe !== 'todas') {
    filters += ` AND LOWER(TRIM(c.nome_equipe)) = LOWER(TRIM($${idx}))`;
    params.push(equipe); idx++;
  }
  if (Array.isArray(colaboradorIds)) {
    filters += ` AND COALESCE(d.closer_id, d.responsavel_id)::text = ANY($${idx}::text[])`;
    params.push(colaboradorIds.map(String)); idx++;
  }
  const prod = buildProdutoClause(produto, 'pr.nome_produto', idx);
  filters += prod.clause;
  params.push(...prod.params);

  const joins = `
      LEFT JOIN core.colaboradores c
        ON c.colaborador_id = COALESCE(d.closer_id, d.responsavel_id)
      LEFT JOIN core.produtos pr
        ON pr.produto_id = d.produto_id`;
  const cols = `
        d.deal_id,
        c.colaborador_id::text                                AS colaborador_id,
        COALESCE(NULLIF(TRIM(c.nome), ''), 'Sem responsável') AS colaborador,
        COALESCE(c.nome_equipe, '')                           AS equipe`;
  const stageCte = (etapa, ids) => `
      SELECT ${cols}, '${etapa}' AS etapa
      FROM core.historico_movimentacoes h
      INNER JOIN core.deals d ON d.deal_id = h.deal_id${joins}
      WHERE h.etapa_nova_id IN (${etapaList(ids)})
        AND h.data_movimentacao >= $1::date
        AND h.data_movimentacao <  $2::date${filters}`;

   const query = `
    WITH movimentos AS (
      SELECT ${cols}, 'recebidos' AS etapa
      FROM core.deals d${joins}
      WHERE d.data_distribuicao_comercial IS NOT NULL
        AND d.data_distribuicao_comercial >= $1::date
        AND d.data_distribuicao_comercial <  $2::date${filters}
      UNION ALL${stageCte('em_contato', STAGE_COUNT_ETAPAS.em_contato)}
      UNION ALL${stageCte('coleta', STAGE_COUNT_ETAPAS.coleta)}
    )
    SELECT
      colaborador_id, colaborador, equipe,
      COUNT(DISTINCT deal_id) FILTER (WHERE etapa = 'recebidos')::int            AS recebidos,
      COUNT(DISTINCT deal_id) FILTER (WHERE etapa = 'em_contato')::int           AS em_contato,
      COUNT(DISTINCT deal_id) FILTER (WHERE etapa = 'coleta')::int               AS coleta
    FROM movimentos
    GROUP BY colaborador_id, colaborador, equipe
    ORDER BY recebidos DESC, colaborador
  `;

  const result = await analyticsQuery(query, params, priority);
  const label = 'stage-counts';
  warnIfLarge(result.rows, label);
  return capRows(result.rows, CAP_AGG, label);
}

// ═════════════════════════════════════════════════════════════════════════════
// ASSINADOS / EMITIDOS DO FUNIL (safra x produção)
// ═════════════════════════════════════════════════════════════════════════════

export async function loadAssinaturasFunil(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('assinaturas-funil', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadAssinaturasFunilUncached(withLoaderPriority(options, meta)),
    TTL_HEAVY,
  );
}

async function loadAssinaturasFunilUncached({
  start,
  end,
  equipe,
  produto,
  mode,
  colaboradorIds = null,
  priority = 'high',
}) {
  if (Array.isArray(colaboradorIds) && colaboradorIds.length === 0) return [];

  const isSafra = String(mode || '').toLowerCase() === 'safra';

  if (!isSafra) {
    const params = [start, end];
    let idx = 3;
    let emitidosFilters = '';
    let assinadosFilters = '';

    if (equipe && equipe !== 'todas') {
      emitidosFilters += ` AND LOWER(TRIM(COALESCE(NULLIF(TRIM(e.equipe_responsavel_emissao), ''), c.nome_equipe, ''))) = LOWER(TRIM($${idx}))`;
      assinadosFilters += ` AND LOWER(TRIM(COALESCE(NULLIF(TRIM(a.equipe_responsavel_assinatura), ''), c.nome_equipe, ''))) = LOWER(TRIM($${idx}))`;
      params.push(equipe); idx++;
    }
    if (Array.isArray(colaboradorIds)) {
      emitidosFilters += ` AND c.colaborador_id::text = ANY($${idx}::text[])`;
      assinadosFilters += ` AND c.colaborador_id::text = ANY($${idx}::text[])`;
      params.push(colaboradorIds.map(String)); idx++;
    }
    const prodEmit = buildProdutoClause(produto, 'e.produto', idx, { excludeQuinquenio: false });
    const prodAssin = buildProdutoClause(produto, 'a.produto', idx, { excludeQuinquenio: false });
    emitidosFilters += prodEmit.clause;
    assinadosFilters += prodAssin.clause;
    params.push(...prodEmit.params);

    const query = `
      WITH colaboradores_unicos AS (
        SELECT DISTINCT ON (LOWER(TRIM(nome)))
          colaborador_id,
          nome,
          nome_equipe
        FROM core.colaboradores
        WHERE nome IS NOT NULL AND TRIM(nome) <> ''
        ORDER BY LOWER(TRIM(nome)), colaborador_id
      ),
      emitidos_base AS (
        SELECT
          c.colaborador_id::text                                                   AS colaborador_id,
          COALESCE(NULLIF(TRIM(e.consultor_responsavel_emissao), ''), 'Sem responsável') AS colaborador,
          COALESCE(NULLIF(TRIM(e.equipe_responsavel_emissao), ''), c.nome_equipe, '')    AS equipe,
          COUNT(*)::int                                                            AS emitidos,
          0::int                                                                   AS assinados
        FROM core.view_emitidos e
        LEFT JOIN colaboradores_unicos c
          ON LOWER(TRIM(c.nome)) = LOWER(TRIM(e.consultor_responsavel_emissao))
        WHERE e.data_emissao >= $1::date
          AND e.data_emissao <  $2::date${emitidosFilters}
        GROUP BY c.colaborador_id,
                 COALESCE(NULLIF(TRIM(e.consultor_responsavel_emissao), ''), 'Sem responsável'),
                 COALESCE(NULLIF(TRIM(e.equipe_responsavel_emissao), ''), c.nome_equipe, '')
      ),
      assinados_base AS (
        SELECT
          c.colaborador_id::text                                                      AS colaborador_id,
          COALESCE(NULLIF(TRIM(a.consultor_responsavel_assinatura), ''), 'Sem responsável') AS colaborador,
          COALESCE(NULLIF(TRIM(a.equipe_responsavel_assinatura), ''), c.nome_equipe, '')    AS equipe,
          0::int                                                                      AS emitidos,
          COUNT(*)::int                                                               AS assinados
        FROM core.view_assinados a
        LEFT JOIN colaboradores_unicos c
          ON LOWER(TRIM(c.nome)) = LOWER(TRIM(a.consultor_responsavel_assinatura))
        WHERE a.data_assinatura >= $1::date
          AND a.data_assinatura <  $2::date${assinadosFilters}
        GROUP BY c.colaborador_id,
                 COALESCE(NULLIF(TRIM(a.consultor_responsavel_assinatura), ''), 'Sem responsável'),
                 COALESCE(NULLIF(TRIM(a.equipe_responsavel_assinatura), ''), c.nome_equipe, '')
      )
      SELECT
        colaborador_id,
        colaborador,
        equipe,
        SUM(emitidos)::int  AS emitidos,
        SUM(assinados)::int AS assinados
      FROM (
        SELECT * FROM emitidos_base
        UNION ALL
        SELECT * FROM assinados_base
      ) u
      GROUP BY colaborador_id, colaborador, equipe
      ORDER BY assinados DESC, colaborador
    `;

    const result = await analyticsQuery(query, params, priority);
    const label = 'assinaturas-funil:producao';
    warnIfLarge(result.rows, label);
    return capRows(result.rows, CAP_AGG, label);
  }

  const params = [start, end];
  let idx = 3;
  let filters = `
      AND b.data_criacao_deal IS NOT NULL
      AND b.data_criacao_deal >= $1::date
      AND b.data_criacao_deal <  $2::date`;
  if (equipe && equipe !== 'todas') {
    filters += ` AND LOWER(TRIM(c.nome_equipe)) = LOWER(TRIM($${idx}))`;
    params.push(equipe); idx++;
  }
  if (Array.isArray(colaboradorIds)) {
    filters += ` AND b.dono_id::text = ANY($${idx}::text[])`;
    params.push(colaboradorIds.map(String)); idx++;
  }
  const prod = buildProdutoClause(produto, 'pr.nome_produto', idx);
  filters += prod.clause;
  params.push(...prod.params);

  const query = `
    WITH base AS (
      SELECT
        a.assinatura_id,
        a.produto_id,
        COALESCE(d1.deal_id, d2.deal_id)                     AS deal_id,
        COALESCE(d1.data_criacao_deal, d2.data_criacao_deal) AS data_criacao_deal,
        COALESCE(d1.closer_id, d1.responsavel_id,
                 d2.closer_id, d2.responsavel_id)           AS dono_deal_id,
        a.consultor_responsavel_assinatura_id,
        a.consultor_responsavel_emissao_id,
        a.data_emissao,
        a.data_assinatura,
        a.status_assinatura
      FROM core.assinaturas a
      LEFT JOIN core.deals d1
        ON d1.deal_id = a.deal_id
      LEFT JOIN core.deals d2
        ON a.deal_id IS NULL
       AND d2.hubspot_deal_id = a.hubspot_deal_id
       AND d2.crm_origem = 'HUBSPOT'
       AND d2.is_deleted IS NOT TRUE
      WHERE a.tipo_emissao = 'ORIGINAL'
        AND a.data_cancelamento IS NULL
    ),
    eventos AS (
      SELECT b.*, 'emitidos' AS tipo,
             COALESCE(b.consultor_responsavel_emissao_id,
                      b.consultor_responsavel_assinatura_id,
                      b.dono_deal_id) AS dono_id
      FROM base b
      WHERE b.data_emissao IS NOT NULL
        AND b.data_emissao >= $1::date
        AND b.data_emissao <  $2::date
      UNION ALL
      SELECT b.*, 'assinados' AS tipo,
             COALESCE(b.consultor_responsavel_assinatura_id,
                      b.dono_deal_id) AS dono_id
      FROM base b
      WHERE b.data_assinatura IS NOT NULL
        AND UPPER(TRIM(COALESCE(b.status_assinatura, ''))) = 'ASSINADO'
        AND b.data_assinatura >= $1::date
        AND b.data_assinatura <  $2::date
    )
    SELECT
      c.colaborador_id::text                                AS colaborador_id,
      COALESCE(NULLIF(TRIM(c.nome), ''), 'Sem responsável') AS colaborador,
      COALESCE(c.nome_equipe, '')                           AS equipe,
      COUNT(DISTINCT COALESCE(b.deal_id::text, 'assinatura:' || b.assinatura_id::text))
        FILTER (WHERE b.tipo = 'emitidos')::int  AS emitidos,
      COUNT(DISTINCT COALESCE(b.deal_id::text, 'assinatura:' || b.assinatura_id::text))
        FILTER (WHERE b.tipo = 'assinados')::int AS assinados
    FROM eventos b
    LEFT JOIN core.colaboradores c ON c.colaborador_id = b.dono_id
    LEFT JOIN core.produtos pr     ON pr.produto_id    = b.produto_id
    WHERE 1 = 1${filters}
    GROUP BY c.colaborador_id, COALESCE(NULLIF(TRIM(c.nome), ''), 'Sem responsável'), COALESCE(c.nome_equipe, '')
    ORDER BY assinados DESC, colaborador
  `;

  const result = await analyticsQuery(query, params, priority);
  const label = 'assinaturas-funil:safra';
  warnIfLarge(result.rows, label);
  return capRows(result.rows, CAP_AGG, label);
}

// ═════════════════════════════════════════════════════════════════════════════
// DISCADOR × ASSINATURAS  (já sargável no original — sem mudanças)
// ═════════════════════════════════════════════════════════════════════════════

const SQL_ACENTOS = 'ÁÀÂÃÄáàâãäÉÈÊËéèêëÍÌÎÏíìîïÓÒÔÕÖóòôõöÚÙÛÜúùûüÇçÑñ';
const SQL_SEM_ACENTOS = 'AAAAAaaaaaEEEEeeeeIIIIiiiiOOOOOoooooUUUUuuuuCcNn';
const sqlNameKey = (expr) =>
  `UPPER(REGEXP_REPLACE(TRIM(TRANSLATE(COALESCE(${expr}, ''), '${SQL_ACENTOS}', '${SQL_SEM_ACENTOS}')), '\\s+', ' ', 'g'))`;

const sqlPhoneKey = (expr) =>
  `REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(COALESCE(${expr}::text, ''), '\\D', '', 'g'), '^0+', ''), '^55(?=\\d{10,11}$)', '')`;

export async function loadDiscadorResultado(options = {}) {
  const { priority, ...cacheParams } = options;
  const key = metricCacheKey('discador-resultado', cacheParams);
  return cacheFirst(
    key,
    (meta) => loadDiscadorResultadoUncached(withLoaderPriority(options, meta)),
    TTL_DISC,
  );
}

async function loadDiscadorResultadoUncached({ start, end, granularity, priority = 'high' }) {
  const daily = granularity === 'daily';
  const query = `
    WITH periodo AS MATERIALIZED (
      SELECT $1::date AS inicio, $2::date AS fim
    ),
    equipes_excluidas (equipe) AS (
      VALUES
        ('Coordenacao Closer'),('Departamento Backoffice'),('Diretoria'),
        ('Departamento Marketing'),('Departamento Comercial'),
        ('Equipe Erika'),('Equipe Leonardo'),('Equipe Leticia'),
        ('Equipe Michael'),('Equipe Erica'),('Equipe Thales'),
        ('Equipe Yuri'),('Equipe Rodolfo'),('Equipe Jennifer'),
        ('Equipe Natalia'),('Equipe Maria Eduarda'),('Equipe Reciclagem'),
        (''),('Equipe'),('Equipe Camila'),('Sales Ops'),
        ('Equipe Elizandra'),('Equipe Bruno Abreu'),('Equipe Lucas Magno'),
        ('Equipe SP1'),('Equipe Marcia'),('Equipe Lucilene'),('backoffice'),
        ('Equipe Debora'),('Equipe Curitiba'),('Equipe Gabriela Toledo'),
        ('Equipe SP01'),('Equipe Adriele'),('Equipe Toledo'),('Equipe Priscila'),
        ('Equipe Maiana'),('Equipe Marcio')
    ),
    equipes_excluidas_norm AS MATERIALIZED (
      SELECT DISTINCT LOWER(TRIM(equipe)) AS equipe_norm
      FROM equipes_excluidas
    ),
    classificacao (qualification_name, categoria) AS MATERIALIZED (
      VALUES
        ('Acidente a mais de 20 anos','cpc_sem_negocio'),
        ('Acidente recente','cpc_sem_negocio'),
        ('Aposentado','cpc_sem_negocio'),
        ('BPC - LOAS Desqualificado','cpc_sem_negocio'),
        ('BPC - LOAS Ganho','cpc_sem_negocio'),
        ('Cliente atritado','cpc_sem_negocio'),
        ('Cliente desconhece o cadastro','cpc_sem_negocio'),
        ('Contribuinte individual - autonomo','cpc_sem_negocio'),
        ('Em processo com a MADM','cpc_sem_negocio'),
        ('Fora do periodo aquisitivo','cpc_sem_negocio'),
        ('Fora do periodo de graca','cpc_sem_negocio'),
        ('Ja recebe o auxilio-acidente','cpc_sem_negocio'),
        ('Ja revisado','cpc_sem_negocio'),
        ('Ja tem acao','cpc_sem_negocio'),
        ('Ja tem advogado','cpc_sem_negocio'),
        ('Ja tem processo de auxilio acidente','cpc_sem_negocio'),
        ('Nao aposentado','cpc_sem_negocio'),
        ('Nao concomitante','cpc_sem_negocio'),
        ('Nao tem direito','cpc_sem_negocio'),
        ('Nunca sofreu acidente','cpc_sem_negocio'),
        ('Nunca trabalhou de carteira assinada','cpc_sem_negocio'),
        ('Pensionista','cpc_sem_negocio'),
        ('Recebendo auxilio-doenca','cpc_sem_negocio'),
        ('Sem interesse','cpc_sem_negocio'),
        ('Sem sequela','cpc_sem_negocio'),
        ('Trabalhando','cpc_sem_negocio'),
        ('Emissao de contrato','cpc_a'),
        ('Pediu contato via WhatsApp','cpc_a'),
        ('Tratativa via WhatsApp','cpc_a'),
        ('Coleta de documentacao','cpc_a'),
        ('Mudo','mudo'),
        ('Queda de ligacao','queda_ligacao')
    ),
    classificacao_norm AS MATERIALIZED (
      SELECT LOWER(TRIM(qualification_name)) AS qualification_name_norm, categoria
      FROM classificacao
    ),

    base AS (
      SELECT
        COALESCE(NULLIF(TRIM(o.agent_name),''),'(sem agente)')      AS agent_name,
        COALESCE(NULLIF(TRIM(o.campaign_name),''),'(sem campanha)') AS campaign_name,
        o.call_date::date AS data,
        o.tma,
        COALESCE(c.categoria,'outros') AS categoria
      FROM madm.view_base_olos_temp o
      CROSS JOIN periodo p
      LEFT JOIN classificacao_norm c
        ON LOWER(TRIM(o.qualification_name)) = c.qualification_name_norm
      WHERE o.call_date >= p.inicio
        AND o.call_date <  p.fim + INTERVAL '1 day'
    ),

    colaboradores_norm AS (
      SELECT
        c.colaborador_id,
        TRIM(c.nome)                       AS nome,
        NULLIF(TRIM(c.nome_equipe), '')    AS nome_equipe,
        c.unidade_id,
        ${sqlNameKey('c.nome')}            AS nome_key,
        (ee.equipe_norm IS NOT NULL)       AS excluida
      FROM core.colaboradores c
      LEFT JOIN equipes_excluidas_norm ee
        ON LOWER(TRIM(COALESCE(c.nome_equipe,''))) = ee.equipe_norm
      WHERE NULLIF(TRIM(c.nome), '') IS NOT NULL
    ),
    colaboradores_unicos AS (
      SELECT
        nome_key,
        (ARRAY_AGG(colaborador_id ORDER BY excluida, colaborador_id))[1] AS colaborador_id,
        (ARRAY_AGG(unidade_id ORDER BY excluida, (unidade_id IS NULL), colaborador_id))[1] AS unidade_id,
        STRING_AGG(DISTINCT nome_equipe, ' / ' ORDER BY nome_equipe)
          FILTER (WHERE NOT excluida AND nome_equipe IS NOT NULL) AS nome_equipe,
        BOOL_AND(excluida) AS somente_equipes_excluidas
      FROM colaboradores_norm
      GROUP BY nome_key
    ),
    colaboradores_por_id AS (
      SELECT colaborador_id, MAX(nome) AS nome
      FROM colaboradores_norm
      GROUP BY colaborador_id
    ),

    assinaturas_unicas AS MATERIALIZED (
      SELECT DISTINCT ON (a.deal_id)
        a.deal_id,
        ${sqlPhoneKey('a.telefone')} AS phone_key,
        a.data_assinatura,
        a.consultor_responsavel_assinatura_id
      FROM core.assinaturas a
      CROSS JOIN periodo p
      WHERE a.deal_id IS NOT NULL
        AND a.data_assinatura >= p.inicio
        AND a.data_assinatura <  p.fim + INTERVAL '1 day'
      ORDER BY a.deal_id, a.data_assinatura DESC NULLS LAST
    ),

    ultima_ligacao AS MATERIALIZED (
      SELECT DISTINCT ON (l.phone_key)
        l.phone_key, l.agent_name, l.campaign_name
      FROM (
        SELECT
          ${sqlPhoneKey('o.number')}        AS phone_key,
          NULLIF(TRIM(o.agent_name), '')    AS agent_name,
          NULLIF(TRIM(o.campaign_name), '') AS campaign_name,
          o.call_date
        FROM madm.view_base_olos_temp o
        WHERE o.number IS NOT NULL
      ) l
      CROSS JOIN periodo p
      WHERE LENGTH(l.phone_key) >= 10
        AND l.phone_key IN (
          SELECT phone_key
          FROM assinaturas_unicas
          WHERE phone_key IS NOT NULL
            AND phone_key <> ''
        )
      ORDER BY
        l.phone_key,
        (l.call_date >= p.inicio
          AND l.call_date <  p.fim + INTERVAL '1 day') DESC,
        l.call_date DESC NULLS LAST
    ),

    assinaturas_atribuidas AS (
      SELECT
        au.deal_id,
        au.data_assinatura::date AS data,
        CASE
          WHEN cu_ag.nome_key IS NOT NULL THEN ul.agent_name
          ELSE COALESCE(NULLIF(TRIM(cp.nome), ''), ul.agent_name, '(sem agente)')
        END AS agent_name,
        COALESCE(ul.campaign_name, '(sem campanha)') AS campaign_name
      FROM assinaturas_unicas au
      INNER JOIN ultima_ligacao ul
        ON ul.phone_key = au.phone_key
      LEFT JOIN colaboradores_unicos cu_ag
        ON ul.agent_name IS NOT NULL
       AND cu_ag.nome_key = ${sqlNameKey('ul.agent_name')}
      LEFT JOIN colaboradores_por_id cp
        ON cp.colaborador_id = au.consultor_responsavel_assinatura_id
    ),
    assinaturas_agregadas AS (
      SELECT
        CASE WHEN $3::boolean THEN data ELSE NULL::date END AS data,
        ${sqlNameKey('agent_name')}    AS agent_key,
        UPPER(TRIM(campaign_name))     AS campaign_key,
        MAX(agent_name)                AS agent_name,
        MAX(campaign_name)             AS campaign_name,
        COUNT(*)                       AS assinados
      FROM assinaturas_atribuidas
      GROUP BY 1, 2, 3
    ),
    discagens_agregadas AS (
      SELECT
        CASE WHEN $3::boolean THEN data ELSE NULL::date END AS data,
        ${sqlNameKey('agent_name')}    AS agent_key,
        UPPER(TRIM(campaign_name))     AS campaign_key, 
        MAX(agent_name)                AS agent_name,
        MAX(campaign_name)             AS campaign_name,
        COUNT(*) AS total_discagens,
        COUNT(*) FILTER (WHERE categoria='cpc_sem_negocio') AS cpc_sem_negocio,
        COUNT(*) FILTER (WHERE categoria='cpc_a')           AS cpc_a,
        COUNT(*) FILTER (WHERE categoria='mudo')            AS mudo,
        COUNT(*) FILTER (WHERE categoria='queda_ligacao')   AS queda_ligacao,
        COUNT(*) FILTER (WHERE categoria IN ('cpc_sem_negocio','cpc_a')) AS cpc_total,
        SUM(COALESCE(tma,0)) AS tma_total
      FROM base
      GROUP BY 1, 2, 3
    )
    SELECT
      COALESCE(d.data, s.data)                  AS data,
      COALESCE(d.agent_name, s.agent_name)       AS agent_name,
      COALESCE(d.campaign_name, s.campaign_name) AS campaign_name,
      cu.colaborador_id,
      cu.unidade_id,
      cu.nome_equipe,
      COALESCE(d.total_discagens,0) AS total_discagens,
      COALESCE(d.cpc_sem_negocio,0) AS cpc_sem_negocio,
      COALESCE(d.cpc_a,0)           AS cpc_a,
      COALESCE(d.mudo,0)            AS mudo,
      COALESCE(d.queda_ligacao,0)   AS queda_ligacao,
      COALESCE(d.cpc_total,0)       AS cpc_total,
      COALESCE(d.tma_total,0)       AS tma_total,
      COALESCE(s.assinados,0)       AS assinados,
      ROUND(
        100.0 * COALESCE(s.assinados,0)::numeric
        / NULLIF(COALESCE(d.cpc_a,0),0),
        2
      ) AS conversao_ass_cpc_a,
      p.inicio AS periodo_inicio,
      p.fim    AS periodo_fim
    FROM discagens_agregadas d
    FULL OUTER JOIN assinaturas_agregadas s
      ON s.agent_key    = d.agent_key
     AND s.campaign_key = d.campaign_key
     AND s.data IS NOT DISTINCT FROM d.data
    LEFT JOIN colaboradores_unicos cu
      ON cu.nome_key = COALESCE(d.agent_key, s.agent_key)
    CROSS JOIN periodo p
    WHERE COALESCE(cu.somente_equipes_excluidas, FALSE) = FALSE
    ORDER BY 1, 2
  `;

  const result = await analyticsQuery(query, [start, end, daily], priority);
  const label = 'discador-resultado';
  warnIfLarge(result.rows, label);

  const rows = result.rows.map((r) => ({
    ...(r.data == null ? {} : { data: r.data }),
    agent_name: r.agent_name,
    campaign_name: r.campaign_name,
    colaborador_id: r.colaborador_id ?? null,
    unidade_id: r.unidade_id == null ? null : Number(r.unidade_id),
    nome_equipe: r.nome_equipe,
    total_discagens: Number(r.total_discagens) || 0,
    cpc_sem_negocio: Number(r.cpc_sem_negocio) || 0,
    cpc_a: Number(r.cpc_a) || 0,
    mudo: Number(r.mudo) || 0,
    queda_ligacao: Number(r.queda_ligacao) || 0,
    cpc_total: Number(r.cpc_total) || 0,
    tma_total: Number(r.tma_total) || 0,
    assinados: Number(r.assinados) || 0,
    conversao_ass_cpc_a: Number(r.conversao_ass_cpc_a) || 0,
    periodo_inicio: r.periodo_inicio,
    periodo_fim: r.periodo_fim,
  }));

  if (rows.length > CAP_AGG) {
    console.warn(`[loader:${label}] ${rows.length} linhas (acima de ${CAP_AGG}) — retornando todas.`);
  }
  return rows;
}