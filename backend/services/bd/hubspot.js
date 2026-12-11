const API_ORIGIN = 'https://api.hubapi.com';

// ---------------------------------------------------------------------------
// Leitura de configuração
// ---------------------------------------------------------------------------
const setting = (name, fallback = '') => String(process.env[name] || fallback).trim();

const settingNumeric = (name, fallback = '') => {
  const raw = String(process.env[name] ?? '').trim();
  if (/^\d+$/.test(raw)) return raw;
  return String(fallback ?? '').trim();
};

// IDs de pipeline (numéricos, com defaults confirmados nesta conta)
const PIPELINE_BASE_LEADS_ID             = settingNumeric('HUBSPOT_PIPELINE_BASE_LEADS_ID', '905901447');
const PIPELINE_CLOSER_ID                 = settingNumeric('HUBSPOT_PIPELINE_CLOSER_ID', '904458124');
const PIPELINE_JURIDICO_AUDITORIA_ID     = settingNumeric('HUBSPOT_PIPELINE_JURIDICO_AUDITORIA_ID', '905179189');

// Portal ID — sem default (precisa existir no ambiente).
const HUBSPOT_PORTAL_ID = setting('HUBSPOT_PORTAL_ID');

// IDs de etapa no Closer (numéricos, com defaults confirmados)
const STAGE_EM_CONTATO_ID             = settingNumeric('HUBSPOT_STAGE_EM_CONTATO_ID', '1368997801');
const STAGE_DESQUALIFICADO_ID         = settingNumeric('HUBSPOT_STAGE_DESQUALIFICADO_ID', '1368997806');
const STAGE_COLETA_DOCUMENTACAO_ID    = settingNumeric('HUBSPOT_STAGE_COLETA_DOCUMENTACAO_ID', '1368997802');
const STAGE_ENTRADA_ID                = settingNumeric('HUBSPOT_STAGE_ENTRADA_ID', '1368997800');

// Pipeline/etapa de Quinquênio/Concomitante.
const PIPELINE_QUINQUENIO_ID = settingNumeric(
  'HUBSPOT_PIPELINE_QUINQUENIO_ID', '925690734'
);
const PROP_GANHO_DATE = setting('HUBSPOT_PROP_GANHO_DATE', 'data_do_ganho');
const PROP_APROVACAO_JURIDICA = setting('HUBSPOT_PROP_APROVACAO_JURIDICA', 'deal_validado_juridico');
const STAGE_QUINQUENIO_EM_CONTATO_ID = settingNumeric(
  'HUBSPOT_STAGE_QUINQUENIO_EM_CONTATO_ID', '1419898635'
);

const PIPELINE_ISENCAO_IR_ID = settingNumeric(
  'HUBSPOT_PIPELINE_ISENCAO_IR_ID', '946074910'
);
const STAGE_ISENCAO_IR_EM_CONTATO_ID = settingNumeric(
  'HUBSPOT_STAGE_ISENCAO_IR_EM_CONTATO_ID', '1460263586'
);

export const HUBSPOT_PIPELINE_BASE_LEADS_ID = PIPELINE_BASE_LEADS_ID;
export const HUBSPOT_PIPELINE_CLOSER_ID = PIPELINE_CLOSER_ID;
export const HUBSPOT_PIPELINE_JURIDICO_AUDITORIA_ID = PIPELINE_JURIDICO_AUDITORIA_ID;
export const HUBSPOT_PIPELINE_QUINQUENIO_ID = PIPELINE_QUINQUENIO_ID;
export const HUBSPOT_PIPELINE_ISENCAO_IR_ID = PIPELINE_ISENCAO_IR_ID;
export const HUBSPOT_PORTAL_ID_CONFIGURED = HUBSPOT_PORTAL_ID;
export const HUBSPOT_STAGE_EM_CONTATO_ID = STAGE_EM_CONTATO_ID;
export const HUBSPOT_STAGE_DESQUALIFICADO_ID = STAGE_DESQUALIFICADO_ID;
export const HUBSPOT_STAGE_COLETA_DOCUMENTACAO_ID = STAGE_COLETA_DOCUMENTACAO_ID;
export const HUBSPOT_STAGE_ENTRADA_ID = STAGE_ENTRADA_ID;
export const HUBSPOT_STAGE_QUINQUENIO_EM_CONTATO_ID = STAGE_QUINQUENIO_EM_CONTATO_ID;
export const HUBSPOT_STAGE_ISENCAO_IR_EM_CONTATO_ID = STAGE_ISENCAO_IR_EM_CONTATO_ID;

// [NOVO] Link clicável de um registro no HubSpot (card = deals, contato = contacts).
// Fonte única usada por workers e rotas para gravar o link do caso.
const HUBSPOT_OBJECT_TYPE_IDS = Object.freeze({ deals: '0-3', contacts: '0-1' });
export function hubspotRecordLink(objectType, recordId) {
  const typeId = HUBSPOT_OBJECT_TYPE_IDS[objectType];
  const portal = String(HUBSPOT_PORTAL_ID || '').trim();
  const recId = String(recordId ?? '').trim();
  if (!typeId || !/^\d+$/.test(portal) || !/^\d+$/.test(recId)) return null;
  return `https://app.hubspot.com/contacts/${portal}/record/${typeId}/${recId}`;
}

const CONTACT_PROPERTIES = ['email','firstname','lastname','phone','hs_whatsapp_phone_number','contact_cpf','contact_fonte','contact_produto','hubspot_owner_id'];
const DEAL_PROPERTIES = ['dealname','pipeline','dealstage','hubspot_owner_id','notes_last_updated','motivo_da_perda','hs_lastmodifieddate','produto','closedate',PROP_GANHO_DATE,PROP_APROVACAO_JURIDICA];

// ---------------------------------------------------------------------------
// Roteamento por produto
// ---------------------------------------------------------------------------
function isQuinquenioOuConcomitante(produto) {
  const normalized = optionalText(produto)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return /\b(?:quinquenio|quinqueino|concomitantes?)\b/.test(normalized);
}

// [ISENÇÃO IR] Detecta "Isenção de IR Aposentadoria" e variações

function isIsencaoIR(produto) {
  const normalized = optionalText(produto)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return /\bisencao\b/.test(normalized) && /\bir\b/.test(normalized);
}

// [ISENÇÃO IR] Unifica a checagem de "produto exige pipeline dedicado".
// Usada nos fluxos que só decidem mover/não mover (não a etapa de destino).
function isSpecialPipelineProduct(produto) {
  return isQuinquenioOuConcomitante(produto) || isIsencaoIR(produto);
}

function movementDestination(produto) {
  if (isQuinquenioOuConcomitante(produto)) {
    return {
      pipeline: PIPELINE_QUINQUENIO_ID,
      stage: STAGE_QUINQUENIO_EM_CONTATO_ID,
      name: 'Quinquenio/concomitante',
    };
  }
  // [ISENÇÃO IR] Pipeline dedicado da Equipe Leticia Mathias.
  if (isIsencaoIR(produto)) {
    return {
      pipeline: PIPELINE_ISENCAO_IR_ID,
      stage: STAGE_ISENCAO_IR_EM_CONTATO_ID,
      name: 'Isenção de IR Aposentadoria',
    };
  }
  return {
    pipeline: PIPELINE_CLOSER_ID,
    stage: STAGE_EM_CONTATO_ID,
    name: 'Closer',
  };
}

function isAllowedMovementPipeline(pipeline) {
  // [ISENÇÃO IR] Cards já no pipeline Isenção podem ser reatribuídos via Link Hub.
  return [
    PIPELINE_BASE_LEADS_ID,
    PIPELINE_CLOSER_ID,
    PIPELINE_QUINQUENIO_ID,
    PIPELINE_ISENCAO_IR_ID,
  ].includes(String(pipeline));
}

function movementMessage(rule, destination) {
  const target = `${destination.name} (Em contato)`;
  switch (rule) {
    case 'created_and_moved': return `Card criado na Base de Leads e movido para ${target}.`;
    case 'base_to_closer': return `Card movido da Base de Leads para ${target}.`;
    case 'desqualificado_to_em_contato': return `Card reativado e movido para ${target}.`;
    case 'already_assigned_stage_moved': return `Card já estava com o responsável informado e foi movido para ${target}.`;
    default: return `Card atribuído e movido para ${target}.`;
  }
}

const PIPELINE_NAMES = {
  [PIPELINE_BASE_LEADS_ID]: 'Base de Leads',
  [PIPELINE_CLOSER_ID]: 'Closer',
  [PIPELINE_JURIDICO_AUDITORIA_ID]: 'Jurídico Auditoria de Ganho',
  [PIPELINE_QUINQUENIO_ID]: 'Quinquenio/concomitante',
  [PIPELINE_ISENCAO_IR_ID]: 'Isenção de IR Aposentadoria',
  '905179471': 'PRO',
  '926561825': 'Fator K',
};

const STAGE_NAMES = {
  [STAGE_EM_CONTATO_ID]: 'Em Contato',
  [STAGE_DESQUALIFICADO_ID]: 'Desqualificado',
  [STAGE_COLETA_DOCUMENTACAO_ID]: 'Coleta de documentação',
  [STAGE_ENTRADA_ID]: 'Entrada',
  [STAGE_QUINQUENIO_EM_CONTATO_ID]: 'Em contato',
  [STAGE_ISENCAO_IR_EM_CONTATO_ID]: 'Em Contato',
};

// ─────────────────────────────────────────────────────────────────────────────
// Resolvedor dinâmico de nomes de pipeline/etapa (com cache em memória).
// Ordem de precedência:
//   1) cache (5 min)
//   2) chamada à API /crm/v3/pipelines/deals/:pipelineId (alimenta o cache)
//   3) mapas estáticos PIPELINE_NAMES / STAGE_NAMES
//   4) fallback final = ID cru (melhor que null para UI)
// ─────────────────────────────────────────────────────────────────────────────
const pipelineNameCache = new Map();
const PIPELINE_NAME_CACHE_TTL_MS = 5 * 60_000;

async function fetchPipelineNames(pipelineId) {
  const pId = String(pipelineId);
  const cached = pipelineNameCache.get(pId);
  if (cached && cached.expiresAt > Date.now()) return cached;

  try {
    const data = await request(`/crm/v3/pipelines/deals/${id(pId)}`);
    const stageNames = new Map();
    for (const s of (data.stages || [])) {
      stageNames.set(String(s.id), s.label || STAGE_NAMES[String(s.id)] || String(s.id));
    }
    const entry = {
      expiresAt: Date.now() + PIPELINE_NAME_CACHE_TTL_MS,
      pipelineNome: data.label || PIPELINE_NAMES[pId] || pId,
      stageNames,
    };
    pipelineNameCache.set(pId, entry);
    return entry;
  } catch (err) {
    console.warn(
      `[hubspot] Não foi possível resolver nomes do pipeline ${pId}: ${err.message}`,
    );
    // Cache negativo curto (30s) para não martelar a API em caso de falha.
    const entry = {
      expiresAt: Date.now() + 30_000,
      pipelineNome: PIPELINE_NAMES[pId] || pId,
      stageNames: new Map(),
    };
    pipelineNameCache.set(pId, entry);
    return entry;
  }
}

async function resolveDealNames(pipelineId, stageId) {
  if (pipelineId == null || stageId == null) {
    return { pipelineNome: null, stageNome: null };
  }
  const pId = String(pipelineId);
  const sId = String(stageId);

  const { pipelineNome, stageNames } = await fetchPipelineNames(pId);
  return {
    pipelineNome,
    stageNome: stageNames.get(sId) ?? STAGE_NAMES[sId] ?? sId,
  };
}

function normalizeStageName(value) {
  return optionalText(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

async function isDisqualifiedStage(deal) {
  if (String(deal?.stage || '') === STAGE_DESQUALIFICADO_ID) return true;
  if (!deal?.pipeline || !deal?.stage) return false;
  const { stageNome } = await resolveDealNames(deal.pipeline, deal.stage);
  return normalizeStageName(stageNome) === 'desqualificado';
}

function reactivationStageForPipeline(pipeline) {
  const stages = {
    [PIPELINE_CLOSER_ID]: STAGE_EM_CONTATO_ID,
    [PIPELINE_QUINQUENIO_ID]: STAGE_QUINQUENIO_EM_CONTATO_ID,
    [PIPELINE_ISENCAO_IR_ID]: STAGE_ISENCAO_IR_EM_CONTATO_ID,
  };
  return stages[String(pipeline)] || null;
}

async function enrichDealsWithNames(deals = []) {
  if (!Array.isArray(deals) || deals.length === 0) return deals;
  const uniquePipelines = [...new Set(deals.map((d) => String(d.pipeline)).filter(Boolean))];
  await Promise.all(uniquePipelines.map((pId) => fetchPipelineNames(pId)));

  return deals.map((d) => {
    const pId = String(d.pipeline || '');
    const sId = String(d.stage || '');
    const entry = pipelineNameCache.get(pId);
    return {
      ...d,
      pipelineNome: entry?.pipelineNome ?? PIPELINE_NAMES[pId] ?? (pId || null),
      stageNome: entry?.stageNames?.get(sId) ?? STAGE_NAMES[sId] ?? (sId || null),
    };
  });
}

const RULE_MESSAGES = Object.freeze({
  created_and_moved: 'Card criado na Base de Leads e movido para o destino (Em Contato).',
  base_to_closer: 'Card movido da Base de Leads para o destino (Em Contato).',
  desqualificado_to_em_contato: 'Card desqualificado reativado no destino (Em Contato).',
  closer_without_owner: 'Card estava sem responsável; atribuído agora.',
  reassigned_by_last_modified_date: 'Card reatribuído com base na última modificação.',
  already_assigned: 'Card já está com o responsável informado; contato alinhado.',
  ambiguous_deals: 'Contato associado a vários cards.',
  fallback_block: 'Card fora dos pipelines permitidos.',
  owned_by_another_recent_activity: 'Card pertence a outro responsável e a última modificação está dentro do prazo mínimo.',
  owner_missing: 'Responsável destino não informado.',
  product_pipeline_routing: 'Produto exige pipeline dedicado; movimentação executada.',
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function hubError(message, details = {}) {
  return Object.assign(new Error(message), { code: 'HUBSPOT_ERROR', retryable: false, blocked: false, ...details });
}

function id(value, label = 'Identificador') {
  const result = String(value ?? '').trim();
  if (!/^\d+$/.test(result)) throw hubError(`${label} inválido.`, { blocked: true, code: 'INVALID_ID' });
  return result;
}

function optionalText(value) { return value == null ? '' : String(value).trim(); }

function cleanEmail(value) {
  const result = optionalText(value).toLowerCase();
  if (result && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) throw hubError('E-mail inválido.', { blocked: true });
  return result;
}

function token() {
  const result = setting('CHV_Hubspot');
  if (!result) throw hubError('CHV_Hubspot não está configurado.', { code: 'CONFIGURATION_ERROR' });
  return result;
}

function timeoutMs() {
  const value = Number(process.env.HUBSPOT_HTTP_TIMEOUT_MS || 20000);
  return Number.isFinite(value) && value >= 1000 && value <= 120000 ? value : 20000;
}

function retryDelay(response, attempt) {
  const raw = response?.headers.get('retry-after');
  const numeric = raw ? Number(raw) : NaN;
  const dated = raw ? Date.parse(raw) - Date.now() : NaN;
  const delay = Number.isFinite(numeric) ? numeric * 1000 : Number.isFinite(dated) ? dated : 500 * (2 ** attempt);
  return Math.min(30000, Math.max(250, delay)) + Math.floor(Math.random() * 200);
}

async function request(endpoint, { method = 'GET', body, readOnly = false, attempts = 3 } = {}) {
  const safe = method === 'GET' || readOnly;
  const totalAttempts = safe ? attempts : 1;
  for (let attempt = 0; attempt < totalAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs());
    try {
      const response = await fetch(new URL(endpoint, API_ORIGIN), {
        method, headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: controller.signal,
      });
      const raw = await response.text();
      let data;
      try { data = raw ? JSON.parse(raw) : {}; }
      catch {
        const retryable = response.status === 429 || response.status >= 500;
        const error = hubError(`Resposta não JSON recebida do HubSpot (HTTP ${response.status}).`, {
          httpStatus: response.status,
          retryable: safe && retryable,
          outcomeUnknown: !safe,
        });
        if (safe && retryable && attempt + 1 < totalAttempts) {
          clearTimeout(timer);
          await sleep(retryDelay(response, attempt));
          continue;
        }
        throw error;
      }
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        const error = hubError(`HubSpot retornou HTTP ${response.status}.`, {
          httpStatus: response.status, retryable, blocked: response.status === 404,
          correlationId: data.correlationId || null, category: data.category || null,
          retryAfter: response.headers.get('retry-after'), outcomeUnknown: !safe && response.status >= 500,
        });
        if (safe && retryable && attempt + 1 < totalAttempts) {
          clearTimeout(timer); await sleep(retryDelay(response, attempt)); continue;
        }
        throw error;
      }
      return data;
    } catch (error) {
      if (error.code) throw error;
      const wrapped = hubError('Falha de rede ou timeout ao acessar o HubSpot.', {
        retryable: true, outcomeUnknown: !safe, code: 'NETWORK_ERROR',
      });
      if (safe && attempt + 1 < totalAttempts) {
        clearTimeout(timer); await sleep(500 * (2 ** attempt)); continue;
      }
      throw wrapped;
    } finally { clearTimeout(timer); }
  }
  throw hubError('Consulta ao HubSpot não concluída.');
}

let verifiedAccount = null;
let portalVerification = null;

export async function verifyHubSpotPortalConfiguration() {
  id(HUBSPOT_PORTAL_ID, 'HUBSPOT_PORTAL_ID');
  const currentToken = token();
  if (verifiedAccount?.token === currentToken && verifiedAccount.expiresAt > Date.now()) return verifiedAccount.portalId;
  if (!portalVerification || portalVerification.token !== currentToken) {
    const promise = (async () => {
      const account = await request('/integrations/v1/me');
      const portalId = String(account.portalId ?? '');
      if (portalId !== HUBSPOT_PORTAL_ID) throw hubError('A conta do token não corresponde ao HUBSPOT_PORTAL_ID.', { blocked: true, code: 'ACCOUNT_MISMATCH' });
      verifiedAccount = { token: currentToken, portalId, expiresAt: Date.now() + 300000 };
      return portalId;
    })();
    portalVerification = { token: currentToken, promise };
    promise.finally(() => { if (portalVerification?.promise === promise) portalVerification = null; }).catch(() => {});
  }
  return portalVerification.promise;
}

async function accountReady() { await verifyHubSpotPortalConfiguration(); }

const mutexes = new Map();
async function withLocks(keys, action) {
  const releases = [];
  try {
    for (const key of [...new Set(keys)].sort()) {
      const previous = mutexes.get(key) || Promise.resolve();
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      const tail = previous.then(() => gate);
      mutexes.set(key, tail);
      await previous;
      releases.push(() => { release(); if (mutexes.get(key) === tail) mutexes.delete(key); });
    }
    return await action();
  } finally { releases.reverse().forEach(release => release()); }
}

function mapDeal(deal) {
  const p = deal.properties || {};
  return { id: String(deal.id), dealName: p.dealname || null, pipeline: p.pipeline || null,
    stage: p.dealstage || null, ownerId: p.hubspot_owner_id || null,
    notesLastUpdated: p.notes_last_updated || null, motivoDaPerda: p.motivo_da_perda || null,
    lastModifiedDate: p.hs_lastmodifieddate || null, produto: p.produto || null,
    closeDate: p.closedate || null,
    gainDate: p[PROP_GANHO_DATE] || null,
    legalApproval: p[PROP_APROVACAO_JURIDICA] || null };
}

async function getContact(contactId, properties = CONTACT_PROPERTIES) {
  return request(`/crm/v3/objects/contacts/${id(contactId)}?properties=${encodeURIComponent(properties.join(','))}`);
}

async function getDeal(dealId) {
  return request(`/crm/v3/objects/deals/${id(dealId)}?properties=${encodeURIComponent(DEAL_PROPERTIES.join(','))}`);
}

async function associationIds(fromType, fromId, toType) {
  const ids = new Set(), cursors = new Set();
  let after;
  do {
    const query = new URLSearchParams({ limit: '500' });
    if (after !== undefined) query.set('after', String(after));
    const data = await request(`/crm/v4/objects/${fromType}/${id(fromId)}/associations/${toType}?${query}`);
    for (const a of data.results || []) ids.add(id(a.toObjectId, 'Registro associado'));
    const next = data.paging?.next?.after;
    after = next == null ? undefined : String(next);
    if (after !== undefined) {
      if (cursors.has(after)) throw hubError('Cursor de associações repetido; leitura interrompida.');
      cursors.add(after);
    }
  } while (after !== undefined);
  return [...ids];
}

async function getDealsByIds(dealIds = []) {
  const results = [];
  for (const dealId of [...new Set(dealIds.map(value => id(value)))]) results.push(mapDeal(await getDeal(dealId)));
  return results;
}

export async function getContactDeals(contactId) {
  await accountReady();
  return getDealsByIds(await associationIds('contacts', contactId, 'deals'));
}

// Versão da lista de cards do contato enriquecida com nomes de pipeline/etapa.
// Útil para a página de suporte — não altera a função getContactDeals original.
export async function getContactDealsWithNames(contactId) {
  const deals = await getContactDeals(contactId);
  return enrichDealsWithNames(deals);
}

function normalizePhone(value) { return optionalText(value).replace(/\D/g, ''); }

function nationalPhone(value) {
  const digits = normalizePhone(value);
  return digits.startsWith('55') && digits.length > 11 ? digits.slice(2) : digits;
}

function phonesMatch(a, b) {
  const left = nationalPhone(a), right = nationalPhone(b);
  return left.length >= 10 && left === right;
}

function buildPhoneVariants(phone) {
  const raw = optionalText(phone), digits = normalizePhone(raw), national = nationalPhone(raw);
  return [...new Set([raw, digits, national, national ? `55${national}` : '', national ? `+55${national}` : ''].filter(Boolean))];
}

async function searchContacts(payload) {
  const results = [], cursors = new Set();
  let after;
  do {
    const data = await request('/crm/v3/objects/contacts/search', { method: 'POST', readOnly: true,
      body: { ...payload, properties: CONTACT_PROPERTIES, limit: 100, ...(after === undefined ? {} : { after }) } });
    results.push(...(data.results || []));
    const next = data.paging?.next?.after;
    after = next == null ? undefined : String(next);
    if (after !== undefined) {
      if (cursors.has(after)) throw hubError('Cursor de pesquisa repetido.');
      cursors.add(after);
    }
  } while (after !== undefined);
  return results;
}

async function searchContactByField(propertyName, value) {
  return searchContacts({ filterGroups: [{ filters: [{ propertyName, operator: 'EQ', value }] }] });
}

function chooseUnique(results, campo = null) {
  const unique = [...new Map(results.map(c => [String(c.id), c])).values()];
  if (unique.length > 1) throw hubError('Mais de um contato corresponde à busca. Selecione o registro antes de movimentar.', {
    blocked: true, code: 'AMBIGUOUS_CONTACT', candidateIds: unique.map(c => String(c.id)), campo,
  });
  return unique[0] || null;
}

async function searchContactByPhone(phone) {
  const results = [];
  const matching = c => [c.properties?.phone, c.properties?.hs_whatsapp_phone_number].some(value => phonesMatch(value, phone));
  for (const variant of buildPhoneVariants(phone)) {
    for (const property of ['phone', 'hs_whatsapp_phone_number']) results.push(...(await searchContactByField(property, variant)).filter(matching));
  }
  if (!results.length) results.push(...(await searchContacts({ query: normalizePhone(phone) })).filter(matching));
  return chooseUnique(results, 'telefone');
}

function validateContact(contact, input) {
  const props = contact.properties || {}, divergences = [];
  if (input.email && props.email && cleanEmail(props.email) !== input.email) divergences.push('e-mail');
  const phones = [props.phone, props.hs_whatsapp_phone_number].filter(Boolean);
  if (input.phone && phones.length && !phones.some(phone => phonesMatch(phone, input.phone))) divergences.push('telefone');
  if (input.cpf && props.contact_cpf && normalizePhone(props.contact_cpf) !== input.cpf) divergences.push('CPF');
  return { found: true, divergente: divergences.length > 0, contact,
    ...(divergences.length ? { motivo: `Card localizado com informações divergentes, valide a informação: ${divergences.join(', ')}` } : {}) };
}

export async function findContactAndValidate({ email, phone, cpf } = {}) {
  await accountReady();
  const input = { email: cleanEmail(email), phone: normalizePhone(phone), cpf: normalizePhone(cpf) };
  if (optionalText(cpf) && input.cpf.length !== 11) throw hubError('CPF deve conter 11 dígitos.', { blocked: true });
  let contact = null;
  if (nationalPhone(phone).length >= 10) contact = await searchContactByPhone(phone);
  if (!contact && input.email) contact = chooseUnique(await searchContactByField('email', input.email), 'e-mail');
  if (!contact && input.cpf) contact = chooseUnique(await searchContactByField('contact_cpf', input.cpf), 'CPF');
  return contact ? validateContact(contact, input) : { found: false, divergente: false, contact: null };
}

export async function searchContact(input = {}) {
  const result = await findContactAndValidate(input);
  if (result.divergente) throw hubError(result.motivo, { blocked: true, code: 'CONTACT_DATA_MISMATCH' });
  return result.contact;
}

export async function findOwnerIdByEmailStrict(email) {
  const normalized = cleanEmail(email);
  if (!normalized) return null;
  await accountReady();
  const data = await request(`/crm/v3/owners?email=${encodeURIComponent(normalized)}&archived=false`);
  const matches = (data.results || []).filter(o => !o.archived && cleanEmail(o.email) === normalized);
  if (data.paging?.next || matches.length > 1) throw hubError('Consulta de proprietário inconclusiva ou ambígua.', { blocked: true });
  return matches.length ? id(matches[0].id, 'Proprietário') : null;
}

export async function findOwnerIdByEmail(email) { return findOwnerIdByEmailStrict(email); }

// Busca um cliente por telefone, e-mail ou CPF e devolve um resumo pronto
// para exibição (nome, etapa/pipeline do negócio mais recente, responsável).
// Não bloqueia em caso de divergência de dados — é só consulta, não movimentação.
export async function buscarClienteResumo({ email, phone, cpf } = {}) {
  await accountReady();
  let resultado;
  try {
    resultado = await findContactAndValidate({ email, phone, cpf });
  } catch (err) {
    if (err.code === 'AMBIGUOUS_CONTACT') {
      return {
        found: true,
        duplicado: true,
        campoDuplicado: err.campo || null,
        motivo: err.campo
          ? `Caso duplicado: mais de um cadastro na HubSpot usa esse mesmo ${err.campo}.`
          : 'Caso duplicado: mais de um cadastro na HubSpot corresponde a esses dados.',
      };
    }
    throw err;
  }
  if (!resultado.found || !resultado.contact) {
    return { found: false };
  }

  const contact = resultado.contact;
  const props = contact.properties || {};
  const deals = await getContactDeals(contact.id);
  const negocioRecente = deals.length
    ? [...deals].sort((a, b) => new Date(b.lastModifiedDate || 0) - new Date(a.lastModifiedDate || 0))[0]
    : null;

  const ownerId = negocioRecente?.ownerId || props.hubspot_owner_id || null;
  let responsavel = null;
  if (ownerId) {
    try {
      const owner = await request(`/crm/v3/owners/${id(ownerId, 'Proprietário')}`);
      const nome = [owner.firstName, owner.lastName].filter(Boolean).join(' ').trim();
      responsavel = { nome: nome || cleanEmail(owner.email) || null, email: cleanEmail(owner.email) || null };
    } catch {
      responsavel = null;
    }
  }

  // Resolve nomes com cache em memória — sem fetch repetido por clique.
  let pipelineNome = negocioRecente?.pipeline
    ? (PIPELINE_NAMES[String(negocioRecente.pipeline)] || String(negocioRecente.pipeline))
    : null;
  let etapaNome = negocioRecente?.stage
    ? (STAGE_NAMES[String(negocioRecente.stage)] || String(negocioRecente.stage))
    : null;
  if (negocioRecente?.pipeline) {
    const resolved = await resolveDealNames(negocioRecente.pipeline, negocioRecente.stage);
    if (resolved.pipelineNome) pipelineNome = resolved.pipelineNome;
    if (resolved.stageNome) etapaNome = resolved.stageNome;
  }

  return {
    found: true,
    divergente: resultado.divergente,
    motivo: resultado.motivo || null,
    contato: {
      id: contact.id,
      nome: [props.firstname, props.lastname].filter(Boolean).join(' ').trim() || null,
      email: props.email || null,
      telefone: props.phone || props.hs_whatsapp_phone_number || null,
      cpf: props.contact_cpf || null,
    },
    negocio: negocioRecente ? {
      id: negocioRecente.id,
      nome: negocioRecente.dealName,
      pipeline: negocioRecente.pipeline,
      pipelineNome,
      etapa: negocioRecente.stage,
      etapaNome,
    } : null,
    responsavel,
  };
}

async function activeOwner(ownerId) {
  const owner = await request(`/crm/v3/owners/${id(ownerId, 'Proprietário')}`);
  if (owner.archived || !owner.email || String(owner.id) !== String(ownerId)) throw hubError('Proprietário destino inválido ou arquivado.', { blocked: true });
  return owner;
}

export async function getHubSpotOwnerEmail(ownerId) {
  if (!ownerId) return null;
  await accountReady();
  return cleanEmail((await request(`/crm/v3/owners/${id(ownerId, 'Proprietário')}`)).email) || null;
}

export async function createContact({ firstName, lastName, email, phone, cpf, origem, ownerId, produto } = {}) {
  await accountReady();
  const properties = { firstname: optionalText(firstName), lastname: optionalText(lastName) };
  const normalizedEmail = cleanEmail(email);
  if (normalizedEmail) properties.email = normalizedEmail;
  if (optionalText(phone)) { properties.phone = optionalText(phone); properties.hs_whatsapp_phone_number = optionalText(phone); }
  if (optionalText(cpf)) {
    const cleaned = normalizePhone(cpf);
    if (cleaned.length !== 11) throw hubError('CPF deve conter 11 dígitos.', { blocked: true });
    properties.contact_cpf = cleaned;
  }
  if (origem) properties.contact_fonte = optionalText(origem);
  if (produto) properties.contact_produto = optionalText(produto);
  if (ownerId) { await activeOwner(ownerId); properties.hubspot_owner_id = id(ownerId); }
  try { return await request('/crm/v3/objects/contacts', { method: 'POST', body: { properties, associations: [] } }); }
  catch (error) {
    if (error.httpStatus === 409 && normalizedEmail) {
      const existing = chooseUnique(await searchContactByField('email', normalizedEmail));
      if (existing) {
        const validated = validateContact(existing, { email: normalizedEmail, phone: normalizePhone(phone), cpf: normalizePhone(cpf) });
        if (validated.divergente) throw hubError(validated.motivo, { blocked: true });
        if (produto && String(existing.properties?.contact_produto || '') !== String(produto)) {
          try {
            await request(`/crm/v3/objects/contacts/${id(existing.id)}`, { method: 'PATCH', body: { properties: { contact_produto: optionalText(produto) } } });
            existing.properties = { ...(existing.properties || {}), contact_produto: optionalText(produto) };
          } catch (patchError) { console.error('[hubspot] Falha ao sincronizar contact_produto:', patchError.message); }
        }
        return existing;
      }
    }
    throw error;
  }
}

export async function updateContactOwner(contactId, ownerId, produto = null) {
  await accountReady(); id(contactId, 'Contato'); await activeOwner(ownerId);
  return request(`/crm/v3/objects/contacts/${id(contactId)}`, { method: 'PATCH', body: {
    properties: { hubspot_owner_id: id(ownerId), ...(produto ? { contact_produto: optionalText(produto) } : {}) },
  } });
}

export async function getFirstStageId(pipelineId) {
  await accountReady();
  const data = await request(`/crm/v3/pipelines/deals/${id(pipelineId)}/stages`);
  const stages = (data.results || []).filter(s => !s.archived).sort((a,b) => Number(a.displayOrder) - Number(b.displayOrder));
  return stages[0]?.id ? String(stages[0].id) : null;
}

async function validateStage(pipelineId, stageId) {
  const data = await request(`/crm/v3/pipelines/deals/${id(pipelineId)}/stages`);
  if (!(data.results || []).some(s => String(s.id) === String(stageId) && !s.archived)) throw hubError('Etapa não pertence ao pipeline configurado.', { blocked: true, code: 'INVALID_STAGE' });
}

async function dealContactAssociationType() {
  const data = await request('/crm/v4/associations/deals/contacts/labels');
  const types = (data.results || []).filter(t => t.category === 'HUBSPOT_DEFINED' && t.label === null);
  if (types.length !== 1) throw hubError('Não foi possível resolver a associação padrão de negócio para contato.');
  return Number(id(types[0].typeId, 'Tipo de associação'));
}

export async function createDealForContact(contactId, dealName, pipelineId, stageId = null, ownerId = null, produto = null) {
  await accountReady(); id(contactId, 'Contato'); id(pipelineId, 'Pipeline');
  const finalStage = stageId || await getFirstStageId(pipelineId);
  id(finalStage, 'Etapa'); await validateStage(pipelineId, finalStage);
  if (ownerId) await activeOwner(ownerId);
  const associationTypeId = await dealContactAssociationType();
  return request('/crm/v3/objects/deals', { method: 'POST', body: {
    properties: { dealname: optionalText(dealName), pipeline: String(pipelineId), dealstage: String(finalStage), motivo_da_perda: '',
      ...(produto ? { produto: optionalText(produto) } : {}), ...(ownerId ? { hubspot_owner_id: id(ownerId) } : {}) },
    associations: [{ to: { id: String(contactId) }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId }] }],
  } });
}

// ---------------------------------------------------------------------------
// moveDealToCloserEmContato — nome público preservado por compatibilidade.
// O destino agora depende do produto (Closer, Quinquênio OU Isenção de IR).
// ---------------------------------------------------------------------------
export async function moveDealToCloserEmContato(dealId, ownerId = null, produto = null) {
  await accountReady();
  const destination = movementDestination(produto);
  await validateStage(destination.pipeline, destination.stage);
  if (ownerId) await activeOwner(ownerId);
  const deal = await request(`/crm/v3/objects/deals/${id(dealId)}`, {
    method: 'PATCH',
    body: { properties: {
      pipeline: destination.pipeline,
      dealstage: destination.stage,
      motivo_da_perda: '',
      ...(produto ? { produto: optionalText(produto) } : {}),
      ...(ownerId ? { hubspot_owner_id: id(ownerId) } : {}),
    } },
  });
  return { deal, lastUpdatedAt: deal.properties?.hs_lastmodifieddate || null };
}

export async function syncMovementProduct(dealId, contactId, produto) {
  if (!produto) return;
  await accountReady(); const value = optionalText(produto);
  await request(`/crm/v3/objects/deals/${id(dealId)}`, { method: 'PATCH', body: { properties: { produto: value } } });
  await request(`/crm/v3/objects/contacts/${id(contactId)}`, { method: 'PATCH', body: { properties: { contact_produto: value } } });
  const deal = await getDeal(dealId), contact = await getContact(contactId, ['contact_produto']);
  if (String(deal.properties?.produto || '') !== value || String(contact.properties?.contact_produto || '') !== value) throw hubError('Produto final do card ou contato não confirmado.', { code: 'PRODUCT_CONFIRMATION_FAILED' });
}

function hoursSince(value) {
  if (!value) return null;
  const timestamp = new Date(value).getTime();
  return !Number.isFinite(timestamp) || timestamp > Date.now() ? null : (Date.now() - timestamp) / 3600000;
}
/*---------------------*/
/*REGRA TIMER DE ETAPAS*/
/*---------------------*/
function temporalCheck(deal, { bypassTimeLimit = false } = {}) {
  const required = {
    [STAGE_COLETA_DOCUMENTACAO_ID]: 0,
    [STAGE_ENTRADA_ID]: 0,
    [STAGE_EM_CONTATO_ID]: 0,
    [STAGE_ISENCAO_IR_EM_CONTATO_ID]: 0,
  };

  const currentStage = String(deal.stage ?? '');
  const requiredHours = required[currentStage];

  if (currentStage === STAGE_COLETA_DOCUMENTACAO_ID) {
    id(STAGE_COLETA_DOCUMENTACAO_ID, 'HUBSPOT_STAGE_COLETA_DOCUMENTACAO_ID');
  } else if (currentStage === STAGE_ENTRADA_ID) {
    id(STAGE_ENTRADA_ID, 'HUBSPOT_STAGE_ENTRADA_ID');
  } else if (currentStage === STAGE_EM_CONTATO_ID) {
    id(STAGE_EM_CONTATO_ID, 'HUBSPOT_STAGE_EM_CONTATO_ID');
  } else if (currentStage === STAGE_ISENCAO_IR_EM_CONTATO_ID) {
    id(STAGE_ISENCAO_IR_EM_CONTATO_ID, 'HUBSPOT_STAGE_ISENCAO_IR_EM_CONTATO_ID');
  }

  const hours = hoursSince(deal.lastModifiedDate);
  // [CORRIGIDO] Com autorização do coordenador, a data ausente/futura não
  // trava mais o caso (antes o bypass era ignorado e o caso voltava em loop).
  const allowed = requiredHours !== undefined &&
    (bypassTimeLimit || (hours !== null && hours > requiredHours));
  const reason = requiredHours === undefined ? 'Etapa não elegível para movimentação por tempo'
    : bypassTimeLimit ? 'Prazo de modificação autorizado pelo coordenador'
    : hours === null ? 'Data da última modificação ausente, inválida ou futura'
    : allowed ? `Última modificação há mais de ${requiredHours}h`
    : `Prazo de mais de ${requiredHours}h desde a última modificação ainda não atingido`;
  return { allowed, reason, requiredHours: requiredHours ?? null, hoursSinceNote: hours, lastUpdated: deal.lastModifiedDate || null };
}

async function assignmentResult(deal, extras = {}) {
  const resolvedNames = deal?.pipeline && deal?.stage
    ? await resolveDealNames(deal.pipeline, deal.stage)
    : { pipelineNome: null, stageNome: null };

  // [NOVO] Link do card localizado/criado; sem card, cai para o contato.
  const link = deal?.id
    ? hubspotRecordLink('deals', deal.id)
    : (extras.contactId ? hubspotRecordLink('contacts', extras.contactId) : null);

  return { blocked: false, dealId: deal?.id || null, pipeline: deal?.pipeline || null, stage: deal?.stage || null,
    pipelineNome: resolvedNames.pipelineNome || PIPELINE_NAMES[deal?.pipeline] || deal?.pipeline || null,
    stageNome: resolvedNames.stageNome || STAGE_NAMES[deal?.stage] || deal?.stage || null,
    lastUpdatedAt: deal?.lastModifiedDate || null, link, ...extras };
}

export async function garantirLeadNoCloser(
  contactId,
  dealName,
  ownerId = null,
  collaboratorName = '',
  produto = null,
  { bypassTemporalRestriction = false } = {},
) {
  // [NOVO] Todo retorno leva contactId (e, por consequência, o link).
  const resultado = (deal, extras = {}) => assignmentResult(deal, { contactId: String(contactId ?? ''), ...extras });
  if (!ownerId) return resultado(null, { blocked: true, ruleApplied: 'owner_missing', message: RULE_MESSAGES.owner_missing });
  await accountReady(); await activeOwner(ownerId);
  return withLocks([`contact:${id(contactId)}`], async () => {
    const destination = movementDestination(produto);

    const allDeals = await getContactDeals(contactId);

    // Bloqueia antes de qualquer criação, movimentação ou sincronização
    // se o contato possui negócio no pipeline Jurídico Auditoria de Ganho.
    const negocioJuridico = allDeals.find(
      d => String(d.pipeline) === String(PIPELINE_JURIDICO_AUDITORIA_ID)
    );

    if (negocioJuridico) {
      return resultado(negocioJuridico, {
        blocked: true,
        ruleApplied: 'contact_has_juridico_deal',
        message:
          'Movimentação bloqueada: o contato possui um negócio no pipeline ' +
          'Jurídico Auditoria de Ganho. Encaminhe o caso para validação do Juridico.',
      });
    }

    const relevantPipelines = [
      String(PIPELINE_BASE_LEADS_ID),
      String(destination.pipeline),
    ];

    const deals = allDeals.filter(d => relevantPipelines.includes(String(d.pipeline)));
    if (!relevantPipelines.includes(PIPELINE_CLOSER_ID)) {
      const closerDeals = allDeals.filter(d => String(d.pipeline) === PIPELINE_CLOSER_ID);
      const disqualifiedCloserDeals = await Promise.all(
        closerDeals.map(async d => (await isDisqualifiedStage(d)) ? d : null)
      );
      deals.push(...disqualifiedCloserDeals.filter(Boolean));
    }

    if (deals.length > 1) {
      return resultado(null, {
        blocked: true,
        ruleApplied: 'ambiguous_deals',
        message: RULE_MESSAGES.ambiguous_deals,
      });
    }

    let deal = deals[0] || null, rule;
    const dealIsDisqualified = deal &&
      String(deal.pipeline) !== PIPELINE_BASE_LEADS_ID
      ? await isDisqualifiedStage(deal)
      : false;

    if (!deal) rule = 'created_and_moved';
    else if (String(deal.pipeline) === PIPELINE_BASE_LEADS_ID) rule = 'base_to_closer';
    else if (dealIsDisqualified) rule = 'desqualificado_to_em_contato';
    else if (!deal.ownerId) rule = 'closer_without_owner';
    else if (
      String(deal.ownerId) === String(ownerId) &&
      String(deal.pipeline) === String(destination.pipeline) &&
      String(deal.stage) === String(destination.stage)
    ) {
      // O atalho "já atribuído" só vale quando responsável, pipeline e etapa
      // já estão corretos. Ter o responsável preenchido não impede a correção
      // de uma etapa permitida diferente da etapa de destino.
      try {
        await updateContactOwner(contactId, ownerId, produto);
        await syncMovementProduct(deal.id, contactId, produto);
        return resultado(mapDeal(await getDeal(deal.id)), {
          alreadyAssigned: true,
          ruleApplied: 'already_assigned',
          message: RULE_MESSAGES.already_assigned,
        });
      } catch (error) {
        error.partialResult = { dealId: deal.id, contactId: String(contactId), produto };
        error.requiresReconciliation = true; error.retryable = false; throw error;
      }
    } else if (String(deal.ownerId) === String(ownerId) &&
      String(deal.pipeline) !== String(destination.pipeline)) {
      // Preserva o roteamento por produto já existente.
      rule = 'product_pipeline_routing';
    } else {
      // Cards com responsável — inclusive o mesmo responsável de destino —
      // passam pela mesma validação de etapa antes da movimentação.
      const check = temporalCheck(deal, { bypassTimeLimit: bypassTemporalRestriction });
      if (!check.allowed) {
        const stageNotEligible = check.requiredHours === null;
        const stageName = stageNotEligible
          ? (await resolveDealNames(deal.pipeline, deal.stage)).stageNome || String(deal.stage || 'desconhecida')
          : null;
        return resultado(deal, {
          blocked: true,
          requiresCoordinator: !stageNotEligible,
          ruleApplied: stageNotEligible ? 'stage_not_eligible' : 'owned_by_another_recent_activity',
          message: stageNotEligible
            ? `Movimentação bloqueada: o card está na etapa "${stageName}", que não é permitida para movimentação por tempo.`
            : `${RULE_MESSAGES.owned_by_another_recent_activity} ${check.reason}.`,
          requiredHours: check.requiredHours,
          hoursSinceNote: check.hoursSinceNote,
          notesLastUpdated: check.lastUpdated,
        });
      }
      rule = String(deal.ownerId) === String(ownerId)
        ? 'already_assigned_stage_moved'
        : bypassTemporalRestriction
          ? 'reassigned_by_coordinator_validation'
          : 'reassigned_by_last_modified_date';
    }

    const previousContact = await getContact(contactId, ['hubspot_owner_id']);
    let writeAttempted = false, createdDealId = null;
    try {
      if (deal) {
        const fresh = mapDeal(await getDeal(deal.id));
        if (['pipeline','stage','ownerId','lastModifiedDate'].some(k => String(fresh[k] || '') !== String(deal[k] || '')))
          throw hubError('Card mudou durante a validação.', { blocked: true, code: 'CONTEXT_CHANGED' });
      } else {
        writeAttempted = true;
        const created = await createDealForContact(contactId, dealName, PIPELINE_BASE_LEADS_ID, null, ownerId, produto);
        createdDealId = String(created.id); deal = mapDeal(created);
      }
      writeAttempted = true;
      await moveDealToCloserEmContato(deal.id, ownerId, produto);
      await updateContactOwner(contactId, ownerId, produto);
      await syncMovementProduct(deal.id, contactId, produto);
      const confirmedDeal = mapDeal(await getDeal(deal.id));
      const confirmedContact = await getContact(contactId, ['hubspot_owner_id']);
      if (String(confirmedDeal.ownerId) !== String(ownerId) ||
          String(confirmedDeal.pipeline) !== String(destination.pipeline) ||
          String(confirmedDeal.stage) !== String(destination.stage) ||
          String(confirmedContact.properties?.hubspot_owner_id) !== String(ownerId)) {
        throw hubError('Atribuição final não confirmada.', { code: 'CONFIRMATION_FAILED' });
      }
      return resultado(confirmedDeal, { ruleApplied: rule, message: movementMessage(rule, destination) });
    } catch (error) {
      if (writeAttempted) {
        error.partialResult = {
          dealId: deal?.id || null, createdDealId, contactId: String(contactId),
          previousContactOwnerId: previousContact.properties?.hubspot_owner_id || '',
          writeAttempted: true, produto,
          link: hubspotRecordLink('deals', createdDealId || deal?.id) || hubspotRecordLink('contacts', contactId),
        };
        error.requiresReconciliation = true; error.retryable = false;
      }
      throw error;
    }
  });
}

export async function verificarPipelineBaseELevio(contactId) {
  const deal = await findDealInBaseLeads(contactId);
  return { noPipelineBase: Boolean(deal), noFaseEnvio: false, pipeline: deal?.pipeline || null, stage: deal?.stage || null };
}

export async function isContactInPipeline(contactId, pipelineId) {
  return (await getContactDeals(contactId)).some(d => String(d.pipeline) === String(pipelineId));
}

export async function findDealInBaseLeads(contactId) {
  const matches = (await getContactDeals(contactId)).filter(d => String(d.pipeline) === PIPELINE_BASE_LEADS_ID);
  if (matches.length > 1) throw hubError('Mais de um card na Base de Leads.', { blocked: true });
  return matches[0] || null;
}

export async function validateFinalAssignment(contactId, expectedOwnerId, expectedDealId = null, options = {}) {
  await accountReady(); id(expectedOwnerId, 'Proprietário esperado');
  const deals = await getContactDeals(contactId);
  const target = expectedDealId ? deals.find(d => d.id === String(expectedDealId)) : deals.length === 1 ? deals[0] : null;
  if (!target) return { ok: false, error: expectedDealId ? 'Card esperado não associado ao contato.' : 'Card ausente ou ambíguo.', resolvedBy: null };
  const contact = await getContact(contactId, ['hubspot_owner_id']);
  const contactOwnerId = contact.properties?.hubspot_owner_id || '';
  const destination = movementDestination(options.produto);
  const expectedPipeline = String(options.expectedPipeline || destination.pipeline);
  const expectedStage = options.expectedStage === null
    ? null
    : String(options.expectedStage || destination.stage);
  const ok = String(target.ownerId) === String(expectedOwnerId) &&
    String(contactOwnerId) === String(expectedOwnerId) &&
    String(target.pipeline) === expectedPipeline &&
    (expectedStage === null || String(target.stage) === expectedStage);

  const { pipelineNome, stageNome } = await resolveDealNames(target.pipeline, target.stage);
  const enrichedAssociatedDeals = await enrichDealsWithNames(deals);

  return {
    ok,
    resolvedBy: expectedDealId ? 'expected_deal_id' : 'unique_associated_deal',
    contactOwnerId,
    deal: { ...target, pipelineNome, stageNome },
    lastUpdatedAt: target.lastModifiedDate,
    details: {
      dealPipeline: target.pipeline,
      dealPipelineNome: pipelineNome,
      dealStage: target.stage,
      dealStageNome: stageNome,
      dealOwnerId: target.ownerId,
      contactOwnerId,
      associatedDeals: enrichedAssociatedDeals,
    },
  };
}

export async function getDealMovementContext(dealId, portalId) {
  id(dealId, 'Card');
  if (String(portalId) !== id(HUBSPOT_PORTAL_ID, 'HUBSPOT_PORTAL_ID')) throw hubError('Link pertence a outra conta.', { blocked: true });
  await accountReady(); const deal = mapDeal(await getDeal(dealId));
  if (!isAllowedMovementPipeline(deal.pipeline)) {
    // [ISENÇÃO IR] Mensagem atualizada para incluir o pipeline novo.
    throw hubError('Link Hub permitido somente na Base de Leads, no Closer, em Quinquenio/concomitante e em Isenção de IR Aposentadoria.', {
      blocked: true,
      code: 'PIPELINE_NOT_ALLOWED',
    });
  }
  const { pipelineNome, stageNome } = await resolveDealNames(deal.pipeline, deal.stage);
  return {
    dealId: deal.id,
    dealName: deal.dealName || '',
    pipeline: String(deal.pipeline),
    pipelineNome,
    stage: String(deal.stage || ''),
    stageNome,
    ownerId: String(deal.ownerId || ''),
    lastModifiedDate: deal.lastModifiedDate,
  };
}

export async function moveJuridicoSupportDeal(dealId) {
  id(dealId, 'Card');
  await accountReady();

  return withLocks([`deal:${dealId}`], async () => {
    let currentDeal = mapDeal(await getDeal(dealId));
    let currentNames = await resolveDealNames(currentDeal.pipeline, currentDeal.stage);
    const isAllowedStage = (deal, names) => {
      const stage = normalizeStageName(names.stageNome || deal.stage);
      return stage === 'venda perdida' ||
        (String(deal.pipeline) === PIPELINE_CLOSER_ID &&
          ['pendencia', 'desqualificado'].includes(stage)) ||
        (String(deal.pipeline) === PIPELINE_JURIDICO_AUDITORIA_ID &&
          stage === 'analise de prontuario');
    };

    if (!isAllowedStage(currentDeal, currentNames)) {
      return {
        blocked: true,
        status: 'bloqueado',
        etapabloqueada: currentNames.stageNome || String(currentDeal.stage || 'desconhecida'),
        pipeline: currentNames.pipelineNome || String(currentDeal.pipeline || 'desconhecido'),
      };
    }

    const pipeline = await request(
      `/crm/v3/pipelines/deals/${id(PIPELINE_JURIDICO_AUDITORIA_ID)}`,
    );
    const targetStages = (pipeline.stages || []).filter(stage =>
      !stage.archived && normalizeStageName(stage.label) === 'analise documental'
    );
    if (targetStages.length !== 1) {
      throw hubError(
        targetStages.length
          ? 'Há mais de uma etapa "Análise documental" no pipeline jurídico.'
          : 'Etapa "Análise documental" não encontrada no pipeline jurídico.',
        { code: 'JURIDICO_DESTINATION_STAGE_INVALID' },
      );
    }

    const latestDeal = mapDeal(await getDeal(dealId));
    if (String(latestDeal.pipeline) !== String(currentDeal.pipeline) ||
        String(latestDeal.stage) !== String(currentDeal.stage)) {
      const latestNames = await resolveDealNames(latestDeal.pipeline, latestDeal.stage);
      if (!isAllowedStage(latestDeal, latestNames)) {
        return {
          blocked: true,
          status: 'bloqueado',
          etapabloqueada: latestNames.stageNome || String(latestDeal.stage || 'desconhecida'),
          pipeline: latestNames.pipelineNome || String(latestDeal.pipeline || 'desconhecido'),
        };
      }
      currentDeal = latestDeal;
      currentNames = latestNames;
    }

    await request(`/crm/v3/objects/deals/${id(dealId)}`, {
      method: 'PATCH',
      body: {
        properties: {
          pipeline: PIPELINE_JURIDICO_AUDITORIA_ID,
          dealstage: String(targetStages[0].id),
          closedate: "",
          [PROP_GANHO_DATE]: "",
          [PROP_APROVACAO_JURIDICA]: "",
          motivo_da_perda: "",
        },
      },
    });

    const updatedDeal = mapDeal(await getDeal(dealId));
    if (String(updatedDeal.pipeline) !== PIPELINE_JURIDICO_AUDITORIA_ID ||
        String(updatedDeal.stage) !== String(targetStages[0].id)) {
      throw hubError('A etapa final do card não foi confirmada no HubSpot.', {
        code: 'JURIDICO_MOVEMENT_CONFIRMATION_FAILED',
      });
    }
    if (updatedDeal.closeDate) {
      throw hubError('A movimentação foi feita, mas a data de ganho não foi limpa no HubSpot.', {
        code: 'JURIDICO_CLOSE_DATE_CLEAR_FAILED',
      });
    }
    if (updatedDeal.gainDate) {
      throw hubError('A movimentação foi feita, mas o campo Data do ganho não foi limpo no HubSpot.', {
        code: 'JURIDICO_GAIN_DATE_CLEAR_FAILED',
      });
    }
    if (updatedDeal.legalApproval) {
      throw hubError('A movimentação foi feita, mas o campo Aprovado pelo Jurídico não foi limpo no HubSpot.', {
        code: 'JURIDICO_APPROVAL_CLEAR_FAILED',
      });
    }
    if (updatedDeal.motivoDaPerda) {
      throw hubError('A movimentação foi feita, mas o motivo da perda não foi limpo no HubSpot.', {
        code: 'JURIDICO_LOSS_REASON_CLEAR_FAILED',
      });
    }

    const updatedNames = await resolveDealNames(updatedDeal.pipeline, updatedDeal.stage);
    return {
      blocked: false,
      dealId: String(dealId),
      previousStage: currentNames.stageNome || String(currentDeal.stage),
      previousPipeline: currentNames.pipelineNome || String(currentDeal.pipeline),
      stage: updatedNames.stageNome || String(updatedDeal.stage),
      pipeline: updatedNames.pipelineNome || String(updatedDeal.pipeline),
    };
  });
}

function assertContext(expected, actual) {
  if (!expected || ['ownerId','pipeline','stage'].some(k => !Object.prototype.hasOwnProperty.call(expected, k))) throw hubError('Contexto validado de origem é obrigatório.', { blocked: true, code: 'EXPECTED_CONTEXT_REQUIRED' });
  if ((expected.dealId !== undefined && String(expected.dealId) !== actual.dealId) ||
      ['ownerId','pipeline','stage'].some(k => String(expected[k] || '') !== String(actual[k] || '')) ||
      (expected.lastModifiedDate !== undefined && String(expected.lastModifiedDate || '') !== String(actual.lastModifiedDate || ''))) {
    throw hubError('Card mudou após a validação. Revalide a autorização antes de executar.', { blocked: true, code: 'CONTEXT_CHANGED' });
  }
}

// Implementação comum mantém as regras específicas de cada fluxo.
async function reassignWithContext(dealId, ownerId, portalId, expectedCurrentContext, { linkHub = false, produto = null } = {}) {
  id(dealId, 'Card'); id(ownerId, 'Proprietário destino');
  return withLocks([`deal:${dealId}`], async () => {
    const initial = await getDealMovementContext(dealId, portalId);
    assertContext(expectedCurrentContext, initial); await activeOwner(ownerId);
    const contactIds = await associationIds('deals', dealId, 'contacts');
    if (contactIds.length !== 1) throw hubError(contactIds.length ? 'Card associado a múltiplos contatos; defina o contato principal antes de reatribuir.' : 'Card sem contato associado.', { blocked: true, code: 'CONTACT_ASSOCIATION_NOT_UNIQUE' });
    const contactId = contactIds[0];
    return withLocks([`contact:${contactId}`], async () => {
      const linkedDeals = await associationIds('contacts', contactId, 'deals');
      if (linkedDeals.length !== 1 || linkedDeals[0] !== String(dealId)) throw hubError('Contato compartilhado com outros cards. Movimentação requer revisão.', { blocked: true, code: 'SHARED_CONTACT' });
      const previousContact = await getContact(contactId, ['hubspot_owner_id']);
      const previousContactOwners = [{ contactId, ownerId: String(previousContact.properties?.hubspot_owner_id || '') }];
      const context = await getDealMovementContext(dealId, portalId);
      assertContext(expectedCurrentContext, context); assertContext(initial, context);

      const reactivationStage = linkHub && await isDisqualifiedStage(context)
        ? reactivationStageForPipeline(context.pipeline)
        : null;
      const reativarDesqualificado = Boolean(reactivationStage);
      const movedFromBaseLeads =
        linkHub && String(context.pipeline) === PIPELINE_BASE_LEADS_ID;
      const assignmentDestination = movedFromBaseLeads ? movementDestination(produto) : null;
      const allowedStageDestination = linkHub && !movedFromBaseLeads && !reativarDesqualificado
        ? reactivationStageForPipeline(context.pipeline)
        : null;
      const allowedStageCheck = allowedStageDestination
        ? temporalCheck(context, { bypassTimeLimit: true })
        : null;
      const movedFromAllowedStage = Boolean(
        allowedStageDestination &&
        allowedStageCheck?.allowed &&
        String(context.stage) !== String(allowedStageDestination)
      );
      const expectedPipeline = assignmentDestination
        ? String(assignmentDestination.pipeline)
        : context.pipeline;
      const expectedStage = assignmentDestination
        ? String(assignmentDestination.stage)
        : reativarDesqualificado
          ? reactivationStage
          : movedFromAllowedStage
            ? String(allowedStageDestination)
            : context.stage;
      if (movedFromBaseLeads || reativarDesqualificado || movedFromAllowedStage) {
        await validateStage(expectedPipeline, expectedStage);
      }

      if (!linkHub) {
        const latest = await associationIds('deals', dealId, 'contacts');
        if (latest.length !== 1 || latest[0] !== contactId) throw hubError('Associação mudou durante a validação.', { blocked: true });
      }
      const attemptedContactIds = [], completedContactIds = [];
      let dealWriteAttempted = false, dealUpdated = false;
      try {
        dealWriteAttempted = true;
        const dealProperties = { hubspot_owner_id: String(ownerId) };
        if (movedFromBaseLeads) {
          dealProperties.pipeline = expectedPipeline;
          dealProperties.dealstage = expectedStage;
          dealProperties.motivo_da_perda = '';
        } else if (reativarDesqualificado) {
          dealProperties.dealstage = expectedStage;
          dealProperties.motivo_da_perda = '';
        } else if (movedFromAllowedStage) {
          // Link Hub também corrige a etapa quando o card já tem responsável.
          dealProperties.dealstage = expectedStage;
        }
        await request(`/crm/v3/objects/deals/${dealId}`, { method: 'PATCH', body: { properties: {
          ...dealProperties,
        } } });
        dealUpdated = true; attemptedContactIds.push(contactId);
        await updateContactOwner(contactId, ownerId);
        const contact = await getContact(contactId, ['hubspot_owner_id']);
        if (String(contact.properties?.hubspot_owner_id || '') !== String(ownerId)) throw hubError('Proprietário do contato não confirmado.');
        completedContactIds.push(contactId);
        const finalContext = await getDealMovementContext(dealId, portalId);
        if (finalContext.ownerId !== String(ownerId)) throw hubError('Proprietário final divergente.', { code: 'CONFIRMATION_FAILED' });
        if (finalContext.pipeline !== expectedPipeline || finalContext.stage !== expectedStage) {
          throw hubError(
            reativarDesqualificado ? 'Etapa final divergente após reativação.'
              : 'Pipeline/etapa alterados indevidamente.',
            { code: 'CONFIRMATION_FAILED' }
          );
        }
        const finalContacts = await associationIds('deals', dealId, 'contacts');
        if (finalContacts.length !== 1 || finalContacts[0] !== contactId) throw hubError('Associação final divergente.');

        // Resolve nomes do estado anterior e do estado atual (cache em memória).
        const { pipelineNome: previousPipelineNome, stageNome: previousStageNome } =
          await resolveDealNames(context.pipeline, context.stage);

        return {
          dealId: String(dealId),
          dealName: finalContext.dealName,
          link: hubspotRecordLink('deals', dealId),

          // Estado atual após a alteração.
          pipeline: finalContext.pipeline,
          pipelineNome: finalContext.pipelineNome,
          stage: finalContext.stage,
          stageNome: finalContext.stageNome,

          // Localização anterior (para UI mostrar "antes → depois")
          previousDealOwnerId: context.ownerId,
          previousPipeline: context.pipeline,
          previousPipelineNome,
          previousStage: context.stage,
          previousStageNome,

          previousContactOwners,
          contactIds,
          lastUpdatedAt: finalContext.lastModifiedDate,
          ...(linkHub ? {
            movedFromBaseLeads,
            reactivatedFromDisqualified: reativarDesqualificado,
            movedFromAllowedStage,
            ownerOnly: !movedFromBaseLeads && !reativarDesqualificado && !movedFromAllowedStage,
            produto: produto || null,
          } : {}),
        };
      } catch (error) {
        error.partialResult = { dealId: String(dealId), dealWriteAttempted, dealUpdated, dealOutcomeUnknown: Boolean(error.outcomeUnknown && !dealUpdated),
          attemptedContactIds, completedContactIds, unconfirmedContactIds: contactIds.filter(v => !completedContactIds.includes(v)),
          notAttemptedContactIds: contactIds.filter(v => !attemptedContactIds.includes(v)), previousDealOwnerId: context.ownerId,
          previousContactOwners, expectedDestinationOwnerId: String(ownerId), previousPipeline: context.pipeline, previousStage: context.stage,
          ...(linkHub ? { produto: produto || null } : {}) };
        error.requiresReconciliation = dealWriteAttempted; error.retryable = false; throw error;
      }
    });
  });
}

export async function reassignDealForLinkHubMovement(dealId, ownerId, portalId, expectedCurrentContext, produto = null) {
  return reassignWithContext(dealId, ownerId, portalId, expectedCurrentContext, { linkHub: true, produto });
}

export async function reassignDealAndContactsOwner(dealId, ownerId, portalId, expectedCurrentContext) {
  return reassignWithContext(dealId, ownerId, portalId, expectedCurrentContext);
}