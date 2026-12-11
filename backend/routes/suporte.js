// backend/routes/suporte.js

import express from 'express';
import { createHash, randomUUID } from 'crypto';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { pool } from '../services/bd/db.js';
import teamsNotificador from '../suporte/teams_notificacoes.js';
import { broadcastNotification } from './notificacoes.js';
import {
  HUBSPOT_PORTAL_ID_CONFIGURED,
  buscarClienteResumo,
  moveJuridicoSupportDeal,
} from '../services/hubspot.js';
import {
  accessControl,
  getActiveSupportUser,
  isSupportSupervisor,
  normalizeAccessValue,
  validateHubSpotMovementAccess,
} from '../services/access-control.js';
import {
  DEFAULT_PRODUCT,
  PRODUCTS_BY_TEAM,
  resolveTeamProduct,
} from '../config/teamProducts.js';

const router = express.Router();
const PLACEHOLDER_UUID = '00000000-0000-0000-0000-000000000000';
const HUBSPOT_LINK_MOVEMENT = 'HUBSPOT_LINK';
const STATUS_MAP = Object.freeze({
  pendente: 'Aberto', processando: 'Em Andamento', concluido: 'Concluído',
  suporte: 'Aguardando Suporte', aviso: 'Aviso', erro: 'Erro',
  bloqueado: 'Bloqueado', coordenador: 'Coordenador',
  fora_pipeline: 'Fora do Pipeline', no_pipeline: 'No Pipeline',
});
const SUPPORT_STATUSES = new Set(Object.values(STATUS_MAP));
const REPORT_STATUSES = new Set([
  'Aberto',
  'ENVIADO',
  'SUSPEITO',
  'CONCLUÍDO',
  'ERRO',
  'BLOQUEADO',
  'ANALISE',
  'REVISÃO',
  'CANCELADO',
]);

// Status de tickets_movimentacao_lead que podem ser reprocessados pelo SalesOps.
// Exclui "processando" (worker está com o lock), "pendente" (já na fila) e
// "concluido" (não deve voltar atrás sem revisão manual do HubSpot).
// "coordenador" NÃO entra aqui — é responsabilidade exclusiva do coordenador
// (via /reprocessar-coordenador), que injeta o bypass de regra temporal.
// "processando" órfão (worker morreu) é tratado por ehProcessandoOrfao() em
// ambos os endpoints de reprocessamento.
const STATUS_REPROCESSAVEIS = new Set([
  'erro', 'bloqueado', 'aviso', 'suporte', 'fora_pipeline',
]);

// Tempo (ms) após o qual um ticket em "processando" é considerado órfão.
// Ajustar aqui caso o worker processe legitimamente em janelas maiores.
const STALE_PROCESSANDO_MS = 5 * 60 * 1000;

// Verifica se um ticket em "processando" está órfão (worker travado/crashado
// sem liberar o lock). Sem isso, um único ticket preso em "processando"
// bloqueia /reprocessar e /reprocessar-coordenador indefinidamente.
function ehProcessandoOrfao(statusAtual, atualizadoEm) {
  if (statusAtual !== 'processando') return false;
  if (!atualizadoEm) return true;
  const ts = new Date(atualizadoEm).getTime();
  if (!Number.isFinite(ts)) return true;
  return (Date.now() - ts) > STALE_PROCESSANDO_MS;
}

// Verifica se o ticket está com lease ativo (worker pegou e ainda não
// liberou). Usa _worker.processando_desde como fonte primária; cai para
// atualizado_em se o metadata for legado/sem _worker.
function isActivelyProcessing(movement) {
  if (!movement || movement.status_mapeamento !== 'processando') return false;
  let since = null;
  try {
    const meta = parseJsonObject(movement.observacao_sales_ops);
    since = meta?._worker?.processando_desde || null;
  } catch { /* metadata inválido */ }
  if (!since) since = movement.atualizado_em;
  if (!since) return true; // sem referência → assume ativo
  const ts = new Date(since).getTime();
  if (!Number.isFinite(ts)) return true;
  return (Date.now() - ts) <= STALE_PROCESSANDO_MS;
}

// ── Regras de bloqueio de edição de DADOS por perfil ─────────
// Supervisor só edita dados quando o caso NÃO está em status finais.
// Assessor_Plus (reportes) só edita dados em reportes ainda "abertos".
const STATUS_MOVIMENTACAO_BLOQUEIA_EDICAO_SUPERVISOR = new Set([
  'concluido', 'bloqueado', 'suporte', 'coordenador',
]);
const STATUS_REPORTE_BLOQUEIA_EDICAO_DADOS = new Set([
  'concluido', 'bloqueado', 'cancelado',
]);

// Mapeamento de unidade_id para nome legível.
// 4 (HO) é tratado como "vê todas as unidades".
const UNIDADES_MAP = Object.freeze({
  1: 'Osasco',
  2: 'Ribeirão Preto',
  3: 'Curitiba',
});
const HO_UNIDADE_ID = 4;

const UNIDADES_TRAVADAS_EQUIPE = new Set([2, 3, 4, 5]);

const EQUIPES_TRAVADAS_DESTINO = new Set([
  normalizeAccessValue('Equipe Tatiane'),
  normalizeAccessValue('Equipe Leticia Mathias')
]);

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}
function text(value, label, { required = false, max = 500 } = {}) {
  if (value === undefined || value === null) {
    if (required) throw fail(400, `${label} é obrigatório.`);
    return '';
  }
  if (typeof value !== 'string') throw fail(400, `${label} deve ser texto.`);
  const result = value.trim();
  if (required && !result) throw fail(400, `${label} é obrigatório.`);
  if (result.length > max) throw fail(400, `${label} excede o limite de ${max} caracteres.`);
  return result;
}
function nullable(value, label, max = 500) {
  const result = text(value, label, { max });
  return !result || result === 'null' ? null : result;
}
function email(value, label, required = false) {
  const result = text(value, label, { required, max: 254 }).toLowerCase();
  if (result && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) throw fail(400, `${label} inválido.`);
  return result;
}
function idempotencyKey(value) {
  if (typeof value !== 'string' || !/^[\w-]{16,128}$/.test(value)) {
    throw fail(400, 'Chave de idempotência inválida ou ausente.');
  }
  return value;
}
function hashRequest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function parseJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* Observação legada não JSON. */ }
  }
  return {};
}
function recordId(value) {
  const result = String(value || '');
  if (!/^\d+$/.test(result) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result)) {
    throw fail(400, 'Identificador inválido.');
  }
  return result;
}
function pageParams(query) {
  const page = query.page === undefined ? 1 : Number(query.page);
  const limit = query.limit === undefined ? 100 : Number(query.limit);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw fail(400, 'Paginação inválida: page >= 1 e limit entre 1 e 200.');
  }
  return { page, limit, offset: (page - 1) * limit };
}

function extractHubSpotDealId(link) {
  if (typeof link !== 'string' || link.length > 2048) return null;
  try {
    const url = new URL(link.trim());
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.hubspot.com') ||
        url.username || url.password || (url.port && url.port !== '443')) return null;
    const pathname = decodeURIComponent(url.pathname);
    const contactsPortal = pathname.match(/^\/contacts\/(\d+)(?:\/|$)/i)?.[1];
    const record = pathname.match(/^\/contacts\/(\d+)\/record\/0-3\/(\d+)\/?$/i);
    const contactsDeal = pathname.match(/^\/contacts\/(\d+)\/deal\/(\d+)\/?$/i);
    const legacy = pathname.match(/^\/(?:deal|deals)\/(\d+)\/(\d+)\/?$/i);
    const goTo = pathname.match(/^\/go-to\/(\d+)\/0-3\/(\d+)\/?$/i);
    const standalone = pathname.match(/^\/record\/0-3\/(\d+)\/?$/i);
    const match = record || contactsDeal || legacy || goTo;
    const dealId = match?.[2] || standalone?.[1];
    const pathPortal = match?.[1] || contactsPortal;
    const queryPortals = [...url.searchParams.getAll('portalId'), ...url.searchParams.getAll('portalid')];
    const portals = [pathPortal, ...queryPortals].filter(value => value !== undefined);
    if (!dealId || !portals.length || portals.some(value => !/^\d+$/.test(value)) ||
        new Set(portals).size !== 1) return null;
    return { dealId, portalId: portals[0], link: url.href };
  } catch { return null; }
}

function validatePhone(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  const national = digits.startsWith('55') && digits.length >= 12
    ? digits.slice(2)
    : digits;
  return national.length === 10 || national.length === 11;
}

async function transaction(callback) {
  const client = await pool.connect();
  let started = false;
  try {
    await client.query('BEGIN');
    started = true;
    const result = await callback(client);
    await client.query('COMMIT');
    started = false;
    return result;
  } catch (error) {
    if (started) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) {
        console.error('Falha no rollback de suporte:', rollbackError.message);
      }
    }
    throw error;
  } finally { client.release(); }
}
const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

// ============================================================
// Middleware principal de autenticação.
// ============================================================

router.use(asyncRoute(async (req, res, next) => {
  const requesterEmail = email(req.session?.userId, 'Identidade da sessão');
  if (!requesterEmail) throw fail(401, 'Autenticação necessária.');

  const actor = await getActiveSupportUser(requesterEmail);
  if (!actor) throw fail(403, 'Perfil sem acesso à página de Suporte.');

  const level = accessControl.getEffectiveAccessLevel(actor);

  const isJuridico = level === accessControl.LEVELS.JURIDICO;
  const isSupervisorOrAbove = level >= accessControl.LEVELS.SUPERVISAO;
  const isAssessorPlus = level === accessControl.LEVELS.ASSESSOR_PLUS;

  if (!isSupervisorOrAbove && !isJuridico && !isAssessorPlus) {
    throw fail(403, 'Perfil sem acesso à página de Suporte.');
  }

  req.supportActor = { ...actor, email: email(actor.email, 'E-mail do usuário', true) };
  req.supportIsJuridico = isJuridico;
  req.supportLevel = level;
  next();
}));

// Bloqueia JURIDICO em rotas que exigem SUPERVISAO+.
function requireNonJuridico(req, res, next) {
  if (req.supportIsJuridico) {
    return next(fail(403, 'Nível de acesso insuficiente para esta operação.'));
  }
  next();
}

function requireJuridicoMovementAccess(req, res, next) {
  const isJuridicoCoordinator =
    req.supportLevel === accessControl.LEVELS.JURIDICO &&
    accessControl.normalize(req.supportActor?.cargo) === 'coordenador juridico';
  const canAccess = isJuridicoCoordinator ||
    req.supportLevel >= accessControl.LEVELS.ADMINISTRATIVO;
  if (!canAccess) {
    return next(fail(403, 'A movimentação jurídica está disponível para os níveis Jurídico, Administrativo e Super Admin.'));
  }
  next();
}

function requireReportAccess(req, res, next) {
  if (req.supportIsJuridico || req.supportLevel >= accessControl.LEVELS.SUPERVISAO) {
    return next();
  }
  next(fail(403, 'Nível de acesso insuficiente para esta operação.'));
}

// Verifica se o usuário tem acesso administrativo
function requireAdmin(req) {
  const level = req.supportLevel || accessControl.getEffectiveAccessLevel(req.supportActor);
  if (level < accessControl.LEVELS.ADMINISTRATIVO) {
    throw fail(403, 'Sem permissão para esta operação.');
  }
}

async function destinationFor(req, enforceEmail = false, { enforceDestinationSameTeam = false } = {}) {
  const name = text(req.body.colaborador_destino_nome, 'Assessor destino', { required: true });
  const team = text(req.body.equipe_destino_nome, 'Equipe destino', { required: true });
  const destinationEmail = email(req.body.colaborador_destino_email, 'E-mail destino', enforceEmail);
  const access = await validateHubSpotMovementAccess({
    requesterEmail: req.supportActor.email,
    destinationName: name,
    destinationEmail: destinationEmail || undefined,
    destinationTeam: team,
    enforceDestinationSameTeam,
  });
  if (access.error) throw fail(access.status || 403, access.error);
  if (!access.destination) throw fail(500, 'A validação do destino não retornou o colaborador.');
  return {
    name: text(access.destination.nome, 'Nome do destino validado', { required: true }),
    email: email(access.destination.email, 'E-mail do destino validado', true),
    team: text(access.destination.nome_equipe || team, 'Equipe do destino validado', { required: true }),
  };
}

// Supervisor em unidade travada (2,3,4,5) OU pertencente a uma equipe
// reservada (Equipe Tatiane) → destino travado na própria equipe.
// Coordenador/Admin não são afetados.
function supervisorDeveTravarEquipe(actor) {
  if (!isSupportSupervisor(actor?.cargo)) return false;

  const unidade = actor?.unidade_id != null ? Number(actor.unidade_id) : null;
  if (unidade != null && UNIDADES_TRAVADAS_EQUIPE.has(unidade)) return true;

  const equipeNorm = normalizeAccessValue(actor?.nome_equipe);
  return !!equipeNorm && EQUIPES_TRAVADAS_DESTINO.has(equipeNorm);
}

// Supervisor de unidade 1 que NÃO pertence a uma equipe reservada → não deve
// ver equipes reservadas (ex.: Equipe Tatiane) na lista de destino.
function deveOcultarEquipesReservadas(actor) {
  if (!isSupportSupervisor(actor?.cargo)) return false;

  const unidade = actor?.unidade_id != null ? Number(actor.unidade_id) : null;
  if (unidade !== 1) return false;

  const equipeNorm = normalizeAccessValue(actor?.nome_equipe);
  return !EQUIPES_TRAVADAS_DESTINO.has(equipeNorm);
}

// ────────────────────────────────────────────────────────────────
// Escopo de histórico.
// ────────────────────────────────────────────────────────────────
function historyScope(req) {
  const all = req.query.todos === '1';
  if (req.query.todos !== undefined && !['0', '1'].includes(req.query.todos)) {
    throw fail(400, 'Parâmetro todos inválido.');
  }
  if (all) requireAdmin(req);

  const requestedEmail = email(req.query.solicitante_email, 'E-mail do solicitante');
  const requestedName = text(req.query.colaborador_origem_nome, 'Nome do solicitante');

  const actorLevel = req.supportLevel || accessControl.getEffectiveAccessLevel(req.supportActor);
  const isAdmin = actorLevel >= accessControl.LEVELS.ADMINISTRATIVO;
  const isCoordOrPlus = actorLevel >= accessControl.LEVELS.COORDENADOR || actorLevel === accessControl.LEVELS.ASSESSOR_PLUS;

  const statusQueryRaw = String(req.query.status_mapeamento || '').toLowerCase();
  const wantsAdministrative = /\b(coordenador|bloqueado)\b/.test(statusQueryRaw);

  // ── ADMIN ────────────────────────────────────────────────────────
  if (isAdmin) {
    if (wantsAdministrative) {
      return { email: requestedEmail || null, name: requestedName || null };
    }
    return {
      email: requestedEmail || (requestedName || all ? null : req.supportActor.email),
      name: requestedName || null,
    };
  }

  // ── COORDENADOR / ASSESSOR_PLUS ──────────────────────────────────
  if (wantsAdministrative && isCoordOrPlus) {
    return { email: requestedEmail || null, name: requestedName || null };
  }

  if (requestedEmail && requestedEmail !== req.supportActor.email) {
    throw fail(403, 'Sem permissão para consultar outro solicitante.');
  }
  if (requestedName && normalizeAccessValue(requestedName) !== normalizeAccessValue(req.supportActor.nome)) {
    throw fail(403, 'Sem permissão para consultar outro solicitante.');
  }
  return { email: req.supportActor.email, name: null };
}

// Upload: autenticação já executada pelo router.use acima.
const uploadDir = path.join(process.cwd(), 'uploads', 'suporte');
fs.mkdirSync(uploadDir, { recursive: true });
// Pastas onde anexos podem ter sido gravados (depende do cwd ao iniciar o servidor).
const ROUTES_DIR = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIRS_LEITURA = [
  uploadDir,
  path.resolve(ROUTES_DIR, '..', 'uploads', 'suporte'),        // backend/uploads/suporte
  path.resolve(ROUTES_DIR, '..', '..', 'uploads', 'suporte'),  // <raiz>/uploads/suporte
  ...(process.env.SUPPORT_UPLOAD_DIR ? [path.resolve(process.env.SUPPORT_UPLOAD_DIR)] : []),
];
const allowedExtensions = new Set(['.jpeg', '.jpg', '.png', '.gif', '.webp', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.txt', '.zip']);
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => cb(null, `${randomUUID()}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 5, fields: 20, fieldSize: 100 * 1024 },
  fileFilter: (req, file, cb) => allowedExtensions.has(path.extname(file.originalname).toLowerCase())
    ? cb(null, true) : cb(fail(400, 'Formato de arquivo não suportado.')),
});
async function cleanupUploads(req) {
  await Promise.all((req.files || []).map(file => fs.promises.unlink(file.path).catch(error => {
    if (error.code !== 'ENOENT') console.error('Falha ao remover upload rejeitado:', error.message);
  })));
}
function notify(payload) {
  if (!payload?.destinatario) return;
  try {
    Promise.resolve(broadcastNotification(payload)).catch(error => console.error('Falha na notificação:', error.message));
  } catch (error) { console.error('Falha na notificação:', error.message); }
}

// ============================================================
// GET /escopo/debug
// Diagnóstico temporário. Mostra exatamente o que o servidor vê.
// ============================================================
router.get('/escopo/debug', requireNonJuridico, asyncRoute(async (req, res) => {
  const actor = req.supportActor;
  const isAdmin = req.supportLevel >= accessControl.LEVELS.ADMINISTRATIVO;
  const unidadeId = actor.unidade_id != null ? Number(actor.unidade_id) : null;
  const ehHO = unidadeId === HO_UNIDADE_ID;
  const aplicarFiltroUnidade = !isAdmin && !ehHO && unidadeId != null;

  const mesParam = text(req.query.mes, 'Mês');
  let dataMetrica;
  if (mesParam) {
    dataMetrica = /^\d{4}-\d{2}$/.test(mesParam) ? `${mesParam}-01` : mesParam;
  } else {
    const now = new Date();
    dataMetrica = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  }

  const params = [dataMetrica];
  let filtroUnidadeSql = '';
  if (aplicarFiltroUnidade) {
    params.push(unidadeId);
    filtroUnidadeSql = ` AND TRIM(COALESCE(c.unidade_id::text, '')) = $${params.length}::text`;
  }

  const sql = `SELECT
       COALESCE(c.email, m.email) AS email,
       COALESCE(c.nome, m.email) AS nome,
       c.nome_equipe,
       c.cargo,
       c.status,
       c.unidade_id
     FROM app_comissionamento.view_app_metricas_assessores m
     LEFT JOIN core.view_app_colaboradores c
       ON LOWER(TRIM(c.email)) = LOWER(TRIM(m.email))
     WHERE m.data_metrica::date = $1::date
       AND (c.nome_equipe IS NULL OR TRIM(c.nome_equipe) != '')
       AND (c.status IS NULL OR LOWER(TRIM(c.status)) != 'desativado')
       AND (c.cargo IS NULL OR LOWER(TRIM(c.cargo)) != 'desativado')
       AND (m.classificacao_operacional IS NOT NULL AND TRIM(m.classificacao_operacional) != '')
       ${filtroUnidadeSql}
     ORDER BY c.nome_equipe, c.nome`;

  let queryError = null;
  let queryResult = [];
  try {
    const r = await pool.query(sql, params);
    queryResult = r.rows;
  } catch (err) {
    queryError = err.message;
  }

  let distribuicao = [];
  try {
    const r = await pool.query(
      `SELECT
         COALESCE(c.unidade_id::text, 'null') AS unidade,
         COUNT(*) AS total
       FROM app_comissionamento.view_app_metricas_assessores m
       LEFT JOIN core.view_app_colaboradores c
         ON LOWER(TRIM(c.email)) = LOWER(TRIM(m.email))
       WHERE m.data_metrica::date = $1::date
         AND (c.status IS NULL OR LOWER(TRIM(c.status)) != 'desativado')
         AND (c.cargo IS NULL OR LOWER(TRIM(c.cargo)) != 'desativado')
         AND m.classificacao_operacional IS NOT NULL AND TRIM(m.classificacao_operacional) != ''
       GROUP BY c.unidade_id
       ORDER BY c.unidade_id NULLS LAST`,
      [dataMetrica]
    );
    distribuicao = r.rows;
  } catch (err) {
    distribuicao = [{ erro: err.message }];
  }

  const equipesUnicas = [...new Set(queryResult.map(r => r.nome_equipe).filter(Boolean))];

  res.json({
    success: true,
    debug: {
      supportActorCompleto: actor,
      calculo: {
        level: req.supportLevel,
        isAdmin,
        ehHO,
        HO_UNIDADE_ID,
        unidadeId,
        aplicarFiltroUnidade,
        supervisorTravado: supervisorDeveTravarEquipe(actor),
        equipesReservadasOcultas: deveOcultarEquipesReservadas(actor),
        unidadesTravadas: [...UNIDADES_TRAVADAS_EQUIPE],
        equipesTravadas: [...EQUIPES_TRAVADAS_DESTINO],
      },
      dataMetrica,
      sqlExecutada: sql,
      paramsEnviados: params,
      queryError,
      resultado: {
        totalLinhas: queryResult.length,
        equipesUnicas,
        primeiraLinha: queryResult[0] || null,
      },
      distribuicaoPorUnidade: distribuicao,
    },
  });
}));

// ============================================================
// GET /escopo
// Retorna equipes e assessores disponíveis para o usuário logado.
// ============================================================
router.get('/escopo', requireNonJuridico, asyncRoute(async (req, res) => {
  const actor = req.supportActor;
  const isAdmin = req.supportLevel >= accessControl.LEVELS.ADMINISTRATIVO;
  const unidadeId = actor.unidade_id != null ? Number(actor.unidade_id) : null;

  const ehHO = unidadeId === HO_UNIDADE_ID;
  const aplicarFiltroUnidade = !isAdmin && !ehHO && unidadeId != null;

  if (!isAdmin && unidadeId == null) {
    console.warn(
      `[suporte/escopo] Usuário ${actor.email} (${actor.cargo}) sem unidade_id definida; ` +
      `exibindo equipes e assessores de todas as unidades.`
    );
  }
  if (ehHO) {
    console.info(
      `[suporte/escopo] Usuário ${actor.email} pertence a HO; exibindo todas as unidades.`
    );
  }

  const mesParam = text(req.query.mes, 'Mês');
  let dataMetrica;
  if (mesParam) {
    dataMetrica = /^\d{4}-\d{2}$/.test(mesParam) ? `${mesParam}-01` : mesParam;
  } else {
    const now = new Date();
    dataMetrica = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  }

  const params = [dataMetrica];
  let filtroUnidadeSql = '';
  if (aplicarFiltroUnidade) {
    params.push(unidadeId);
    filtroUnidadeSql = ` AND TRIM(COALESCE(c.unidade_id::text, '')) = $${params.length}::text`;
  }

  const result = await pool.query(
    `SELECT
       COALESCE(c.email, m.email) AS email,
       COALESCE(c.nome, m.email) AS nome,
       c.nome_equipe,
       c.cargo,
       c.status,
       c.unidade_id
     FROM app_comissionamento.view_app_metricas_assessores m
     LEFT JOIN core.view_app_colaboradores c
       ON LOWER(TRIM(c.email)) = LOWER(TRIM(m.email))
     WHERE m.data_metrica::date = $1::date
       AND (c.nome_equipe IS NULL OR TRIM(c.nome_equipe) != '')
       AND (c.status IS NULL OR LOWER(TRIM(c.status)) != 'desativado')
       AND (c.cargo IS NULL OR LOWER(TRIM(c.cargo)) != 'desativado')
       AND (m.classificacao_operacional IS NOT NULL AND TRIM(m.classificacao_operacional) != '')
       ${filtroUnidadeSql}
     ORDER BY c.nome_equipe, c.nome`,
    params
  );

  const equipesSet = new Set();
  const assessores = [];
  const ocultarEquipesReservadas = deveOcultarEquipesReservadas(actor);

  for (const row of result.rows) {
    const equipeNome = (row.nome_equipe || '').trim();
    if (!equipeNome) continue;

    if (ocultarEquipesReservadas
        && EQUIPES_TRAVADAS_DESTINO.has(normalizeAccessValue(equipeNome))) {
      continue;
    }

    equipesSet.add(equipeNome);
    assessores.push({
      id: row.email,
      nome: row.nome || row.email,
      email: row.email,
      cargo: row.cargo || '',
      status: row.status || 'ativo',
      equipeNome,
      unidadeId: row.unidade_id != null ? Number(row.unidade_id) : null,
    });
  }

  console.log(
    `[suporte/escopo] user=${actor.email} cargo=${actor.cargo} level=${req.supportLevel} ` +
    `unidade_id=${unidadeId} ehHO=${ehHO} isAdmin=${isAdmin} aplicarFiltro=${aplicarFiltroUnidade} ` +
    `travaEquipe=${supervisorDeveTravarEquipe(actor)} ocultaReservadas=${ocultarEquipesReservadas} ` +
    `mes=${dataMetrica} equipes=${equipesSet.size} assessores=${assessores.length}`
  );

  res.json({
    success: true,
    data: {
      usuario: {
        cargo: actor.cargo || '',
        equipe: actor.nome_equipe || '',
        unidadeId,
        unidadeNome: unidadeId != null ? (UNIDADES_MAP[unidadeId] || null) : null,
        isAdmin,
        aplicarFiltroUnidade,
        supervisorTravado: supervisorDeveTravarEquipe(actor),
        equipesReservadasOcultas: ocultarEquipesReservadas,
      },
      equipes: [...equipesSet].sort((a, b) => a.localeCompare(b, 'pt-BR')),
      assessores,
      produtos: {
        default: DEFAULT_PRODUCT,
        porEquipe: PRODUCTS_BY_TEAM,
      },
    },
  });
}));

// ---------------------- Busca de cliente na HubSpot ----------------------
router.get('/buscar-cliente', asyncRoute(async (req, res) => {
  const telefone = text(req.query.telefone, 'Telefone');
  const cpf = text(req.query.cpf, 'CPF');
  const emailBusca = text(req.query.email, 'E-mail');

  if (!telefone && !cpf && !emailBusca) {
    throw fail(400, 'Informe telefone, CPF ou e-mail para buscar.');
  }

  const resultado = await buscarClienteResumo({ email: emailBusca, phone: telefone, cpf });
  const actor = req.supportActor;

  if (resultado.found && resultado.responsavel?.email) {
    try {
      const equipeResult = await pool.query(
        `SELECT nome_equipe FROM core.view_app_colaboradores WHERE LOWER(TRIM(email)) = LOWER(TRIM($1)) LIMIT 1`,
        [resultado.responsavel.email]
      );
      resultado.responsavel.equipe = equipeResult.rows[0]?.nome_equipe || null;
    } catch (err) {
      console.error('Erro ao resolver equipe do responsável:', err.message);
      resultado.responsavel.equipe = null;
    }
  }

  const portalId = String(HUBSPOT_PORTAL_ID_CONFIGURED || '').trim();
  if (resultado.found && !resultado.duplicado && /^\d+$/.test(portalId)) {
    if (resultado.negocio?.id) {
      resultado.link = `https://app.hubspot.com/contacts/${portalId}/record/0-3/${resultado.negocio.id}`;
    } else if (resultado.contato?.id) {
      resultado.link = `https://app.hubspot.com/contacts/${portalId}/record/0-1/${resultado.contato.id}`;
    }
  }

  const equipeCliente = resultado.responsavel?.equipe || null;
  const equipeSolicitante = normalizeAccessValue(actor.nome_equipe);
  const clienteEmOutraEquipe = Boolean(
    equipeCliente && normalizeAccessValue(equipeCliente) !== equipeSolicitante
  );

  if (resultado.found && !resultado.duplicado && clienteEmOutraEquipe) {
    if (req.supportIsJuridico) {
      return res.json({
        success: true,
        data: {
          ...resultado,
          restrito: true,
          equipeCliente,
          motivo: `Cliente cadastrado na equipe ${equipeCliente}.`,
        },
      });
    }
    if (isSupportSupervisor(actor.cargo)) {
      return res.json({
        success: true,
        data: {
          ...resultado,
          link: null,
          restrito: true,
          equipeCliente,
          motivo:
            `Cliente se encontra na equipe ${equipeCliente}. ` +
            `O acesso ao card na HubSpot está bloqueado — fale com seu coordenador ` +
            `para obter mais informações.`,
        },
      });
    }
  }

  res.json({ success: true, data: resultado });
}));

// ---------------------- Encaminhar caso ao Suporte ----------------------
router.post('/buscar-cliente/enviar-suporte', asyncRoute(async (req, res) => {
  const telefone = text(req.body?.telefone, 'Telefone');
  const cpf = text(req.body?.cpf, 'CPF');
  const emailInformado = text(req.body?.email, 'E-mail');
  const motivo = text(req.body?.motivo, 'Motivo', { required: true, max: 2000 });

  if (!telefone && !cpf && !emailInformado) {
    throw fail(400, 'Informe ao menos telefone, CPF ou e-mail do caso.');
  }

  const actor = req.supportActor;

  const result = await transaction(async client => {
    const base = await client.query(`
      INSERT INTO app_comissionamento.tickets_suporte
      (solicitante_usuario_id, categoria, tipo_ticket, prioridade, status, titulo, descricao,
       origem_ticket, encaminhado_em, atualizado_em, metadados)
      VALUES ($1, 'Movimentacao', 'Movimentacao', 'ALTA', 'Aguardando Suporte', 'Caso enviado via Busca Cliente', $2,
              'suporte comissionamento', NOW(), NOW(), $3) RETURNING id_ticket`,
    [PLACEHOLDER_UUID, motivo, JSON.stringify({
      assunto: 'Busca Cliente',
      origem_colaborador: actor.nome || '',
      origem_equipe: actor.nome_equipe || '',
      solicitante_email: actor.email,
      solicitante_nome: actor.nome || actor.email,
    })]);

    // Caso entra em 'suporte' (não em 'pendente') porque não tem destino.
    // Atribuir responsável via PATCH com reprocessar_apos_edicao=true
    // move para 'pendente' e o worker pega em ≤5s.
    const movement = await client.query(`
      INSERT INTO app_comissionamento.tickets_movimentacao_lead
      (ticket_id, crm_origem, nome_cliente_informado, telefone_cliente_informado, cpf_cliente_informado, email_cliente_informado,
       tipo_solicitacao, colaborador_origem_nome, equipe_origem_nome, motivo_solicitacao,
       status_mapeamento, observacao_sales_ops, atualizado_em)
      VALUES ($1,'CRM','Caso duplicado na hubspot',$2,$3,$4,'Busca Cliente',$5,$6,$7,'suporte',$8,NOW())
      RETURNING id_ticket_movimentacao`,
    [base.rows[0].id_ticket, telefone || null, cpf || null, emailInformado || null,
      actor.nome || actor.email, actor.nome_equipe || null, motivo,
      JSON.stringify({
        observacao: motivo,
        motivo_original: 'Busca Cliente',
        _worker: { processando_desde: null, tentativas: 0, erro_lease: null, ultima_falha_em: null },
      })]);

    return { id: movement.rows[0].id_ticket_movimentacao };
  });

  res.status(201).json({
    success: true,
    id: result.id,
    message: 'Caso enviado para a esteira Suporte. Atribua um responsável para movimentá-lo.',
  });
}));

// ---------------------- Movimentação jurídica dedicada ----------------------
router.get('/movimentacao-juridico/historico', requireJuridicoMovementAccess, asyncRoute(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { page, limit, offset } = pageParams(req.query);

  // escopo=todos (Visão SalesOps): retorna as movimentações de todos os usuários.
  // Restrito a ADMINISTRATIVO+; para os demais o parâmetro é ignorado.
  const verTodos = req.query.escopo === 'todos' &&
    req.supportLevel >= accessControl.LEVELS.ADMINISTRATIVO;

  const isoDate = /^\d{4}-\d{2}-\d{2}$/;
  const dataInicio = typeof req.query.dataInicio === 'string' && req.query.dataInicio ? req.query.dataInicio : null;
  const dataFim = typeof req.query.dataFim === 'string' && req.query.dataFim ? req.query.dataFim : null;
  if ((dataInicio && !isoDate.test(dataInicio)) || (dataFim && !isoDate.test(dataFim))) {
    throw fail(400, 'Período inválido: use datas no formato AAAA-MM-DD.');
  }

  const where = [
    `categoria = 'movimentacao Juridico'`,
    `tipo_ticket = 'MovimentacaoJuridico'`,
  ];
  const params = [];
  if (!verTodos) {
    params.push(req.supportActor.email);
    where.push(`LOWER(TRIM(COALESCE(metadados->>'solicitante_email', ''))) = $${params.length}`);
  }
  if (dataInicio) {
    params.push(dataInicio);
    where.push(`encaminhado_em >= $${params.length}::date`);
  }
  if (dataFim) {
    params.push(dataFim);
    where.push(`encaminhado_em < ($${params.length}::date + INTERVAL '1 day')`);
  }
  params.push(limit + 1, offset);

  const result = await pool.query(`
    SELECT id_ticket, status, descricao, encaminhado_em,
           metadados->>'deal_id' AS deal_id,
           metadados->>'link_hub' AS link_hub,
           metadados->>'status_movimentacao' AS status_movimentacao,
           metadados->>'etapabloqueada' AS etapabloqueada,
           metadados->>'mensagem' AS mensagem,
           metadados->>'solicitante_nome' AS solicitante_nome,
           metadados->>'solicitante_email' AS solicitante_email
      FROM app_comissionamento.tickets_suporte
     WHERE ${where.join('\n       AND ')}
     ORDER BY encaminhado_em DESC NULLS LAST, id_ticket DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
  params);

  const portalId = String(HUBSPOT_PORTAL_ID_CONFIGURED || '').trim();
  const data = result.rows.slice(0, limit).map(row => {
    const parsedLink = extractHubSpotDealId(row.link_hub);
    return {
      ticketId: row.id_ticket,
      dealId: row.deal_id,
      link: row.link_hub,
      safeLink: parsedLink?.portalId === portalId ? parsedLink.link : null,
      status: row.status_movimentacao || row.status,
      ticketStatus: row.status,
      etapabloqueada: row.etapabloqueada,
      message: row.mensagem || row.descricao,
      createdAt: row.encaminhado_em,
      solicitanteNome: row.solicitante_nome || null,
      solicitanteEmail: row.solicitante_email || null,
    };
  });

  res.json({
    success: true,
    data,
    pagination: { page, limit, hasMore: result.rows.length > limit },
  });
}));

router.post('/movimentacao-juridico', requireJuridicoMovementAccess, asyncRoute(async (req, res) => {
  const rawLinks = Array.isArray(req.body?.links) ? req.body.links : [req.body?.link];
  if (rawLinks.length < 1 || rawLinks.length > 50) {
    throw fail(400, 'Envie de 1 a 50 links HubSpot por solicitação.');
  }

  const portalId = String(HUBSPOT_PORTAL_ID_CONFIGURED || '').trim();
  if (!/^\d+$/.test(portalId)) {
    throw fail(503, 'A conta da integração HubSpot não está configurada corretamente.');
  }

  const uniqueCases = [];
  const seenCases = new Set();
  for (const rawLink of rawLinks) {
    const link = text(rawLink, 'Link HubSpot', { required: true, max: 2048 });
    const parsed = extractHubSpotDealId(link);
    const belongsToAccount = parsed?.portalId === portalId;
    const key = belongsToAccount ? `deal:${parsed.dealId}` : `link:${link}`;
    if (seenCases.has(key)) continue;
    seenCases.add(key);
    uniqueCases.push({
      link,
      dealId: belongsToAccount ? parsed.dealId : null,
      validationError: belongsToAccount
        ? null
        : 'Informe um link válido de card da conta HubSpot configurada.',
    });
  }

  const actor = req.supportActor;
  const tickets = await transaction(async client => {
    const created = [];
    for (const item of uniqueCases) {
      const metadata = {
        assunto: 'Movimentacao Juridico',
        solicitante_email: actor.email,
        solicitante_nome: actor.nome || actor.email,
        origem_colaborador: actor.nome || '',
        origem_equipe: actor.nome_equipe || '',
        link_hub: item.link,
        deal_id: item.dealId,
        status_movimentacao: 'processando',
      };
      const result = await client.query(`
        INSERT INTO app_comissionamento.tickets_suporte
        (solicitante_usuario_id, categoria, tipo_ticket, prioridade, status, titulo, descricao,
         origem_ticket, encaminhado_em, atualizado_em, metadados)
        VALUES ($1, 'movimentacao Juridico', 'MovimentacaoJuridico', 'NORMAL', 'Aberto', $2, $3,
                'suporte comissionamento', NOW(), NOW(), $4)
        RETURNING id_ticket`,
      [
        PLACEHOLDER_UUID,
        `Movimentação Jurídico${item.dealId ? ` — Deal ${item.dealId}` : ''}`,
        `Solicitação de movimentação jurídica por ${actor.nome || actor.email}`,
        JSON.stringify(metadata),
      ]);
      created.push({ ...item, ticketId: result.rows[0].id_ticket, metadata });
    }
    return created;
  });

  const results = [];
  for (const item of tickets) {
    const saveOutcome = async (status, message, metadata) => {
      await pool.query(`
        UPDATE app_comissionamento.tickets_suporte
           SET status = $2,
               descricao = $3,
               metadados = COALESCE(metadados, '{}'::jsonb) || $4::jsonb,
               atualizado_em = NOW(),
               concluido_em = NOW()
         WHERE id_ticket = $1`,
      [item.ticketId, status, message, JSON.stringify(metadata)]);
    };

    if (item.validationError) {
      await saveOutcome('Bloqueado', item.validationError, {
        status_movimentacao: 'bloqueado',
        mensagem: item.validationError,
      });
      results.push({
        ticketId: item.ticketId,
        link: item.link,
        success: false,
        status: 'bloqueado',
        etapabloqueada: null,
        message: item.validationError,
      });
      continue;
    }

    try {
      const movement = await moveJuridicoSupportDeal(item.dealId);
      if (movement.blocked) {
        const message = `Movimentação bloqueada: a etapa "${movement.etapabloqueada}" não está liberada para movimentação.`;
        await saveOutcome('Bloqueado', message, {
          status_movimentacao: movement.status,
          etapabloqueada: movement.etapabloqueada,
          pipeline: movement.pipeline,
          mensagem: message,
        });
        results.push({
          ticketId: item.ticketId,
          dealId: item.dealId,
          link: item.link,
          success: false,
          status: movement.status,
          etapabloqueada: movement.etapabloqueada,
          message,
        });
        continue;
      }

      const message = `Card movido de "${movement.previousStage}" para "${movement.stage}" no pipeline "${movement.pipeline}".`;
      await saveOutcome('Concluído', message, {
        status_movimentacao: 'movimentado',
        etapa_anterior: movement.previousStage,
        pipeline_anterior: movement.previousPipeline,
        etapa: movement.stage,
        pipeline: movement.pipeline,
        mensagem: message,
      });
      results.push({
        ticketId: item.ticketId,
        dealId: item.dealId,
        link: item.link,
        success: true,
        status: 'movimentado',
        etapaAnterior: movement.previousStage,
        etapa: movement.stage,
        message,
      });
    } catch (error) {
      const message = error?.message || 'Falha ao movimentar o card.';
      console.error(`[suporte/movimentacao-juridico] Falha no ticket ${item.ticketId}:`, error);
      await saveOutcome('Erro', message, {
        status_movimentacao: 'erro',
        mensagem: message,
      });
      results.push({
        ticketId: item.ticketId,
        dealId: item.dealId,
        link: item.link,
        success: false,
        status: 'erro',
        message,
      });
    }
  }

  const moved = results.filter(item => item.success).length;
  const blocked = results.filter(item => item.status === 'bloqueado').length;
  const errors = results.filter(item => item.status === 'erro').length;
  res.json({
    success: true,
    total: results.length,
    movimentados: moved,
    bloqueados: blocked,
    erros: errors,
    data: results,
    message: `${moved} movimentado(s), ${blocked} bloqueado(s) e ${errors} com erro.`,
  });
}));

// ---------------------- Movimentação normal (CRM) ----------------------
router.post('/ticket-movimentacao', requireNonJuridico, asyncRoute(async (req, res) => {
  const body = req.body;

  if (body.crm_origem === HUBSPOT_LINK_MOVEMENT || body.tipo_solicitacao === 'Movimentação Link Hub') {
    throw fail(410, 'Use a rota de lote dedicada para movimentações por Link Hub.');
  }

  const REQUIRED_FIELDS = [
    { key: 'nome_cliente_informado',      label: 'Nome' },
    { key: 'sobrenome_cliente_informado', label: 'Sobrenome' },
    { key: 'telefone_cliente_informado',  label: 'Telefone' },
  ];
  const missingFields = REQUIRED_FIELDS
    .filter(({ key }) => {
      const value = body?.[key];
      return value === undefined || value === null || String(value).trim() === '';
    })
    .map(({ label }) => label);

  if (missingFields.length > 0) {
    return res.status(400).json({
      success: false,
      error: `Campos obrigatórios ausentes para movimentação normal: ${missingFields.join(', ')}.`,
      campos_faltantes: missingFields,
      tipo: 'VALIDACAO_MOVIMENTACAO_NORMAL',
    });
  }

  if (!validatePhone(body.telefone_cliente_informado)) {
    return res.status(400).json({
      success: false,
      error: 'Telefone inválido. Informe DDD + número (ex.: 11 00000-1234).',
      campos_faltantes: ['Telefone'],
      tipo: 'VALIDACAO_MOVIMENTACAO_NORMAL',
    });
  }

  const key = idempotencyKey(body.idempotency_key);
  const firstName = text(body.nome_cliente_informado, 'Nome', { required: true });
  const lastName = text(body.sobrenome_cliente_informado, 'Sobrenome', { required: true });
  const phone = text(body.telefone_cliente_informado, 'Telefone', { required: true, max: 50 });
  const customerEmail = email(body.email_cliente_informado, 'E-mail do cliente');

  const rawCpf = text(body.cpf_cliente_informado, 'CPF', { max: 30 });
  const cpf = rawCpf.replace(/\D/g, '');
  if (rawCpf && cpf.length !== 11) throw fail(400, 'CPF deve conter 11 dígitos.');

  const origin = nullable(body.origem_cliente_informada, 'Origem');
  const crmLeadId = nullable(body.crm_lead_id, 'Identificador CRM');
  const rawLeadId = nullable(body.lead_id, 'Identificador do lead');
  const leadId = rawLeadId ? recordId(rawLeadId) : null;
  const reason = text(body.motivo_solicitacao, 'Motivo', { max: 10000 });
  const observation = text(body.observacao_sales_ops, 'Observação', { max: 10000 });

  const destination = await destinationFor(req, false, {
    enforceDestinationSameTeam: supervisorDeveTravarEquipe(req.supportActor),
  });
  const actor = req.supportActor;

  const produto = resolveTeamProduct(destination.team, body.produto);

  const requestHash = hashRequest({ firstName, lastName, phone, customerEmail, cpf, origin,
    crmLeadId, leadId, reason, observation, destination, produto });

  const result = await transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`crm:${actor.email}:${key}`]);
    const existing = await client.query(`
      SELECT tml.id_ticket_movimentacao, ts.metadados->>'request_hash' AS request_hash
      FROM app_comissionamento.tickets_movimentacao_lead tml
      JOIN app_comissionamento.tickets_suporte ts ON ts.id_ticket = tml.ticket_id
      WHERE LOWER(TRIM(ts.metadados->>'solicitante_email')) = $1
        AND ts.metadados->>'idempotency_key' = $2 LIMIT 1`, [actor.email, key]);
    if (existing.rowCount) {
      if (!existing.rows[0].request_hash) throw fail(409, 'Solicitação legada sem assinatura de conteúdo. Verifique o ticket existente antes de reenviar.');
      if (existing.rows[0].request_hash !== requestHash) throw fail(409, 'Chave de idempotência já usada com outro conteúdo.');
      return { id: existing.rows[0].id_ticket_movimentacao, repeated: true };
    }
    const metadata = {
      assunto: 'Movimentacao',
      origem_colaborador: actor.nome || '',
      origem_equipe: actor.nome_equipe || '',
      destino_colaborador: destination.name,
      destino_equipe: destination.team,
      solicitante_email: actor.email,
      solicitante_nome: actor.nome || actor.email,
      colaborador_destino_email: destination.email,
      idempotency_key: key,
      request_hash: requestHash,
      produto,
      unidade_id: actor.unidade_id ?? null,
    };
    const base = await client.query(`
      INSERT INTO app_comissionamento.tickets_suporte
      (solicitante_usuario_id, categoria, tipo_ticket, prioridade, status, titulo, descricao,
       origem_ticket, encaminhado_em, atualizado_em, metadados)
      VALUES ($1, 'Movimentacao', 'Movimentacao', 'NORMAL', 'Aberto', 'movimentacao card', $2,
              'suporte comissionamento', NOW(), NOW(), $3) RETURNING id_ticket`,
    [PLACEHOLDER_UUID, `Movimentação de lead solicitada por ${actor.nome || actor.email}`, JSON.stringify(metadata)]);

    // _worker desde a criação — permite detecção de órfão e recuperação.
    const movement = await client.query(`
      INSERT INTO app_comissionamento.tickets_movimentacao_lead
      (ticket_id, lead_id, crm_origem, crm_lead_id, nome_cliente_informado, sobrenome_cliente_informado,
       email_cliente_informado, telefone_cliente_informado, cpf_cliente_informado, origem_cliente_informada,
       tipo_solicitacao, colaborador_destino_nome, motivo_solicitacao, status_mapeamento, observacao_sales_ops, atualizado_em)
      VALUES ($1,$2,'CRM',$3,$4,$5,$6,$7,$8,$9,'Movimentação',$10,$11,'pendente',$12,NOW())
      RETURNING id_ticket_movimentacao`,
    [base.rows[0].id_ticket, leadId, crmLeadId, firstName, lastName, customerEmail, phone, cpf || null,
      origin, destination.name, reason,
      JSON.stringify({
        observacao: observation,
        idempotency_key: key,
        produto,
        _worker: {
          processando_desde: null,
          tentativas: 0,
          erro_lease: null,
          ultima_falha_em: null,
        },
      })]);

    return { id: movement.rows[0].id_ticket_movimentacao, repeated: false };
  });

  const camposValidados = ['Nome', 'Sobrenome', 'Telefone'];
  const camposOpcionais = [];
  if (!customerEmail) camposOpcionais.push('E-mail do cliente');
  if (!cpf) camposOpcionais.push('CPF');
  if (!origin) camposOpcionais.push('Origem');

  res.status(result.repeated ? 200 : 202).json({
    success: true,
    id: result.id,
    repetido: result.repeated,
    tipo_solicitacao: 'Movimentação',
    crm_origem: 'CRM',
    produto,
    ...(result.repeated ? {} : { status_mapeamento: 'pendente' }),
    campos_validados: camposValidados,
    campos_opcionais: camposOpcionais,
    ...(result.repeated
      ? {}
      : {
          aviso: camposOpcionais.length
            ? `A solicitação foi registrada. Caso o contato não seja encontrado no HubSpot, ${camposOpcionais.includes('E-mail do cliente') ? 'sem e-mail informado ' : ''}o worker poderá devolver status "aviso" com instrução de correção.`
            : undefined,
        }),
    message: result.repeated
      ? 'Solicitação já registrada anteriormente.'
      : 'Solicitação registrada para processamento. O worker irá validar e movimentar o card.',
  });
}));

// ---------------------- Movimentação por Link Hub ----------------------
router.post('/movimentacoes-linkhub/lotes', requireNonJuridico, asyncRoute(async (req, res) => {
  const { links } = req.body;
  if (!Array.isArray(links) || links.length < 1 || links.length > 50) {
    throw fail(400, 'Envie de 1 a 50 links HubSpot por lote.');
  }
  const key = idempotencyKey(req.body.idempotency_key);
  const portalId = String(HUBSPOT_PORTAL_ID_CONFIGURED || '').trim();
  if (!/^\d+$/.test(portalId)) throw fail(503, 'A conta da integração HubSpot não está configurada corretamente.');

  const byDeal = new Map();
  for (const rawLink of links) {
    const parsed = extractHubSpotDealId(rawLink);
    if (!parsed || parsed.portalId !== portalId) throw fail(400, 'Há link inválido ou pertencente a outra conta HubSpot.');
    if (!byDeal.has(parsed.dealId)) byDeal.set(parsed.dealId, parsed);
  }
  const items = [...byDeal.values()];

  // Mesma regra do Movimentar Lead: unidade 1 escolhe equipes da própria unidade; unidades 2–5 e equipes reservadas seguem travadas.
  const destination = await destinationFor(req, true, {
    enforceDestinationSameTeam: supervisorDeveTravarEquipe(req.supportActor),
  });
  const actor = req.supportActor;

  const produto = resolveTeamProduct(destination.team, req.body.produto);

  const requestHash = hashRequest({
    deals: items.map(item => item.dealId).sort(),
    destination,
    produto,
  });

  const result = await transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`linkhub:${actor.email}:${key}`]);

    const existing = await client.query(`
      SELECT tml.id_ticket_movimentacao, tml.ticket_id, tml.crm_lead_id,
             ts.metadados->>'request_hash' AS request_hash
      FROM app_comissionamento.tickets_movimentacao_lead tml
      JOIN app_comissionamento.tickets_suporte ts ON ts.id_ticket = tml.ticket_id
      WHERE tml.crm_origem = 'HUBSPOT_LINK'
        AND LOWER(TRIM(ts.metadados->>'solicitante_email')) = $1
        AND ts.metadados->>'idempotency_key' = $2`,
      [actor.email, key]);

    if (existing.rowCount) {
      const existingDeals = new Set(existing.rows.map(r => String(r.crm_lead_id)));
      const requestedDeals = new Set(items.map(i => String(i.dealId)));
      if (existingDeals.size !== requestedDeals.size ||
          [...requestedDeals].some(d => !existingDeals.has(d))) {
        throw fail(409, 'Chave de idempotência já usada com outro conjunto de cards.');
      }
      if (existing.rows.some(row => !row.request_hash || row.request_hash !== requestHash)) {
        throw fail(409, 'Chave de idempotência já usada com outro conteúdo ou lote legado sem assinatura.');
      }
      return {
        id_lote: existing.rows[0].ticket_id,
        total_itens: existing.rowCount,
        itens: existing.rows.map(r => ({
          id_ticket_movimentacao: r.id_ticket_movimentacao,
          deal_id: r.crm_lead_id,
          status_mapeamento: 'pendente',
        })),
        repetido: true,
      };
    }

    const itens = [];
    let firstTicketId = null;
    for (const item of items) {
      const metadata = {
        assunto: 'MovimentacaoLinkHub',
        origem_colaborador: actor.nome || '',
        origem_equipe: actor.nome_equipe || '',
        destino_colaborador: destination.name,
        destino_equipe: destination.team,
        solicitante_email: actor.email,
        solicitante_nome: actor.nome || actor.email,
        colaborador_destino_email: destination.email,
        idempotency_key: key,
        request_hash: requestHash,
        produto,
        unidade_id: actor.unidade_id ?? null,
        portal_id: item.portalId,
        link_hub: item.link,
        deal_id: item.dealId,
      };
      const base = await client.query(`
        INSERT INTO app_comissionamento.tickets_suporte
        (solicitante_usuario_id, categoria, tipo_ticket, prioridade, status, titulo, descricao,
         origem_ticket, encaminhado_em, atualizado_em, metadados)
        VALUES ($1, 'Movimentacao', 'MovimentacaoLinkHub', 'NORMAL', 'Aberto', $2, $3,
                'suporte comissionamento', NOW(), NOW(), $4)
        RETURNING id_ticket`,
      [PLACEHOLDER_UUID,
       `Movimentação Link Hub — Deal ${item.dealId}`,
       `Movimentação por link HubSpot solicitada por ${actor.nome || actor.email}`,
       JSON.stringify(metadata)]);
      const ticketId = base.rows[0].id_ticket;
      if (firstTicketId === null) firstTicketId = ticketId;

      const movement = await client.query(`
        INSERT INTO app_comissionamento.tickets_movimentacao_lead
        (ticket_id, lead_id, crm_origem, crm_lead_id, nome_cliente_informado, sobrenome_cliente_informado,
         email_cliente_informado, telefone_cliente_informado, cpf_cliente_informado, origem_cliente_informada,
         tipo_solicitacao, colaborador_destino_nome, motivo_solicitacao, status_mapeamento, observacao_sales_ops, atualizado_em)
        VALUES ($1, NULL, 'HUBSPOT_LINK', $2, $3, '', '', '', '', '',
                'Movimentação Link Hub', $4, $5, 'pendente', $6, NOW())
        RETURNING id_ticket_movimentacao`,
      [ticketId,
       item.dealId,
       `Deal ${item.dealId}`,
       destination.name,
       `Movimentação Link Hub — Deal ${item.dealId}`,
       JSON.stringify({
         link_hub: item.link,
         portal_id: item.portalId,
         idempotency_key: key,
         request_hash: requestHash,
         produto,
         _worker: {
           processando_desde: null,
           tentativas: 0,
           erro_lease: null,
           ultima_falha_em: null,
         },
       })]);

      itens.push({
        id_ticket_movimentacao: movement.rows[0].id_ticket_movimentacao,
        deal_id: item.dealId,
        status_mapeamento: 'pendente',
      });
    }
    return { id_lote: firstTicketId, total_itens: items.length, itens, repetido: false };
  });

  res.status(result.repetido ? 200 : 202).json({
    success: true,
    id_lote: result.id_lote,
    total_itens: result.total_itens,
    duplicados_removidos: links.length - items.length,
    repetido: result.repetido,
    itens: result.itens,
    produto,
    ...(result.repetido ? {} : { status: 'pendente' }),
    message: result.repetido
      ? 'Lote já registrado anteriormente.'
      : `Lote registrado com ${result.total_itens} card(s). O worker irá processar em até 5s.`,
  });
}));

// ---------------------- Histórico unificado ----------------------
router.get('/tickets-movimentacao', requireNonJuridico, asyncRoute(async (req, res) => {
  const scope = historyScope(req);

  const statusParam = text(req.query.status_mapeamento, 'Status', { max: 200 }) || null;
  let statusList = null;
  if (statusParam) {
    statusList = statusParam
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean);
    if (statusList.length === 0) statusList = null;
    for (const s of statusList) {
      if (!Object.hasOwn(STATUS_MAP, s)) throw fail(400, 'Status de movimentação inválido.');
    }
  }

  const isAdmin = req.supportLevel >= accessControl.LEVELS.ADMINISTRATIVO;
  const { page, limit, offset } = pageParams(req.query);
  // [NOVO] Portal usado para montar o link quando o metadata só tem IDs.
  const portalId = String(HUBSPOT_PORTAL_ID_CONFIGURED || '').trim();
  const rows = await pool.query(`
    SELECT
      to_jsonb(tml) || jsonb_build_object(
        'colaborador_origem_nome',  COALESCE(ts.metadados->>'origem_colaborador',''),
        'equipe_origem_nome',       COALESCE(ts.metadados->>'origem_equipe',''),
        'equipe_destino_nome',      COALESCE(ts.metadados->>'destino_equipe', tml.colaborador_destino_nome),
        'colaborador_destino_nome', COALESCE(ts.metadados->>'destino_colaborador', tml.colaborador_destino_nome),
        'colaborador_destino_email',COALESCE(ts.metadados->>'colaborador_destino_email',''),
        'solicitante_email',        COALESCE(ts.metadados->>'solicitante_email',''),
        'solicitante_nome',         COALESCE(ts.metadados->>'solicitante_nome',''),
        'criado_em',                ts.encaminhado_em,
        'tipo_registro',            tml.crm_origem,
        'pode_editar',              $4::boolean,
        'unidade_id', (
          CASE
            WHEN (ts.metadados->>'unidade_id') ~ '^[0-9]+$' THEN (ts.metadados->>'unidade_id')::int
            WHEN (ts.metadados->>'unidadeId')  ~ '^[0-9]+$' THEN (ts.metadados->>'unidadeId')::int
            ELSE NULL
          END
        ),
        -- [NOVO] Regra aplicada (a tela usa para o bloqueio jurídico).
        'ruleApplied', COALESCE(obs.j->'hubspot'->>'ruleApplied', obs.j->>'regra'),
        'isJuridicoBlocked', COALESCE(obs.j->'hubspot'->>'ruleApplied', obs.j->>'regra', '') = 'contact_has_juridico_deal',
        -- [CORRIGIDO] Link do caso localizado/criado: link gravado pelo
        -- worker → card (dealId) → contato → card do Link Hub.
        'link', COALESCE(
          NULLIF(obs.j->>'link', ''),
          NULLIF(obs.j->'hubspot'->>'link', ''),
          NULLIF(obs.j->'hubspot'->'resultado_parcial'->>'link', ''),
          CASE WHEN COALESCE(NULLIF(ts.metadados->>'portal_id',''), $7::text) ~ '^\\d+$' THEN
            CASE
              WHEN COALESCE(obs.j->>'dealId', obs.j->'hubspot'->>'dealId') ~ '^\\d+$'
              THEN 'https://app.hubspot.com/contacts/'
                   || COALESCE(NULLIF(ts.metadados->>'portal_id',''), $7::text)
                   || '/record/0-3/'
                   || COALESCE(obs.j->>'dealId', obs.j->'hubspot'->>'dealId')
              WHEN tml.crm_origem = 'HUBSPOT_LINK' AND tml.crm_lead_id ~ '^\\d+$'
              THEN 'https://app.hubspot.com/contacts/'
                   || COALESCE(NULLIF(ts.metadados->>'portal_id',''), $7::text)
                   || '/record/0-3/'
                   || tml.crm_lead_id
              WHEN COALESCE(obs.j->'hubspot'->>'contactId', obs.j->'hubspot'->>'contato_id') ~ '^\\d+$'
              THEN 'https://app.hubspot.com/contacts/'
                   || COALESCE(NULLIF(ts.metadados->>'portal_id',''), $7::text)
                   || '/record/0-1/'
                   || COALESCE(obs.j->'hubspot'->>'contactId', obs.j->'hubspot'->>'contato_id')
              ELSE NULL
            END
          ELSE NULL END
        )
      ) AS payload
    FROM app_comissionamento.tickets_movimentacao_lead tml
    LEFT JOIN app_comissionamento.tickets_suporte ts ON ts.id_ticket = tml.ticket_id
    -- [CORRIGIDO] Observações legadas em texto simples não quebram mais a consulta.
    CROSS JOIN LATERAL (
      SELECT CASE WHEN tml.observacao_sales_ops ~ '^\\s*\\{'
                  THEN tml.observacao_sales_ops::jsonb
                  ELSE '{}'::jsonb END AS j
    ) obs
    WHERE ($1::text   IS NULL OR LOWER(TRIM(COALESCE(ts.metadados->>'solicitante_email',''))) = $1)
      AND ($2::text   IS NULL OR LOWER(TRIM(COALESCE(ts.metadados->>'solicitante_nome','')))  = LOWER(TRIM($2)))
      AND ($3::text[] IS NULL OR LOWER(TRIM(tml.status_mapeamento::text)) = ANY($3::text[]))
    ORDER BY tml.atualizado_em DESC NULLS LAST, tml.id_ticket_movimentacao DESC
    LIMIT $5 OFFSET $6`,
  [scope.email, scope.name, statusList, isAdmin, limit + 1, offset, /^\d+$/.test(portalId) ? portalId : null]);

  // [NOVO] Mesma regra da busca de cliente: supervisor não recebe o link de
  // card que pertence a outra equipe (bloqueio por prazo/outro responsável)
  // nem de card com negócio no Jurídico.
  const ocultarLinkRestrito = isSupportSupervisor(req.supportActor?.cargo) && !req.supportIsJuridico;
  const REGRAS_LINK_RESTRITO = new Set(['owned_by_another_recent_activity', 'contact_has_juridico_deal']);
  const data = rows.rows.slice(0, limit).map(row => {
    const item = row.payload;
    if (ocultarLinkRestrito && REGRAS_LINK_RESTRITO.has(item.ruleApplied)) return { ...item, link: null };
    return item;
  });
  res.json({ success: true, data, pagination: { page, limit, hasMore: rows.rows.length > limit } });
}));

// ---------------------- Reportes ----------------------
router.get('/ticket-suporte', requireReportAccess, asyncRoute(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const scope = historyScope(req);
  const { page, limit, offset } = pageParams(req.query);
  const result = await pool.query(`
    SELECT id_ticket AS id_ticket_suporte, titulo,
           COALESCE(metadados->>'assunto', titulo) AS assunto, descricao,
           CASE WHEN LOWER(TRIM(COALESCE(status,''))) = 'aberto' THEN 'ENVIADO' ELSE status END AS status,
           COALESCE(metadados->>'solicitante_nome','') AS solicitante_nome,
           COALESCE(metadados->>'equipe_nome','') AS equipe_nome,
           COALESCE(metadados->>'observacao_sales_ops','') AS observacao_sales_ops,
           COALESCE(metadados->>'solicitante_email','') AS solicitante_email,
           COALESCE(categoria,'') AS categoria, prioridade,
           CASE WHEN jsonb_typeof(metadados->'arquivos') = 'array'
                THEN metadados->'arquivos' ELSE '[]'::jsonb END AS arquivos,
           CASE WHEN jsonb_typeof(metadados->'historico_revisao') = 'array'
                THEN jsonb_array_length(metadados->'historico_revisao') ELSE 0 END AS revisoes_solicitadas,
           encaminhado_em AS criado_em, atualizado_em, concluido_em
    FROM app_comissionamento.tickets_suporte
    WHERE tipo_ticket = 'Reporte'
      AND ($1::text IS NULL OR LOWER(TRIM(metadados->>'solicitante_email')) = $1)
      AND ($2::text IS NULL OR LOWER(TRIM(metadados->>'solicitante_nome')) = LOWER(TRIM($2)))
    ORDER BY encaminhado_em DESC NULLS LAST, id_ticket DESC LIMIT $3 OFFSET $4`,
  [scope.email, scope.name, limit + 1, offset]);
  res.json({ success: true, data: result.rows.slice(0, limit),
    pagination: { page, limit, hasMore: result.rows.length > limit } });
}));

router.post('/tickets-suporte/:id/revisao', asyncRoute(async (req, res) => {
  const actorLevel = req.supportLevel || accessControl.getEffectiveAccessLevel(req.supportActor);
  const canRequestReview =
    actorLevel === accessControl.LEVELS.SUPERVISAO ||
    actorLevel >= accessControl.LEVELS.COORDENADOR;
  if (!canRequestReview) throw fail(403, 'A solicitação de revisão é restrita a Supervisores e Coordenadores.');

  const id = recordId(req.params.id);
  const descricaoRevisao = text(req.body.descricao, 'Descrição da revisão', {
    required: true,
    max: 50000,
  });
  const actor = req.supportActor;

  const result = await transaction(async client => {
    const current = await client.query(`
      SELECT id_ticket, titulo, descricao, status, categoria, metadados
        FROM app_comissionamento.tickets_suporte
       WHERE id_ticket = $1 AND tipo_ticket = 'Reporte'
       FOR UPDATE`,
    [id]);
    if (!current.rowCount) throw fail(404, 'Reporte não encontrado.');

    const ticket = current.rows[0];
    const metadados = parseJsonObject(ticket.metadados);
    const solicitanteEmail = String(metadados.solicitante_email || '').trim().toLowerCase();
    if (solicitanteEmail !== String(actor.email || '').trim().toLowerCase()) {
      throw fail(403, 'Você só pode solicitar revisão dos seus próprios reportes.');
    }
    if (normalizeAccessValue(ticket.status) !== normalizeAccessValue('CONCLUÍDO')) {
      throw fail(409, 'Somente reportes concluídos podem ser enviados para revisão.');
    }

    const historico = Array.isArray(metadados.historico_revisao)
      ? metadados.historico_revisao
      : [];

    const now = new Date();
    const solicitante = actor.nome || actor.email;
    const descricaoHistorica =
      `Solicitação de revisão #${historico.length + 1} — ` +
      `${now.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })} — ${solicitante}\n` +
      descricaoRevisao;
    const descricaoAtual = String(ticket.descricao || '');
    const descricaoAtualizada = descricaoAtual
      ? `${descricaoAtual}\n\n${descricaoHistorica}`
      : descricaoHistorica;
    const novaEntrada = {
      numero: historico.length + 1,
      descricao: descricaoRevisao,
      solicitante,
      solicitante_email: actor.email,
      cargo: actor.cargo || '',
      solicitado_em: now.toISOString(),
    };
    const novosMetadados = {
      ...metadados,
      historico_revisao: [...historico, novaEntrada],
    };

    const notificacao = await teamsNotificador.enviar({
      titulo: `Solicitação de revisão do reporte #${id}: ${ticket.titulo || ''}`,
      assunto: metadados.assunto || ticket.categoria || 'Outro',
      descricao: `Nova solicitação de revisão do reporte #${id}.\n\n${descricaoRevisao}`,
      solicitante,
      equipe: actor.nome_equipe || metadados.equipe_nome || '',
      status: 'REVISÃO',
      idTicket: id,
    });
    if (!notificacao?.success) {
      throw fail(502, notificacao?.error || 'Não foi possível enviar a notificação ao Teams; o reporte não foi alterado.');
    }

    await client.query(`
      UPDATE app_comissionamento.tickets_suporte
         SET status = 'REVISÃO',
             descricao = $1,
             metadados = $2::jsonb,
             concluido_em = NULL,
             atualizado_em = NOW()
       WHERE id_ticket = $3 AND tipo_ticket = 'Reporte'`,
    [descricaoAtualizada, JSON.stringify(novosMetadados), id]);

    return { revisoesSolicitadas: historico.length + 1 };
  });

  res.json({
    success: true,
    message: 'Reporte enviado para revisão e notificado no Teams.',
    revisoes_solicitadas: result.revisoesSolicitadas,
  });
}));

// ============================================================
// GET /tickets-suporte/:id/anexos/:indice — Abrir anexo de um reporte
// Permitido para Coordenador+ (Visão SalesOps) ou o próprio solicitante.
// Aceita registros novos (campo `arquivo`) e legados (só `url`).
// ============================================================
router.get('/tickets-suporte/:id/anexos/:indice', asyncRoute(async (req, res) => {
  try {
    await enviarAnexoReporte(req, res);
  } catch (error) {
    if (!error.status) console.error('[suporte/anexos] Erro inesperado:', error);
    throw error;
  }
}));

async function enviarAnexoReporte(req, res) {
  const id = recordId(req.params.id);
  const indice = Number.parseInt(req.params.indice, 10);
  if (!Number.isInteger(indice) || indice < 0) throw fail(400, 'Anexo inválido.');

  const result = await pool.query(`
    SELECT metadados FROM app_comissionamento.tickets_suporte
    WHERE id_ticket = $1 AND tipo_ticket = 'Reporte'`, [id]);
  if (!result.rows.length) throw fail(404, 'Reporte não encontrado.');
  const meta = parseJsonObject(result.rows[0].metadados) || {};

  const actorLevel = req.supportLevel || accessControl.getEffectiveAccessLevel(req.supportActor);
  const isCoordOrAdmin = actorLevel >= accessControl.LEVELS.COORDENADOR;
  const isOwner = String(meta.solicitante_email || '').trim().toLowerCase()
    === String(req.supportActor?.email || '').trim().toLowerCase();
  if (!isCoordOrAdmin && !isOwner) throw fail(403, 'Sem permissão para abrir este anexo.');

  const anexo = Array.isArray(meta.arquivos) ? meta.arquivos[indice] : null;
  if (!anexo) throw fail(404, 'Anexo não encontrado.');

  let stored = anexo.arquivo || null;
  if (!stored && anexo.url) {
    try { stored = decodeURIComponent(new URL(anexo.url).pathname.split('/').pop() || ''); } catch { stored = null; }
  }
  stored = stored ? path.basename(stored) : null;
  if (!stored) throw fail(404, 'Arquivo do anexo não registrado.');

  // O upload grava em process.cwd()/uploads/suporte, que muda conforme a
  // pasta de onde o servidor foi iniciado (raiz do projeto x /backend).
  // Procura nas pastas possíveis antes de desistir.
  const candidatos = [...new Set(UPLOAD_DIRS_LEITURA.map(dir => path.resolve(dir, stored)))]
    .filter(p => UPLOAD_DIRS_LEITURA.some(dir => p.startsWith(path.resolve(dir) + path.sep)));
  const fullPath = candidatos.find(p => fs.existsSync(p));
  if (!fullPath) {
    console.error('[suporte/anexos] Arquivo não encontrado. Procurado em:', candidatos);
    throw fail(404, 'Arquivo não encontrado no servidor.');
  }

  const nome = String(anexo.nome || stored).replace(/[\u0000-\u001F\u007F"\\;]/g, '_');
  const download = req.query.download === '1';
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition',
    `${download ? 'attachment' : 'inline'}; filename="${nome.replace(/[^\x20-\x7E]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(nome)}`);
  const ext = path.extname(stored).toLowerCase();
  const MIME = {
    '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.zip': 'application/zip',
  };
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  const stat = await fs.promises.stat(fullPath);
  res.setHeader('Content-Length', String(stat.size));
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(fullPath);
    stream.on('error', reject);
    res.on('finish', resolve);
    res.on('close', resolve);
    stream.pipe(res);
  }).catch(error => {
    console.error(`[suporte/anexos] Falha ao enviar ${fullPath}:`, error);
    if (!res.headersSent) throw fail(500, 'Falha ao ler o arquivo do anexo.');
    res.destroy(error);
  });
}

// ============================================================
// POST /ticket-suporte — Reportar problema
// ============================================================
router.post('/ticket-suporte', requireReportAccess, upload.array('arquivos', 5), asyncRoute(async (req, res) => {
  const title = text(req.body.titulo, 'Título', { required: true, max: 500 });
  const subject = text(req.body.assunto, 'Assunto', { required: true, max: 500 });
  const description = text(req.body.descricao, 'Descrição', { required: true, max: 50000 });
  const actor = req.supportActor;

  const uploadedFiles = req.files || [];
  const hasFiles = uploadedFiles.length > 0;
  const configuredUrl = process.env.SUPPORT_PUBLIC_BASE_URL || process.env.APP_PUBLIC_URL;

  // Todos os arquivos ficam registrados (com o nome salvo em disco) para que
  // a Visão SalesOps consiga abri-los via /tickets-suporte/:id/anexos/:indice,
  // mesmo sem URL pública configurada. `attachments` segue só com os que têm link.
  const arquivosRegistrados = uploadedFiles.map(file => ({
    nome: file.originalname,
    arquivo: file.filename,
    tipo: file.mimetype || null,
    tamanho: file.size ?? null,
    url: null,
  }));
  let attachments = [];
  if (hasFiles) {
    if (!configuredUrl) {
      console.warn(
        '[suporte/ticket-suporte] SUPPORT_PUBLIC_BASE_URL/APP_PUBLIC_URL não configurada. ' +
        'O ticket será salvo, mas os anexos NÃO aparecerão como links na notificação do Teams.'
      );
    } else {
      let base;
      try {
        base = new URL(configuredUrl);
      } catch {
        throw fail(503, 'URL pública dos anexos inválida. Verifique SUPPORT_PUBLIC_BASE_URL/APP_PUBLIC_URL.');
      }

      const isProduction = process.env.NODE_ENV === 'production';
      const protocoloOk = base.protocol === 'https:' || (!isProduction && base.protocol === 'http:');
      if (!protocoloOk || base.username || base.password) {
        throw fail(
          503,
          'A URL dos anexos deve usar HTTPS (HTTP apenas em desenvolvimento) e não pode conter credenciais.'
        );
      }

      attachments = uploadedFiles.map(file => ({
        nome: file.originalname,
        url: new URL(`/uploads/suporte/${encodeURIComponent(file.filename)}`, base.origin).href,
      }));
      attachments.forEach((a, i) => { arquivosRegistrados[i].url = a.url; });
    }
  }

  const metadata = {
    arquivos: arquivosRegistrados,
    solicitante_nome: actor.nome || actor.email,
    solicitante_email: actor.email,
    equipe_nome: actor.nome_equipe || '',
    observacao_sales_ops: '',
    assunto: subject,
  };

  const result = await pool.query(`
    INSERT INTO app_comissionamento.tickets_suporte
    (solicitante_usuario_id, categoria, tipo_ticket, prioridade, status, titulo, descricao,
     origem_ticket, encaminhado_em, atualizado_em, metadados)
    VALUES ($1,$2,'Reporte','NORMAL','ENVIADO',$3,$4,'suporte comissionamento',NOW(),NOW(),$5)
    RETURNING id_ticket`,
    [PLACEHOLDER_UUID, subject, title, description, JSON.stringify(metadata)]
  );
  req.supportUploadsPersisted = true;

  const anexosComLink = attachments.length;
  const anexosSemLink = hasFiles ? Math.max(0, uploadedFiles.length - attachments.length) : 0;

  try {
    const escapeLabel = value => value.replace(/[\[\]\\\r\n]/g, ' ');
    const anexosMarkdown = attachments.length
      ? attachments.map(a => `[${escapeLabel(a.nome)}](${a.url})`).join(', ')
      : (hasFiles
          ? `${uploadedFiles.length} arquivo(s) anexado(s) — links indisponíveis (configure SUPPORT_PUBLIC_BASE_URL no servidor).`
          : 'Nenhum anexo');

    Promise.resolve(teamsNotificador.enviar({
      titulo: title,
      assunto: subject,
      descricao: description,
      solicitante: actor.nome || actor.email,
      equipe: actor.nome_equipe || '',
      arquivos: attachments,
      anexosMarkdown,
    })).catch(error => console.error('Falha na notificação Teams:', error.message));
  } catch (error) {
    console.error('Falha na notificação Teams:', error.message);
  }

  res.status(201).json({
    success: true,
    message: 'Ticket de suporte registrado com sucesso.',
    id_ticket: result.rows[0].id_ticket,
    anexos_com_link: anexosComLink,
    anexos_sem_link: anexosSemLink,
  });
}));

// ============================================================
// PATCH /tickets-movimentacao/:id — Edição manual / Alterar responsável
//
// Permissões:
//   • ADMIN                        → dados + status + observação + destino
//   • COORDENADOR+ / ASSESSOR_PLUS → dados + status (bloqueado/concluido)
//                                    + observação + destino
//   • SUPERVISOR                   → dados do cliente + destino APENAS.
//                                    Em status {concluido, bloqueado,
//                                    coordenador} nada é editável.
//                                    Em "suporte" apenas destino.
//
// Alterar destino (`colaborador_destino_nome`, `colaborador_destino_email`,
// `equipe_destino_nome`) espelha em tickets_suporte.metadados
// (`destino_colaborador`, `destino_equipe`, `colaborador_destino_email`)
// e deriva `produto` da equipe quando ausente — é o que torna casos
// vindos da Busca Cliente (status "suporte", sem destino, sem produto)
// movíveis.
//
// `reprocessar_apos_edicao: true` reenfileira no MESMO commit:
//   - status_mapeamento → 'pendente'
//   - _worker resetado (processando_desde=null, tentativas=0, erro_lease=null)
//   - worker pega via FOR UPDATE SKIP LOCKED em ≤5s
//
// Concorrência:
//   - `expected_updated_at` (opcional) → 409 se outro operador alterou antes.
//   - Worker ativo (processando fresco) → 409 para alterações de destino/
//     status/reprocessar_apos_edicao; dados do cliente e observação passam.
// ============================================================
router.patch('/tickets-movimentacao/:id', asyncRoute(async (req, res) => {
  const actorLevel = req.supportLevel || accessControl.getEffectiveAccessLevel(req.supportActor);
  const isAdmin = actorLevel >= accessControl.LEVELS.ADMINISTRATIVO;
  const isCoordOrPlus = actorLevel >= accessControl.LEVELS.COORDENADOR || actorLevel === accessControl.LEVELS.ASSESSOR_PLUS;
  const isSupervisor = actorLevel === accessControl.LEVELS.SUPERVISAO;

  if (!isAdmin && !isCoordOrPlus && !isSupervisor) {
    throw fail(403, 'Sem permissão para esta operação.');
  }

  const id = recordId(req.params.id);

  const hasStatus = req.body.status_mapeamento !== undefined;
  const hasObservation = req.body.observacao_sales_ops !== undefined;
  const reprocessarAposEdicao = req.body.reprocessar_apos_edicao === true;
  const expectedUpdatedAt = text(req.body.expected_updated_at, 'expected_updated_at', { max: 64 }) || null;

  // ── Campos de cliente ─────────────────────────────────────────────
  const clientFieldNames = [
    'nome_cliente_informado',
    'sobrenome_cliente_informado',
    'email_cliente_informado',
    'telefone_cliente_informado',
    'cpf_cliente_informado',
    'origem_cliente_informada',
  ];
  const clientUpdates = [];
  for (const field of clientFieldNames) {
    if (req.body[field] === undefined) continue;
    let value;
    if (field === 'email_cliente_informado') {
      value = email(req.body[field], 'E-mail do cliente') || null;
    } else if (field === 'origem_cliente_informada') {
      value = nullable(req.body[field], 'Origem');
    } else if (field === 'cpf_cliente_informado') {
      value = text(req.body[field], 'CPF', { max: 30 }) || null;
    } else if (field === 'telefone_cliente_informado') {
      value = text(req.body[field], 'Telefone', { max: 50 }) || null;
    } else if (field === 'nome_cliente_informado') {
      value = text(req.body[field], 'Nome', { max: 500 }) || null;
    } else if (field === 'sobrenome_cliente_informado') {
      value = text(req.body[field], 'Sobrenome', { max: 500 }) || null;
    }
    clientUpdates.push({ field, value });
  }

  // ── Campos de destino (Alterar responsável) ─────────────────────
  const hasDestino = (
    req.body.colaborador_destino_nome !== undefined ||
    req.body.colaborador_destino_email !== undefined ||
    req.body.equipe_destino_nome !== undefined
  );

  let newDestination = null;
  let produtoResolvido = null;
  if (hasDestino) {
    const nome = text(req.body.colaborador_destino_nome, 'Assessor destino', { required: true });
    const equipe = text(req.body.equipe_destino_nome, 'Equipe destino', { required: true });
    const emailDestino = email(req.body.colaborador_destino_email, 'E-mail destino', true);

    const access = await validateHubSpotMovementAccess({
      requesterEmail: req.supportActor.email,
      destinationName: nome,
      destinationEmail: emailDestino,
      destinationTeam: equipe,
      enforceDestinationSameTeam: isSupervisor && supervisorDeveTravarEquipe(req.supportActor),
    });
    if (access.error) throw fail(access.status || 403, access.error);
    if (!access.destination) throw fail(500, 'A validação do destino não retornou o colaborador.');

    newDestination = {
      nome: text(access.destination.nome, 'Nome do destino validado', { required: true }),
      email: email(access.destination.email, 'E-mail do destino validado', true),
      equipe: text(access.destination.nome_equipe || equipe, 'Equipe do destino validado', { required: true }),
    };
    produtoResolvido = resolveTeamProduct(
      newDestination.equipe,
      req.body.produto // respeita override explícito, se vier
    );
  }

  if (!hasStatus && !hasObservation && clientUpdates.length === 0 && !hasDestino) {
    throw fail(400, 'Nenhum campo para atualizar.');
  }

  // Supervisor: status e observação continuam proibidos.
  if (isSupervisor && (hasStatus || hasObservation)) {
    throw fail(
      403,
      'Supervisores só podem editar os dados do cliente e o responsável. ' +
      'Alteração de status e observação é restrita a Coordenador/Admin.'
    );
  }

  const status = hasStatus
    ? text(req.body.status_mapeamento, 'Status', { required: true, max: 40 }).toLowerCase()
    : null;
  if (hasStatus && !Object.hasOwn(STATUS_MAP, status)) {
    throw fail(400, 'Status de movimentação inválido.');
  }

  if (!isAdmin && !isSupervisor && hasStatus && !['bloqueado', 'concluido'].includes(status)) {
    throw fail(
      403,
      'Coordenadores só podem alterar status para "bloqueado" ou "concluido". ' +
      'Para reenfileirar o ticket, use o endpoint /reprocessar-coordenador.'
    );
  }

  const observation = hasObservation
    ? text(req.body.observacao_sales_ops, 'Observação', { max: 10000 })
    : null;

  const payload = await transaction(async client => {
    // FOR UPDATE serializa múltiplos operadores no mesmo ticket.
    const current = await client.query(
      `SELECT id_ticket_movimentacao, ticket_id, crm_origem, status_mapeamento,
              observacao_sales_ops, colaborador_destino_nome, atualizado_em
         FROM app_comissionamento.tickets_movimentacao_lead
        WHERE id_ticket_movimentacao = $1
        FOR UPDATE`,
      [id]
    );
    if (!current.rowCount) throw fail(404, 'Ticket de movimentação não encontrado.');
    const movement = current.rows[0];

    // Optimistic locking (opcional): se cliente enviou expected_updated_at,
    // valida antes de prosseguir.
    if (expectedUpdatedAt && movement.atualizado_em) {
      const isoAtual = new Date(movement.atualizado_em).toISOString();
      if (expectedUpdatedAt !== isoAtual) {
        throw fail(
          409,
          'Este ticket foi modificado por outro operador enquanto você editava. ' +
          'Recarregue os dados e tente novamente.'
        );
      }
    }

    const statusAtual = String(movement.status_mapeamento || '').trim().toLowerCase();
    const ativamenteProcessando = isActivelyProcessing({
      status_mapeamento: statusAtual,
      observacao_sales_ops: movement.observacao_sales_ops,
      atualizado_em: movement.atualizado_em,
    });

    // Worker ativo: bloqueia alterações que conflitam com a execução.
    if (ativamenteProcessando && (hasDestino || hasStatus || reprocessarAposEdicao)) {
      throw fail(
        409,
        'Este ticket está em processamento ativo no HubSpot. ' +
        'Alteração de responsável, status ou reenfileiramento não é permitida enquanto o worker atua. ' +
        'Tente novamente em alguns instantes.'
      );
    }

    // Supervisor: bloqueia status {concluido, bloqueado, coordenador}.
    // Em "suporte" permite APENAS alterar destino — é o caso dos tickets
    // vindos da Busca Cliente, que nunca tiveram responsável.
    if (isSupervisor) {
      if (STATUS_MOVIMENTACAO_BLOQUEIA_EDICAO_SUPERVISOR.has(statusAtual)) {
        if (statusAtual === 'suporte') {
          const apenasDestino = hasDestino
            && clientUpdates.length === 0
            && !hasStatus && !hasObservation
            && !reprocessarAposEdicao;
          if (!apenasDestino) {
            throw fail(
              403,
              'Supervisores só podem alterar o responsável em casos com status "suporte". ' +
              'Edição de dados do cliente, status ou observação é restrita a Coordenador/Admin. ' +
              'Para enfileirar o caso após atribuir o responsável, peça a um Coordenador/Admin.'
            );
          }
        } else {
          throw fail(
            403,
            `Este caso não pode ser editado por supervisores no status atual ` +
            `("${movement.status_mapeamento}"). ` +
            `Edição permitida apenas em: pendente, processando, erro, aviso, fora_pipeline, no_pipeline.`
          );
        }
      }
    }

    if (movement.crm_origem === HUBSPOT_LINK_MOVEMENT && hasStatus && status !== 'concluido') {
      throw fail(
        409,
        'O status de uma execução Link Hub só pode ser alterado manualmente para "concluido". ' +
        'Os demais status devem ser confirmados pelo processamento automático.'
      );
    }

    // ── Metadata: preserva chaves existentes, atualiza seções ─────
    const previous = movement.observacao_sales_ops;
    const metadata = parseJsonObject(previous);
    if (typeof previous === 'string' && previous.trim() && !Object.keys(metadata).length) {
      metadata.observacao_anterior = previous;
    }
    if (hasObservation) metadata.observacao = observation;

    if (hasDestino) {
      metadata.ultima_alteracao_destino = {
        usuario: req.supportActor.email,
        anterior: movement.colaborador_destino_nome || null,
        novo: newDestination.nome,
        equipe_anterior: metadata.destino_equipe || null,
        equipe_nova: newDestination.equipe,
        em: new Date().toISOString(),
      };
      if (produtoResolvido) metadata.produto = produtoResolvido;
    }

    if (hasStatus) {
      metadata.ultima_alteracao_manual = {
        usuario: req.supportActor.email,
        status,
        em: new Date().toISOString(),
      };
      if (movement.crm_origem === HUBSPOT_LINK_MOVEMENT && status === 'concluido') {
        metadata.conclusao_manual = {
          usuario: req.supportActor.email,
          em: new Date().toISOString(),
        };
        metadata.processado = true;
        const worker = metadata._worker || {};
        metadata._worker = {
          ...worker,
          processando_desde: null,
          concluido_em: new Date().toISOString(),
        };
      }
    }

    // ── Decisão de status final ──────────────────────────────────
    // `reprocessar_apos_edicao` reenfileira se o status permite recuperação
    // e o caso NÃO está em 'processando' ativo (já bloqueado acima).
    let statusFinal = status;
    let willResetWorker = false;

    if (!hasStatus && reprocessarAposEdicao && hasDestino) {
      const statusRecuperavel = ['suporte', 'erro', 'aviso', 'fora_pipeline', 'pendente'].includes(statusAtual);
      if (statusRecuperavel) {
        if (statusAtual !== 'pendente') {
          statusFinal = 'pendente';
          willResetWorker = true;
        } else {
          // Já está em 'pendente' — só garante _worker limpo.
          willResetWorker = true;
        }
      } else if (statusAtual === 'processando') {
        throw fail(
          409,
          'Ticket em processamento ativo não pode ser reenfileirado. ' +
          'Aguarde a conclusão ou use /reprocessar após o lease expirar.'
        );
      } else {
        throw fail(
          409,
          `Ticket em status "${movement.status_mapeamento}" não pode ser reenfileirado automaticamente. ` +
          `Use /reprocessar (Coordenador+) se necessário.`
        );
      }
    }

    if (willResetWorker) {
      metadata._worker = {
        processando_desde: null,
        tentativas: 0,
        erro_lease: null,
        ultima_falha_em: null,
      };
      metadata.processado = false;
    }

    // ── UPDATE tickets_movimentacao_lead ────────────────────────
    const params = [];
    const sets = [];

    if (statusFinal) {
      params.push(statusFinal);
      sets.push(`status_mapeamento = $${params.length}`);
      sets.push(`analisado_em = ${statusFinal === 'pendente' ? 'NULL' : 'NOW()'}`);
    }

    if (hasObservation || hasStatus || hasDestino || willResetWorker) {
      params.push(JSON.stringify(metadata));
      sets.push(`observacao_sales_ops = $${params.length}`);
    }

    if (hasDestino) {
      params.push(newDestination.nome);
      sets.push(`colaborador_destino_nome = $${params.length}`);
    }

    for (const { field, value } of clientUpdates) {
      params.push(value);
      sets.push(`${field} = $${params.length}`);
    }

    sets.push('atualizado_em = NOW()');
    params.push(id);

    await client.query(
      `UPDATE app_comissionamento.tickets_movimentacao_lead
          SET ${sets.join(', ')}
        WHERE id_ticket_movimentacao = $${params.length}`,
      params
    );

    // ── Espelha destino e produto no metadata do ticket base ────
    if (hasDestino || produtoResolvido) {
      const mirror = {};
      if (hasDestino) {
        mirror.destino_colaborador = newDestination.nome;
        mirror.destino_equipe = newDestination.equipe;
        mirror.colaborador_destino_email = newDestination.email;
      }
      if (produtoResolvido) mirror.produto = produtoResolvido;

      await client.query(
        `UPDATE app_comissionamento.tickets_suporte
            SET metadados = COALESCE(metadados, '{}'::jsonb) || $2::jsonb,
                atualizado_em = NOW()
          WHERE id_ticket = $1`,
        [movement.ticket_id, JSON.stringify(mirror)]
      );
    }

    // ── UPDATE tickets_suporte (status) ─────────────────────────
    const support = await client.query(
      `UPDATE app_comissionamento.tickets_suporte
          SET status = CASE WHEN $2::boolean THEN $3 ELSE status END,
              concluido_em = CASE WHEN $2::boolean
                                   THEN CASE WHEN $4::boolean THEN NOW() ELSE NULL END
                                   ELSE concluido_em END,
              atualizado_em = NOW()
        WHERE id_ticket = $1
        RETURNING titulo, metadados->>'solicitante_email' AS solicitante_email`,
      [
        movement.ticket_id,
        Boolean(statusFinal),
        statusFinal ? STATUS_MAP[statusFinal] : null,
        statusFinal === 'concluido',
      ]
    );
    if (!support.rowCount) throw fail(409, 'Ticket base ausente; atualização cancelada.');

    return {
      tipo: 'info',
      titulo: 'Atualização da movimentação',
      destinatario: support.rows[0].solicitante_email,
      mensagem:
        `Sua solicitação "${support.rows[0].titulo}" foi atualizada.\n` +
        `Status: ${statusFinal ? STATUS_MAP[statusFinal] : 'inalterado'}.\n` +
        `Responsável: ${hasDestino ? newDestination.nome : 'inalterado'}.\n` +
        `Observação: ${hasObservation ? observation : 'inalterada'}`,
      data: new Date().toISOString(),
      enfileirado: statusFinal === 'pendente',
    };
  });

  notify(payload);
  res.json({
    success: true,
    enfileirado: payload.enfileirado,
    message:
      'Ticket atualizado.'
      + (hasDestino ? ' Responsável e metadados sincronizados.' : '')
      + (payload.enfileirado
          ? ' Reenfileirado — o worker irá processar em até 5s.'
          : '')
      + ' Alteração manual de status não comprova execução no HubSpot.',
  });
}));

// ============================================================
// PATCH /tickets-suporte/:id
//
// Permissões:
//   • ADMIN / COORDENADOR → status + observação + dados
//   • ASSESSOR_PLUS       → dados APENAS
//   • SUPERVISOR          → dados APENAS
//
// Bloqueio para Supervisor/Assessor_Plus:
//   Casos com status CONCLUÍDO, BLOQUEADO ou CANCELADO não podem ser editados.
// ============================================================
router.patch('/tickets-suporte/:id', asyncRoute(async (req, res) => {
  const actorLevel = req.supportLevel || accessControl.getEffectiveAccessLevel(req.supportActor);
  const isAdmin = actorLevel >= accessControl.LEVELS.ADMINISTRATIVO;
  const isCoordOrAdmin = actorLevel >= accessControl.LEVELS.COORDENADOR;
  const isAssessorPlus = actorLevel === accessControl.LEVELS.ASSESSOR_PLUS;
  const isSupervisor = actorLevel === accessControl.LEVELS.SUPERVISAO;

  if (!isAdmin && !isCoordOrAdmin && !isAssessorPlus && !isSupervisor) {
    throw fail(403, 'Sem permissão para esta operação.');
  }

  const id = recordId(req.params.id);

  const hasStatus = req.body.status !== undefined;
  const hasObservation = req.body.observacao_sales_ops !== undefined;
  const hasTitulo = req.body.titulo !== undefined;
  const hasAssunto = req.body.assunto !== undefined;
  const hasDescricao = req.body.descricao !== undefined;

  if (!hasStatus && !hasObservation && !hasTitulo && !hasAssunto && !hasDescricao) {
    throw fail(400, 'Nenhum campo para atualizar.');
  }

  const apenasDados = isSupervisor || isAssessorPlus;
  if (apenasDados && (hasStatus || hasObservation)) {
    throw fail(
      403,
      'Este perfil só pode editar os dados do reporte (título, assunto, descrição). ' +
      'Status e observação são restritos a Coordenador/Admin.'
    );
  }

  const rawStatus = hasStatus ? text(req.body.status, 'Status', { required: true, max: 40 }) : null;
  const status = hasStatus
    ? [...REPORT_STATUSES].find(value => normalizeAccessValue(value) === normalizeAccessValue(rawStatus))
    : null;
  if (hasStatus && !status) throw fail(400, 'Status de suporte inválido.');

  const observation = hasObservation
    ? text(req.body.observacao_sales_ops, 'Observação', { max: 10000 })
    : null;

  const titulo = hasTitulo ? text(req.body.titulo, 'Título', { required: true, max: 500 }) : null;
  const assunto = hasAssunto ? text(req.body.assunto, 'Assunto', { required: true, max: 500 }) : null;
  const descricao = hasDescricao
    ? text(req.body.descricao, 'Descrição', { required: true, max: 50000 })
    : null;

  const result = await transaction(async client => {
    const current = await client.query(
      `SELECT id_ticket, status, metadados
         FROM app_comissionamento.tickets_suporte
        WHERE id_ticket = $1 AND tipo_ticket = 'Reporte'
        FOR UPDATE`,
      [id]
    );
    if (!current.rowCount) throw fail(404, 'Ticket de suporte não encontrado.');

    const ticketAtual = current.rows[0];
    if (
      hasStatus &&
      normalizeAccessValue(ticketAtual.status) === normalizeAccessValue('CONCLUÍDO') &&
      normalizeAccessValue(status) === normalizeAccessValue('REVISÃO')
    ) {
      throw fail(
        400,
        'Use a ação Solicitar revisão para alterar um reporte concluído; ela exige descrição e registra a solicitação.',
      );
    }

    if (apenasDados) {
      const statusNorm = normalizeAccessValue(ticketAtual.status);
      if (STATUS_REPORTE_BLOQUEIA_EDICAO_DADOS.has(statusNorm)) {
        throw fail(
          403,
          `Reporte em status "${ticketAtual.status}" não pode ter dados editados por este perfil.`
        );
      }
    }

    const sets = [];
    const params = [];

    if (hasTitulo) {
      params.push(titulo);
      sets.push(`titulo = $${params.length}`);
    }
    if (hasDescricao) {
      params.push(descricao);
      sets.push(`descricao = $${params.length}`);
    }
    if (hasStatus) {
    params.push(status);
    const p = `$${params.length}::varchar`;
    sets.push(`status = ${p}`);
    sets.push(`concluido_em = CASE WHEN ${p} = 'Concluído' THEN NOW() ELSE NULL END`);
    }


    const metadadosAtual = parseJsonObject(ticketAtual.metadados);
    const metadadosNovos = { ...metadadosAtual };
    if (hasAssunto) metadadosNovos.assunto = assunto;
    if (hasObservation) metadadosNovos.observacao_sales_ops = observation;

    if (hasAssunto || hasObservation) {
      params.push(JSON.stringify(metadadosNovos));
      sets.push(`metadados = $${params.length}::jsonb`);
    }

    sets.push('atualizado_em = NOW()');
    params.push(id);

    const updated = await client.query(
      `UPDATE app_comissionamento.tickets_suporte
          SET ${sets.join(', ')}
        WHERE id_ticket = $${params.length} AND tipo_ticket = 'Reporte'
        RETURNING titulo, metadados->>'solicitante_email' AS solicitante_email`,
      params
    );
    if (!updated.rowCount) throw fail(409, 'Ticket base ausente; atualização cancelada.');

    return {
      titulo: updated.rows[0].titulo,
      solicitante_email: updated.rows[0].solicitante_email,
    };
  });

  notify({
    tipo: 'info',
    titulo: hasStatus && String(status).toLowerCase().includes('conclu')
      ? 'Solicitação concluída'
      : 'Atualização da solicitação',
    destinatario: result.solicitante_email,
    mensagem:
      `Sua solicitação "${result.titulo}" foi atualizada.\n` +
      `Status: ${hasStatus ? status : 'inalterado'}.\n` +
      `Observação: ${hasObservation ? observation : 'inalterada'}`,
    data: new Date().toISOString(),
  });

  res.json({ success: true, message: 'Ticket de suporte atualizado com sucesso.' });
}));

// ============================================================
// POST /tickets-movimentacao/:id/reprocessar
//
// Permissões: COORDENADOR+ / ASSESSOR_PLUS / ADMIN.
// (Antes só ADMIN — ampliado para destravar sem depender do admin.)
//
// Recupera tickets em "processando" órfão (worker travado > 5 min) e
// reenfileira status recuperáveis. Recusa se worker está ativo.
// ============================================================
router.post('/tickets-movimentacao/:id/reprocessar', asyncRoute(async (req, res) => {
  const actorLevel = req.supportLevel || accessControl.getEffectiveAccessLevel(req.supportActor);
  const isCoordinatorOrAbove =
    actorLevel >= accessControl.LEVELS.COORDENADOR ||
    actorLevel === accessControl.LEVELS.ASSESSOR_PLUS;
  // Supervisor também reprocessa (botão da aba Movimentar), limitado aos
  // mesmos status elegíveis; "coordenador" segue exclusivo do coordenador.
  const isSupervisor = actorLevel === accessControl.LEVELS.SUPERVISAO;

  if (!isCoordinatorOrAbove && !isSupervisor) {
    throw fail(403, 'Sem permissão para reprocessar.');
  }

  const id = recordId(req.params.id);
  const force = req.body?.force === true;
  const observacaoOperador = text(req.body?.observacao, 'Observação', { max: 2000 });

  const result = await transaction(async client => {
    const current = await client.query(
      `SELECT id_ticket_movimentacao, ticket_id, crm_origem, status_mapeamento,
              observacao_sales_ops, atualizado_em
         FROM app_comissionamento.tickets_movimentacao_lead
        WHERE id_ticket_movimentacao = $1
        FOR UPDATE`,
      [id]
    );
    if (!current.rowCount) throw fail(404, 'Ticket de movimentação não encontrado.');
    const movement = current.rows[0];

    const statusAtual = String(movement.status_mapeamento || '').trim().toLowerCase();
    const stale = ehProcessandoOrfao(statusAtual, movement.atualizado_em);
    const permitido = STATUS_REPROCESSAVEIS.has(statusAtual) || stale;

    if (!permitido) {
      if (statusAtual === 'processando') {
        throw fail(
          409,
          `Ticket ainda em processamento ativo (última atualização em ${movement.atualizado_em}). ` +
          `Aguarde ${Math.ceil(STALE_PROCESSANDO_MS / 60000)} minutos para reprocessar caso o worker tenha travado.`
        );
      }
      throw fail(
        409,
        `Ticket em status "${movement.status_mapeamento}" não pode ser reprocessado. ` +
        `Status elegíveis: ${[...STATUS_REPROCESSAVEIS].join(', ')} ` +
        `(ou "processando" órfão há mais de ${Math.ceil(STALE_PROCESSANDO_MS / 60000)} min).`
      );
    }

    const metadata = parseJsonObject(movement.observacao_sales_ops);

    const houveEscritaParcial = Boolean(
      metadata?.hubspot?.resultadoParcial || metadata?.resultadoParcial ||
      metadata?.requiresReconciliation || metadata?.hubspot?.requiresReconciliation
    );
    if (houveEscritaParcial && !force) {
      const detalhe = metadata?.hubspot?.resultadoParcial || metadata?.resultadoParcial || {};
      throw fail(
        409,
        'Este ticket registrou gravação parcial no HubSpot. ' +
        'Confirme o estado atual do card/contato no CRM antes de reprocessar. ' +
        'Reenvie com { "force": true } para prosseguir mesmo assim.' +
        (detalhe?.dealId ? ` Deal ID: ${detalhe.dealId}.` : '')
      );
    }

    const novoMetadata = {
      ...metadata,
      processado: false,
      reprocessamentos: [
        ...(Array.isArray(metadata.reprocessamentos) ? metadata.reprocessamentos : []),
        {
          em: new Date().toISOString(),
          operador: req.supportActor.email,
          statusAnterior: movement.status_mapeamento,
          houveEscritaParcial,
          force,
          staleProcessando: stale,
          ...(observacaoOperador ? { observacao: observacaoOperador } : {}),
        },
      ],
    };

    // Reset de _worker para AMBOS os fluxos (CRM e Link Hub).
    novoMetadata._worker = {
      processando_desde: null,
      tentativas: 0,
      erro_lease: null,
      ultima_falha_em: null,
    };

    await client.query(
      `UPDATE app_comissionamento.tickets_movimentacao_lead
          SET observacao_sales_ops = $1,
              status_mapeamento = 'pendente',
              analisado_em = NULL,
              atualizado_em = NOW()
        WHERE id_ticket_movimentacao = $2`,
      [JSON.stringify(novoMetadata), id]
    );

    await client.query(
      `UPDATE app_comissionamento.tickets_suporte
          SET status = 'Aberto',
              concluido_em = NULL,
              atualizado_em = NOW()
        WHERE id_ticket = $1`,
      [movement.ticket_id]
    );
    return {
      id: movement.id_ticket_movimentacao,
      ticketId: movement.ticket_id,
      crmOrigem: movement.crm_origem,
      statusAnterior: movement.status_mapeamento,
      houveEscritaParcial,
      force,
      staleProcessando: stale,
    };
  });

  res.status(202).json({
    success: true,
    id: result.id,
    ticket_id: result.ticketId,
    crm_origem: result.crmOrigem,
    status_anterior: result.statusAnterior,
    houve_escrita_parcial: result.houveEscritaParcial,
    force_aplicado: result.force,
    stale_processando_recuperado: result.staleProcessando,
    message: result.staleProcessando
      ? 'Ticket em "processando" órfão foi recuperado e reenfileirado. O worker irá reprocessar em até 5s.'
      : result.houveEscritaParcial && result.force
        ? 'Ticket reenfileirado com override. O worker irá reprocessar; revise o resultado no HubSpot.'
        : 'Ticket reenfileirado. O worker irá reprocessar em até 5s.',
  });
}));

// ============================================================
// POST /tickets-movimentacao/:id/reprocessar-coordenador
//
// Permite COORDENADOR+ (incluindo ASSESSOR_PLUS) reprocessar:
//   • status "coordenador" → injeta bypass_regra_temporal
//   • status recuperáveis  → reenfileira normal
//   • "processando" órfão  → recupera
// ============================================================
router.post('/tickets-movimentacao/:id/reprocessar-coordenador', asyncRoute(async (req, res) => {
  const actorLevel = req.supportLevel || accessControl.getEffectiveAccessLevel(req.supportActor);
  const isCoordinatorOrAbove =
    actorLevel >= accessControl.LEVELS.COORDENADOR ||
    actorLevel === accessControl.LEVELS.ASSESSOR_PLUS;

  if (!isCoordinatorOrAbove) {
    throw fail(403, 'Sem permissão para reprocessar.');
  }

  const actor = req.supportActor;
  const id = recordId(req.params.id);
  const observacaoOperador = text(req.body?.observacao, 'Observação', { max: 2000 });

  const result = await transaction(async client => {
    const current = await client.query(
      `SELECT id_ticket_movimentacao, ticket_id, crm_origem, status_mapeamento,
              observacao_sales_ops, atualizado_em
         FROM app_comissionamento.tickets_movimentacao_lead
        WHERE id_ticket_movimentacao = $1
        FOR UPDATE`,
      [id]
    );
    if (!current.rowCount) throw fail(404, 'Ticket de movimentação não encontrado.');
    const movement = current.rows[0];

    const statusAtual = String(movement.status_mapeamento || '').trim().toLowerCase();
    const stale = ehProcessandoOrfao(statusAtual, movement.atualizado_em);
    const isCoordenadorStatus = statusAtual === 'coordenador';
    const isRegular = STATUS_REPROCESSAVEIS.has(statusAtual);
    const permitido = isCoordenadorStatus || isRegular || stale;

    if (!permitido) {
      if (statusAtual === 'processando') {
        throw fail(
          409,
          `Ticket ainda em processamento ativo (última atualização em ${movement.atualizado_em}). ` +
          `Aguarde ${Math.ceil(STALE_PROCESSANDO_MS / 60000)} minutos para reprocessar caso o worker tenha travado.`
        );
      }
      throw fail(
        409,
        `Ticket em status "${movement.status_mapeamento}" não pode ser reprocessado pelo coordenador. ` +
        `Status elegíveis: "coordenador", ${[...STATUS_REPROCESSAVEIS].join(', ')} ` +
        `(ou "processando" órfão há mais de ${Math.ceil(STALE_PROCESSANDO_MS / 60000)} min).`
      );
    }

    const metadata = parseJsonObject(movement.observacao_sales_ops);
    const houveEscritaParcial = Boolean(
      metadata?.hubspot?.resultadoParcial || metadata?.resultadoParcial ||
      metadata?.requiresReconciliation || metadata?.hubspot?.requiresReconciliation
    );

    const novoMetadata = {
      ...metadata,
      processado: false,
      reprocessamentos: [
        ...(Array.isArray(metadata.reprocessamentos) ? metadata.reprocessamentos : []),
        {
          em: new Date().toISOString(),
          operador: actor.email,
          statusAnterior: movement.status_mapeamento,
          houveEscritaParcial,
          viaCoordenador: true,
          bypassTemporal: isCoordenadorStatus,
          staleProcessando: stale,
          ...(observacaoOperador ? { observacao: observacaoOperador } : {}),
        },
      ],
    };

    // Bypass de regra temporal: só faz sentido quando o worker pausou
    // por prazo mínimo (status "coordenador"). O worker lê esta flag
    // para liberar a execução.
    if (isCoordenadorStatus) {
      novoMetadata.bypass_regra_temporal = {
        autorizado_por: actor.email,
        em: new Date().toISOString(),
        ...(observacaoOperador ? { observacao: observacaoOperador } : {}),
      };
    }

    // [CORRIGIDO] Registro lido pelos workers para anexar
    // "Validado pelo coordenador (...)" à observação de retorno.
    // Antes ninguém gravava este campo e a nota nunca aparecia.
    novoMetadata.validacaoCoordenador = {
      acao: 'autorizar',
      nome: actor.nome || null,
      usuario: actor.email || null,
      em: new Date().toISOString(),
      ...(observacaoOperador ? { observacao: observacaoOperador } : {}),
    };

    // Reset de _worker para AMBOS os fluxos.
    novoMetadata._worker = {
      processando_desde: null,
      tentativas: 0,
      erro_lease: null,
      ultima_falha_em: null,
    };

    await client.query(
      `UPDATE app_comissionamento.tickets_movimentacao_lead
          SET observacao_sales_ops = $1,
              status_mapeamento = 'pendente',
              analisado_em = NULL,
              atualizado_em = NOW()
        WHERE id_ticket_movimentacao = $2`,
      [JSON.stringify(novoMetadata), id]
    );

    await client.query(
      `UPDATE app_comissionamento.tickets_suporte
          SET status = 'Aberto',
              concluido_em = NULL,
              atualizado_em = NOW()
        WHERE id_ticket = $1`,
      [movement.ticket_id]
    );

    return {
      id: movement.id_ticket_movimentacao,
      ticketId: movement.ticket_id,
      crmOrigem: movement.crm_origem,
      statusAnterior: movement.status_mapeamento,
      houveEscritaParcial,
      bypassTemporal: isCoordenadorStatus,
      staleProcessando: stale,
    };
  });

  res.status(202).json({
    success: true,
    id: result.id,
    ticket_id: result.ticketId,
    crm_origem: result.crmOrigem,
    status_anterior: result.statusAnterior,
    houve_escrita_parcial: result.houveEscritaParcial,
    via_coordenador: true,
    bypass_temporal_aplicado: result.bypassTemporal,
    stale_processando_recuperado: result.staleProcessando,
    message: result.staleProcessando
      ? 'Ticket em "processando" órfão foi recuperado e reenfileirado. O worker irá reprocessar em até 5s.'
      : result.bypassTemporal
        ? 'Ticket reenfileirado com bypass de regra temporal. O worker irá reprocessar em até 5s.'
        : 'Ticket reenfileirado. O worker irá reprocessar em até 5s.',
  });
}));

export default router;