// client/src/pages/Suporte.tsx
import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { Redirect } from "wouter";
import DashboardLayout from "@/components/DashboardLayout";
import {
  Send,
  Search,
  ClipboardList,
  ChartNoAxesCombined,
  X,
  Download,
  Eye,
  Loader2,
  CheckCircle,
  Clock,
  AlertCircle,
  AlertTriangle,
  FileText,
  Edit2,
  Save,
  Upload,
  Paperclip,
  Ban,
  RotateCcw,
  RefreshCw,
  ArrowRightLeft,
  UserPlus,
  Users,
  ExternalLink,
  Lock,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/lib/dataStore";
import { useAccessControl } from "@/hooks/useAccessControl";
import { API_BASE } from "@/lib/api";
import {
  getAccessLevel as resolveAccessLevel,
  getEffectiveAccessLevel,
  LEVELS,
} from "@/lib/accessControl";

const HISTORY_REFRESH_INTERVAL_MS = 60_000;

// ---------------------- safeJson ----------------------
async function safeJson(res: Response): Promise<any> {
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const rawText = await res.text();

  if (!rawText) {
    if (!res.ok) throw new Error(`Servidor retornou ${res.status} (resposta vazia)`);
    return {};
  }
  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(rawText);
    } catch {
      throw new Error(`JSON inválido (${res.status}): ${rawText.slice(0, 200)}`);
    }
  }
  const preview = rawText
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);

  throw new Error(
    `Servidor retornou ${res.status} (${contentType || "sem content-type"}). ` +
      `Não é JSON. Preview: "${preview || "resposta vazia"}"`,
  );
}

// ---------------------- Tipos ----------------------
type ReportStatus =
  | "ENVIADO"
  | "SUSPEITO"
  | "CONCLUÍDO"
  | "ERRO"
  | "BLOQUEADO"
  | "REVISÃO"
  | "ANALISE"
  | "CANCELADO";

interface MovementItem {
  id: string;
  id_ticket_movimentacao: number;
  timestamp: string;
  cliente: string;
  nome_cliente_informado: string;
  sobrenome_cliente_informado: string;
  email: string;
  telefone: string;
  cpf: string;
  origem: string;
  equipe: string;
  assessor: string;
  status:
    | "pendente"
    | "processando"
    | "concluido"
    | "suporte"
    | "aviso"
    | "erro"
    | "coordenador"
    | "bloqueado";
  resultado: string;
  usuario: string;
  atualizadoEm: string;
  observacao_sales_ops?: string;
  produto?: string | null;
  link?: string | null;
  hubspot?: {
    contactId?: string;
    existe?: boolean;
    pipeline?: string;
    stage?: string;
    status?: string;
    erro?: boolean;
    mensagem?: string;
  };
}

interface ReportItem {
  id: string;
  id_ticket_suporte: number;
  data: string;
  titulo: string;
  assunto: string;
  descricao: string;
  descricaoResumida: string;
  solicitante: string;
  equipe: string;
  status: ReportStatus;
  observacao_sales_ops: string;
  ultimaAtualizacao: string;
  revisoesSolicitadas: number;
}

interface TicketMovimentacao {
  id_ticket_movimentacao: number;
  crm_origem: string;
  crm_lead_id?: string | null;
  tipo_solicitacao: string;
  nome_cliente_informado: string;
  sobrenome_cliente_informado: string;
  email_cliente_informado: string;
  telefone_cliente_informado: string;
  cpf_cliente_informado: string;
  origem_cliente_informada: string;
  colaborador_origem_nome: string;
  equipe_origem_nome: string;
  colaborador_destino_nome: string;
  equipe_destino_nome: string;
  status_mapeamento: string;
  observacao_sales_ops?: string;
  motivo_solicitacao?: string;
  criado_em: string;
  produto?: string | null;
  link?: string | null;
  ruleApplied?: string | null;
  isJuridicoBlocked?: boolean;
  unidade_id?: number | null;
}

interface JuridicoMovementHistoryItem {
  ticketId: number | string;
  dealId: string | null;
  link: string | null;
  safeLink: string | null;
  status: string;
  ticketStatus: string;
  etapabloqueada: string | null;
  message: string;
  createdAt: string;
  solicitanteNome?: string | null;
  solicitanteEmail?: string | null;
}

interface TicketSuporte {
  id_ticket_suporte: number;
  assunto: string;
  titulo: string;
  descricao: string;
  solicitante_nome: string;
  equipe_nome: string;
  status: string;
  observacao_sales_ops?: string;
  criado_em: string;
  solicitante_email?: string;
  categoria?: string;
  prioridade?: string;
  atualizado_em?: string | null;
  concluido_em?: string | null;
  arquivos?: AnexoReporte[];
}

interface AnexoReporte {
  nome: string;
  arquivo?: string | null;
  url?: string | null;
  tipo?: string | null;
  tamanho?: number | null;
}

interface ProdutoConfig {
  default: string;
  options: string[];
  allowChange: boolean;
}

interface EscopoSuporte {
  usuario: {
    cargo: string;
    equipe: string;
    unidadeId: number | null;
    unidadeNome: string | null;
    isAdmin: boolean;
    aplicarFiltroUnidade: boolean;
    supervisorTravado?: boolean;
    equipesReservadasOcultas?: boolean;
  };
  equipes: string[];
  assessores: Array<{
    id: string;
    nome: string;
    email: string;
    cargo: string;
    status: string;
    equipeNome: string;
    unidadeId: number | null;
  }>;
  produtos?: {
    default: string;
    porEquipe: Record<string, ProdutoConfig>;
  };
}

// ---------------------- Helpers ----------------------
const formatPhoneInput = (phone: string): string => {
  let numbers = phone.replace(/\D/g, "");
  if (numbers.startsWith("55") && numbers.length >= 12) numbers = numbers.slice(2);
  numbers = numbers.slice(0, 11);
  if (numbers.length <= 2) return numbers;
  if (numbers.length <= 6) return `(${numbers.slice(0, 2)}) ${numbers.slice(2)}`;
  if (numbers.length <= 10) return `(${numbers.slice(0, 2)}) ${numbers.slice(2, 6)}-${numbers.slice(6)}`;
  return `(${numbers.slice(0, 2)}) ${numbers.slice(2, 7)}-${numbers.slice(7)}`;
};

const isValidBrazilianPhone = (phone: string): boolean => {
  const digits = phone.replace(/\D/g, "");
  if (digits.length !== 10 && digits.length !== 11) return false;
  const ddd = digits.slice(0, 2);
  const number = digits.slice(2);
  const dddNum = parseInt(ddd, 10);
  if (isNaN(dddNum) || dddNum < 11 || dddNum > 99) return false;
  if (number.length !== 8 && number.length !== 9) return false;
  return true;
};

const formatCPF = (cpf: string): string => {
  const numbers = cpf.replace(/\D/g, "");
  if (numbers.length <= 3) return numbers;
  if (numbers.length <= 6) return `${numbers.slice(0, 3)}.${numbers.slice(3)}`;
  if (numbers.length <= 9) return `${numbers.slice(0, 3)}.${numbers.slice(3, 6)}.${numbers.slice(6)}`;
  return `${numbers.slice(0, 3)}.${numbers.slice(3, 6)}.${numbers.slice(6, 9)}-${numbers.slice(9, 11)}`;
};

const normalize = (str: string): string => (str || "").trim().toLowerCase();

const normalizeKey = (str: string): string =>
  String(str || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ");

const normalizeStatus = (value: unknown): string =>
  String(value ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

const STATUS_BLOQUEIAM_EDICAO_DADOS = new Set([
  "concluido",
  "bloqueado",
  "suporte",
  "coordenador",
]);

const STATUS_REPORTE_BLOQUEIA_EDICAO = new Set([
  "concluido",
  "bloqueado",
  "cancelado",
]);

// Status em que a aba Movimentar permite reprocessar (mesmo conjunto do SalesOps)
const STATUS_REPROCESSAVEIS = new Set(["erro", "bloqueado", "aviso", "suporte", "fora_pipeline"]);

function getSupportAccessLevel(user?: any): number {
  if (!user) return LEVELS.NONE;
  const level = getEffectiveAccessLevel(user);
  return level === LEVELS.NONE && normalize(user.cargo || "").startsWith("supervisor")
    ? LEVELS.SUPERVISAO
    : level;
}

function isJuridicoCoordinator(user?: any): boolean {
  const cargo = String(user?.cargo || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  return cargo === "coordenador juridico";
}

const isWithinDateRange = (dateISO: string, startDate?: string, endDate?: string): boolean => {
  if (!startDate && !endDate) return true;
  const dateStr = new Date(dateISO).toISOString().slice(0, 10);
  if (startDate && dateStr < startDate) return false;
  if (endDate && dateStr > endDate) return false;
  return true;
};

const getTodayString = (): string => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const getStatusInfo = (status: string) => {
  const map: Record<string, { label: string; icon: React.ReactElement; className: string }> = {
    pendente: { label: "Pendente", icon: <Clock className="w-3 h-3" />, className: "bg-gray-100 text-gray-600" },
    processando: { label: "Processando", icon: <Loader2 className="w-3 h-3 animate-spin" />, className: "bg-blue-50 text-blue-700" },
    concluido: { label: "Concluído", icon: <CheckCircle className="w-3 h-3" />, className: "bg-green-50 text-green-700" },
    suporte: { label: "Suporte", icon: <AlertCircle className="w-3 h-3" />, className: "bg-orange-50 text-orange-700" },
    aviso: { label: "Aviso", icon: <AlertTriangle className="w-3 h-3" />, className: "bg-yellow-50 text-yellow-700" },
    erro: { label: "Erro", icon: <AlertCircle className="w-3 h-3" />, className: "bg-red-50 text-red-700" },
    no_pipeline: { label: "No Pipeline", icon: <CheckCircle className="w-3 h-3" />, className: "bg-green-50 text-green-700" },
    fora_pipeline: { label: "Fora do Pipeline", icon: <AlertTriangle className="w-3 h-3" />, className: "bg-yellow-50 text-yellow-700" },
    bloqueado: { label: "Bloqueado", icon: <Ban className="w-3 h-3" />, className: "bg-red-100 text-red-800" },
    coordenador: { label: "Coordenador", icon: <AlertCircle className="w-3 h-3" />, className: "bg-purple-50 text-purple-700" },
    ENVIADO: { label: "Enviado", icon: <Send className="w-3 h-3" />, className: "bg-blue-50 text-blue-700" },
    SUSPEITO: { label: "Suspeito", icon: <AlertTriangle className="w-3 h-3" />, className: "bg-yellow-50 text-yellow-700" },
    CONCLUÍDO: { label: "Concluído", icon: <CheckCircle className="w-3 h-3" />, className: "bg-green-50 text-green-700" },
    ERRO: { label: "Erro", icon: <AlertCircle className="w-3 h-3" />, className: "bg-red-50 text-red-700" },
    BLOQUEADO: { label: "Bloqueado", icon: <X className="w-3 h-3" />, className: "bg-red-100 text-red-800" },
    COORDENADOR: { label: "Coordenador", icon: <AlertCircle className="w-3 h-3" />, className: "bg-purple-50 text-purple-700" },
    ANALISE: { label: "Análise", icon: <Eye className="w-3 h-3" />, className: "bg-purple-50 text-purple-700" },
    REVISÃO: { label: "Revisão", icon: <Eye className="w-3 h-3" />, className: "bg-purple-50 text-purple-700" },
    CANCELADO: { label: "Cancelado", icon: <Ban className="w-3 h-3" />, className: "bg-gray-100 text-gray-500" },
  };
  return map[status] || { label: status, icon: <FileText className="w-3 h-3" />, className: "bg-gray-100 text-gray-600" };
};

const MOVIMENTACOES_STATUS_COLUMNS = [
  "pendente",
  "processando",
  "suporte",
  "aviso",
  "coordenador",
  "bloqueado",
  "erro",
  "fora_pipeline",
  "no_pipeline",
  "concluido",
];

const MOVIMENTACOES_STATUS_COLUMNS_VISIVEIS = [
  "aviso",
  "suporte",
  "coordenador",
  "bloqueado",
  "concluido",
];

const COORDENADOR_STATUS_COLUMNS = ["coordenador", "bloqueado", "concluido"];

// [CORRIGIDO] Leitura única da observação/retorno de um caso.
// `observacao_sales_ops` pode ser JSON (metadados do worker) ou texto legado.
// Ordem: observação gravada → mensagem do HubSpot → motivo do erro → último
// erro do worker. Textos com `${...}` não preenchidos são ignorados.
const TEMPLATE_NAO_PREENCHIDO = /\$\{[^}]*\}/;
function textoValido(valor: unknown): valor is string {
  return typeof valor === "string" && valor.trim() !== "" && !TEMPLATE_NAO_PREENCHIDO.test(valor);
}
function extrairObservacaoCaso(raw?: string | null): string {
  if (!raw) return "";
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return textoValido(raw) ? raw.trim() : "";
  }
  if (!parsed || typeof parsed !== "object") return textoValido(raw) ? raw.trim() : "";
  const candidatos = [
    parsed.observacao,
    parsed.hubspot?.mensagem,
    parsed.hubspot?.message,
    parsed.erro_motivo,
    parsed._worker?.ultimo_erro,
  ];
  const encontrado = candidatos.find(textoValido);
  return encontrado ? encontrado.trim() : "";
}

// [NOVO] Link clicável do caso localizado/criado na HubSpot.
// `/record/0-1/` = contato; qualquer outro = card (negócio).
function LinkHubSpotCaso({ link, compacto = false }: { link?: string | null; compacto?: boolean }) {
  if (!link) return null;
  const ehContato = link.includes("/record/0-1/");
  return (
    <a
      href={link}
      target="_blank"
      rel="noopener noreferrer"
      draggable={false}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      className={cn(
        "inline-flex items-center gap-1 rounded-md font-medium text-[#2F6FED] hover:underline",
        compacto ? "text-xs mt-1.5" : "text-xs mt-1",
      )}
      title={ehContato ? "Abrir contato na HubSpot" : "Abrir card na HubSpot"}
    >
      <ExternalLink className="w-3 h-3" />
      {ehContato ? "Ver contato na HubSpot" : "Ver card na HubSpot"}
    </a>
  );
}

const EXCLUDED_TEAMS = [
  'Coordenacao Closer', 'Departamento Backoffice', 'Diretoria','Departamento Marketing','Departamento Comercial',
  'Equipe Erika', 'Equipe Leonardo', 'Equipe Leticia', 'Equipe Michael','Equipe Erica',
  'Equipe Thales', 'Equipe Yuri', 'Equipe Rodolfo','Equipe Jennifer','Equipe Natalia','Equipe Maria Eduarda',
  'Equipe Reciclagem','','Equipe','Equipe Camila','Sales Ops','Equipe Elizandra','Equipe Bruno Abreu',
  'Equipe Lucas Magno','Equipe SP1','Equipe Marcia','Equipe Lucilene','backoffice','Equipe Debora','Equipe Curitiba',
  'Equipe Gabriela Toledo','Equipe SP01', 'Equipe Adriele','Equipe Elizandra', 'Equipe Debora', 'Equipe Toledo'
];

const UNIDADES_TRAVADAS_EQUIPE = [2, 3, 4, 5];
const EQUIPES_TRAVADAS_DESTINO = ["equipe tatiane", "equipe leticia mathias"];

function isEquipeTravadaDestino(nome: string): boolean {
  const n = normalizeKey(nome);
  return EQUIPES_TRAVADAS_DESTINO.includes(n);
}

const isExcludedTeam = (teamName: string): boolean => {
  if (!teamName) return false;
  const n = teamName.trim().toLowerCase();
  return EXCLUDED_TEAMS.some((t) => t.trim().toLowerCase() === n);
};

const PRODUCT = Object.freeze({
  QUINQUENIO: "quinquenio",
  AUXILIO_ACIDENTE: "auxilio_acidente",
  FATOR_K: "Fator K",
  CONCOMITANTE: "Concomitante",
  BPC_LOAS: "BPC/LOAS",
  ISENCAO_IR: "Isenção de IR Aposentadoria",
});

const PRODUCT_LABELS: Record<string, string> = {
  [PRODUCT.QUINQUENIO]: "Quinquenio",
  [PRODUCT.AUXILIO_ACIDENTE]: "Auxilio Acidente",
  [PRODUCT.FATOR_K]: "Fator K",
  [PRODUCT.CONCOMITANTE]: "Concomitante",
  [PRODUCT.BPC_LOAS]: "BPC/LOAS",
  [PRODUCT.ISENCAO_IR]: "Isenção de IR Aposentadoria",
};

function maskProduct(value?: string | null): string {
  if (!value) return "";
  const key = String(value);
  if (PRODUCT_LABELS[key]) return PRODUCT_LABELS[key];
  return key.split(/[_\s]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

const FALLBACK_PRODUTO_DEFAULT = PRODUCT.AUXILIO_ACIDENTE;

const FALLBACK_PRODUTOS_POR_EQUIPE: Record<string, ProdutoConfig> = {
  [normalizeKey("Equipe Tatiane")]: {
    default: PRODUCT.QUINQUENIO,
    options: [PRODUCT.QUINQUENIO, PRODUCT.CONCOMITANTE],
    allowChange: true,
  },
  [normalizeKey("Equipe Leticia Mathias")]: {
    default: PRODUCT.ISENCAO_IR,
    options: [PRODUCT.ISENCAO_IR],
    allowChange: true,
  },
};

function findProdutoConfig(mapa: Record<string, ProdutoConfig> | undefined, equipe: string): ProdutoConfig | null {
  if (!equipe) return null;
  const key = normalizeKey(equipe);
  if (mapa) {
    for (const [k, v] of Object.entries(mapa)) {
      if (normalizeKey(k) === key) {
        return {
          default: v.default,
          options: Array.isArray(v.options) ? [...v.options] : [v.default],
          allowChange: Boolean(v.allowChange),
        };
      }
    }
  }
  const hit = FALLBACK_PRODUTOS_POR_EQUIPE[key];
  return hit ? { ...hit, options: [...hit.options] } : null;
}

function getCsrfHeaders() {
  const token = localStorage.getItem("csrfToken") || "";
  return { "Content-Type": "application/json", "x-csrf-token": token };
}

// ---------------------- URL params ----------------------
type ActiveTab = "movimentacao" | "busca" | "reportar" | "salesops" | "coordenador";

function readUrlParams(): { aba: string | null; id: number | null } {
  if (typeof window === "undefined") return { aba: null, id: null };
  const params = new URLSearchParams(window.location.search);
  const aba = params.get("aba");
  const idParam = params.get("id");
  const id = idParam && /^\d+$/.test(idParam) ? Number(idParam) : null;
  return { aba, id };
}

// =====================================================================
// RAIZ
// =====================================================================
export default function Suporte() {
  const { currentUser: accessUser } = useAccessControl();
  const accessLevel = getSupportAccessLevel(accessUser);

  const isJuridico = accessLevel === LEVELS.JURIDICO;
  const isAdmin = accessLevel >= LEVELS.ADMINISTRATIVO;
  const canAccessJuridicoMovement = isAdmin || (isJuridico && isJuridicoCoordinator(accessUser));
  const isCoordenador = accessLevel === LEVELS.COORDENADOR;
  const isAssessorPlus = accessLevel === LEVELS.ASSESSOR_PLUS;

  const canSeeCoordenadorTab = isAdmin || isCoordenador || isAssessorPlus;

  const initialParams = readUrlParams();
  const startsInCoordenador = initialParams.aba === "coordenador" && canSeeCoordenadorTab;

  const [activeTab, setActiveTab] = useState<ActiveTab>(
    isJuridico ? "busca" : startsInCoordenador ? "coordenador" : "reportar",
  );

  const [focusTicketId, setFocusTicketId] = useState<number | null>(startsInCoordenador ? initialParams.id : null);

  const canAccessPage = accessLevel >= LEVELS.SUPERVISAO || isJuridico;

  useEffect(() => {
    const juridicoTabs = isJuridico
      ? ["busca", "reportar", ...(canAccessJuridicoMovement ? ["movimentacao"] : [])]
      : ["busca", "reportar"];
    if (isJuridico && !juridicoTabs.includes(activeTab)) setActiveTab("busca");
  }, [isJuridico, canAccessJuridicoMovement, activeTab]);

  if (!canAccessPage) return <Redirect to="/" />;

  const tabs: Array<{ id: ActiveTab; label: string; icon: typeof Search }> = [
    { id: "reportar", label: "Reportar", icon: Search },
    { id: "movimentacao", label: "Movimentar", icon: ClipboardList },
    { id: "busca", label: "Busca Cliente", icon: Users },
  ];
  if (canSeeCoordenadorTab) tabs.push({ id: "coordenador", label: "Visão Coordenador", icon: AlertTriangle });
  if (isAdmin) tabs.push({ id: "salesops", label: "Visão SalesOps", icon: ChartNoAxesCombined });

  const visibleTabs = isJuridico
    ? tabs.filter((t) =>
        t.id === "busca" || t.id === "reportar" ||
        (canAccessJuridicoMovement && t.id === "movimentacao"),
      )
    : tabs;

  return (
    <DashboardLayout title="Suporte Operacional" subtitle="Movimentação de leads e reporte de problemas">
      <div className="mb-6 border-b border-[#e2e8f0]">
        <div className="flex gap-2 flex-wrap">
          {visibleTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={cn("filter-pill", activeTab === tab.id && "active")}
            >
              <span className="inline-flex items-center gap-2">
                <tab.icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{tab.label}</span>
              </span>
            </button>
          ))}
        </div>
      </div>

      {activeTab === "movimentacao" && (!isJuridico || canAccessJuridicoMovement) && (
        <MovimentarTab
          canAccessJuridicoMovement={canAccessJuridicoMovement}
          isJuridico={isJuridico}
        />
      )}
      {activeTab === "busca" && <BuscaClienteTab />}
      {activeTab === "reportar" && <ReportarTab />}
      {activeTab === "coordenador" && canSeeCoordenadorTab && !isJuridico && (
        <CoordenadorTab initialTicketId={focusTicketId} />
      )}
      {activeTab === "salesops" && isAdmin && !isJuridico && <SalesOpsTab />}
    </DashboardLayout>
  );
}

function MovimentarTab({
  canAccessJuridicoMovement,
  isJuridico,
}: {
  canAccessJuridicoMovement: boolean;
  isJuridico: boolean;
}) {
  const [mode, setMode] = useState<"normal" | "juridico">(isJuridico ? "juridico" : "normal");
  const showJuridicoMovement =
    canAccessJuridicoMovement && (isJuridico || mode === "juridico");

  return (
    <div className="space-y-5">
      {canAccessJuridicoMovement && !isJuridico && (
        <div className="flex flex-wrap gap-2 border-b border-[#e2e8f0] pb-3">
          <button
            type="button"
            aria-pressed={mode === "normal"}
            onClick={() => setMode("normal")}
            className={cn("filter-pill", mode === "normal" && "active")}
          >
            Movimentar
          </button>
          <button
            type="button"
            aria-pressed={mode === "juridico"}
            onClick={() => setMode("juridico")}
            className={cn("filter-pill", mode === "juridico" && "active")}
          >
            Movimentação Jurídica
          </button>
        </div>
      )}
      {showJuridicoMovement ? <MovimentacaoJuridicoTab /> : <MovimentacaoTab />}
    </div>
  );
}

function MovimentacaoJuridicoTab() {
  const [link, setLink] = useState("");
  const [loading, setLoading] = useState(false);
  const [history, setHistory] = useState<JuridicoMovementHistoryItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [filterDataInicio, setFilterDataInicio] = useState(getTodayString());
  const [filterDataFim, setFilterDataFim] = useState(getTodayString());
  const filteredHistory = useMemo(
    () => history.filter((item) => isWithinDateRange(item.createdAt, filterDataInicio, filterDataFim)),
    [history, filterDataInicio, filterDataFim],
  );
  const [feedback, setFeedback] = useState<{
    type: "success" | "blocked" | "error";
    message: string;
  } | null>(null);

  const loadHistory = useCallback(async (page = 1, append = false) => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const params = new URLSearchParams({ page: String(page), limit: "50" });
      const response = await fetch(
        `${API_BASE}/suporte/movimentacao-juridico/historico?${params.toString()}`,
        { credentials: "include", cache: "no-store" },
      );
      const data = await safeJson(response);
      if (!response.ok || !data.success) {
        throw new Error(data.error || `Erro HTTP ${response.status}`);
      }

      const items = Array.isArray(data.data) ? data.data : [];
      setHistory((current) => append ? [...current, ...items] : items);
      setHistoryPage(page);
      setHistoryHasMore(Boolean(data.pagination?.hasMore));
    } catch (error: any) {
      setHistoryError(error?.message || "Falha ao carregar o histórico jurídico.");
      if (!append) setHistory([]);
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const submitMovement = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (loading) return;
    const links = link.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
    if (links.length === 0) {
      setFeedback({ type: "error", message: "Cole ao menos um link HubSpot." });
      return;
    }
    if (links.length > 50) {
      setFeedback({ type: "error", message: "O limite é de 50 links por solicitação." });
      return;
    }
    if (links.some((value) => value.length > 2048)) {
      setFeedback({ type: "error", message: "Cada link pode ter no máximo 2.048 caracteres." });
      return;
    }

    setLoading(true);
    setFeedback(null);

    try {
      const response = await fetch(`${API_BASE}/suporte/movimentacao-juridico`, {
        method: "POST",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify({ links }),
      });
      const data = await safeJson(response);
      if (!response.ok || !data.success) {
        throw new Error(data.error || data.message || `Erro HTTP ${response.status}`);
      }

      const movementResults = Array.isArray(data.data) ? data.data : [];
      const movedCount = movementResults.filter((item: any) => item.status === "movimentado").length;
      const blockedCount = movementResults.filter((item: any) => item.status === "bloqueado").length;
      const errorCount = movementResults.filter((item: any) => item.status === "erro").length;
      const hasErrors = movementResults.some((item: any) => item.status === "erro");
      const hasBlocked = movementResults.some((item: any) => item.status === "bloqueado");
      setFeedback({
        type: hasErrors ? "error" : hasBlocked ? "blocked" : "success",
        message: `Processados: ${movedCount} concluído(s), ${blockedCount} bloqueado(s), ${errorCount} erro(s).`,
      });
      setLink("");
      await loadHistory();
    } catch (error: any) {
      setFeedback({ type: "error", message: error?.message || "Falha ao movimentar o card." });
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6 animate-fade-in-up">
      <div className="card p-5">
        <h2 className="mb-4 text-lg font-bold text-[#0f172a]">Movimentação de Leads</h2>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex items-start gap-3 rounded-lg border-2 border-[#2F6FED] bg-blue-50 p-4">
            <ArrowRightLeft className="mt-0.5 h-5 w-5 shrink-0 text-[#2F6FED]" />
            <div>
              <div className="text-sm font-semibold text-[#0f172a]">Movimentação Jurídica</div>
              <div className="mt-0.5 text-xs text-[#64748b]">
                Mova um card existente pelo link da HubSpot.
              </div>
            </div>
          </div>
        </div>

        <p className="mt-3 text-xs text-[#64748b]">
          Cards permitidos serão encaminhados para Análise documental no pipeline Jurídico Auditoria de Ganho.
        </p>

        <form className="mt-4 space-y-4" onSubmit={submitMovement}>
          <div>
            <label
              htmlFor="juridico-deal-link"
              className="mb-1 block text-sm font-medium text-[#0f172a]"
            >
              Links HubSpot * (um por linha)
            </label>
            <textarea
              id="juridico-deal-link"
              required
              rows={4}
              maxLength={50 * 2048}
              value={link}
              onChange={(event) => setLink(event.target.value)}
              placeholder={"Cole um link HubSpot por linha (máx. 50)\nhttps://app.hubspot.com/contacts/..."}
              className="w-full resize-y rounded-lg border border-[#e2e8f0] px-3 py-2"
              disabled={loading}
            />
            <p className="mt-2 rounded-md bg-blue-50 px-3 py-2 text-xs text-blue-800" role="note">
                  São aceitos até 50 cards nas etapas Pendência, Desqualificado ou Venda Perdida do Closer e Análise de prontuário do pipeline Jurídico Auditoria de Ganho.
            </p>
          </div>

          {feedback && (
            <div
              className={cn(
                "rounded-lg p-3 text-sm",
                feedback.type === "success" && "bg-green-50 text-green-700",
                feedback.type === "blocked" && "bg-amber-50 text-amber-900",
                feedback.type === "error" && "bg-red-50 text-red-700",
              )}
              role="status"
              aria-live="polite"
            >
              <p>{feedback.message}</p>
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={loading || !link.trim()}
              className="flex items-center gap-2 rounded-lg bg-[#2F6FED] px-6 py-2 font-semibold text-white transition-colors hover:bg-[#2F6FED]/90 disabled:opacity-50"
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              {loading ? "Enviando..." : "Registrar Movimentação"}
            </button>
          </div>
        </form>
      </div>

      <div className="card p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-bold text-[#0f172a]">Histórico</h2>
          <div className="flex flex-wrap items-center gap-2">
          <input type="date" value={filterDataInicio} onChange={(e) => setFilterDataInicio(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Data inicial" />
          <span className="text-sm text-[#64748b]">até</span>
          <input type="date" value={filterDataFim} onChange={(e) => setFilterDataFim(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Data final" />
          <button
            type="button"
            onClick={() => void loadHistory()}
            disabled={historyLoading}
            className="flex items-center gap-1 rounded bg-[#f1f5f9] px-3 py-1 text-sm hover:bg-[#e2e8f0] disabled:opacity-50"
            title="Atualizar histórico"
          >
            <RefreshCw className={cn("h-3 w-3", historyLoading && "animate-spin")} />
            Atualizar
          </button>
          </div>
        </div>

        {historyError && (
          <div className="mb-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">
            {historyError}
          </div>
        )}

        {historyLoading && history.length === 0 ? (
          <div className="flex justify-center py-8">
            <Loader2 className="h-6 w-6 animate-spin text-[#2F6FED]" />
          </div>
        ) : filteredHistory.length === 0 ? (
          <p className="py-8 text-center text-sm text-[#64748b]">
            {history.length === 0 ? "Nenhuma movimentação jurídica registrada." : "Nenhuma movimentação jurídica no período selecionado."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[700px] text-left text-sm">
              <thead>
                <tr className="border-b border-[#e2e8f0] text-xs uppercase text-[#64748b]">
                  <th className="px-3 py-2 font-semibold">Data</th>
                  <th className="px-3 py-2 font-semibold">Card HubSpot</th>
                  <th className="px-3 py-2 font-semibold">Status</th>
                  <th className="px-3 py-2 font-semibold">Resultado</th>
                </tr>
              </thead>
              <tbody>
                {filteredHistory.map((item) => {
                  const isBlocked = item.status === "bloqueado";
                  const isError = item.status === "erro";
                  const statusLabel = item.status === "movimentado"
                    ? "Movimentado"
                    : item.status === "processando"
                      ? "Processando"
                      : item.ticketStatus || item.status;
                  return (
                    <tr key={item.ticketId} className="border-b border-[#f1f5f9] align-top">
                      <td className="whitespace-nowrap px-3 py-3 text-[#475569]">
                        {item.createdAt
                          ? new Date(item.createdAt).toLocaleString("pt-BR")
                          : "—"}
                      </td>
                      <td className="px-3 py-3">
                        {item.safeLink ? (
                          <a
                            href={item.safeLink}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[#2F6FED] underline"
                          >
                            {item.dealId ? `Abrir card #${item.dealId}` : "Abrir card"}
                          </a>
                        ) : (
                          <span className="break-all text-[#64748b]">{item.link || "Link indisponível"}</span>
                        )}
                        <div className="mt-1 text-xs text-[#94a3b8]">Ticket #{item.ticketId}</div>
                      </td>
                      <td className="px-3 py-3">
                        <span className={cn(
                          "inline-flex rounded-full px-2 py-1 text-xs font-semibold",
                          isBlocked && "bg-amber-100 text-amber-800",
                          isError && "bg-red-100 text-red-700",
                          !isBlocked && !isError && item.status !== "processando" && "bg-green-100 text-green-700",
                          item.status === "processando" && "bg-blue-100 text-blue-700",
                        )}>
                          {statusLabel}
                        </span>
                      </td>
                      <td className="max-w-md px-3 py-3 text-[#475569]">
                        {item.message || "—"}
                        {isBlocked && item.etapabloqueada && (
                          <div className="mt-1 text-xs font-medium text-amber-800">
                            Etapa bloqueada: {item.etapabloqueada}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {historyHasMore && (
          <div className="mt-4 flex justify-center">
            <button
              type="button"
              onClick={() => void loadHistory(historyPage + 1, true)}
              disabled={historyLoading}
              className="rounded-lg bg-[#f1f5f9] px-4 py-2 text-sm font-medium text-[#334155] hover:bg-[#e2e8f0] disabled:opacity-50"
            >
              {historyLoading ? "Carregando..." : "Carregar mais"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// =====================================================================
// Movimentação
// =====================================================================
function MovimentacaoTab() {
  const { currentUser, setCurrentUser } = useAppStore();
  const { currentUser: accessUser } = useAccessControl();
  const accessLevel = getSupportAccessLevel(accessUser);
  const isSupervisor = accessLevel === LEVELS.SUPERVISAO;
  const isAssessorPlus = accessLevel === LEVELS.ASSESSOR_PLUS;
  const isCoordOrAdmin = accessLevel >= LEVELS.COORDENADOR;
  const isAdmin = accessLevel >= LEVELS.ADMINISTRATIVO;

  const podeEditarDadosHistorico = isSupervisor || isAssessorPlus || isCoordOrAdmin;

  const [firstName, setFirstName] = useState("");
  const [hubLink, setHubLink] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [telefone, setTelefone] = useState("");
  const [cpf, setCpf] = useState("");
  const [origem, setOrigem] = useState("");
  const [equipe, setEquipe] = useState("");
  const [assessorId, setAssessorId] = useState("");
  const [produto, setProduto] = useState("");
  const [movimentacaoEmMassa, setMovimentacaoEmMassa] = useState(false);
  const [modoEscolhido, setModoEscolhido] = useState<"movimentar" | "criar" | null>(null);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<{ text: string; type: string } | null>(null);
  const [movements, setMovements] = useState<MovementItem[]>([]);
  const [filterStatus, setFilterStatus] = useState<string>("todos");
  const [filterDataInicio, setFilterDataInicio] = useState(getTodayString());
  const [filterDataFim, setFilterDataFim] = useState(getTodayString());
  const [loadingHistory, setLoadingHistory] = useState(true);
  const isSubmitting = useRef(false);

  const [escopo, setEscopo] = useState<EscopoSuporte | null>(null);
  const [loadingEscopo, setLoadingEscopo] = useState(true);
  const [escopoError, setEscopoError] = useState<string | null>(null);

  const [editingHistory, setEditingHistory] = useState<MovementItem | null>(null);
  const [savingHistory, setSavingHistory] = useState(false);
  const [editHistoryForm, setEditHistoryForm] = useState({
    nome_cliente_informado: "",
    sobrenome_cliente_informado: "",
    email_cliente_informado: "",
    telefone_cliente_informado: "",
    cpf_cliente_informado: "",
    origem_cliente_informada: "",
  });

  // [NOVO] Estado do modal de reprocessamento
  const [reprocessingItem, setReprocessingItem] = useState<MovementItem | null>(null);
  const [reprocessing, setReprocessing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/auth/me`, { credentials: "include" });
        if (!res.ok) return;
        const data = await safeJson(res);
        if (cancelled || !data?.success || !data.user) return;
        if (JSON.stringify(currentUser) !== JSON.stringify(data.user)) {
          setCurrentUser(data.user);
        }
      } catch (err) {
        console.warn("[MovimentacaoTab] Falha ao atualizar sessão:", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const carregarEscopo = async () => {
      setLoadingEscopo(true);
      setEscopoError(null);
      try {
        const res = await fetch(`${API_BASE}/suporte/escopo`, { credentials: "include" });
        const data = await safeJson(res);
        if (cancelled) return;

        if (!res.ok || !data.success) {
          const backendMsg = String(data?.error || "");
          const isPermission = /sem acesso|perfil/i.test(backendMsg) || res.status === 403;
          throw new Error(
            isPermission
              ? "Seu perfil ainda não tem acesso à aba de movimentação. Contate o administrador."
              : backendMsg || `Erro HTTP ${res.status}`,
          );
        }

        setEscopo(data.data as EscopoSuporte);
      } catch (err: any) {
        if (cancelled) return;
        console.error("[MovimentacaoTab] Erro ao carregar escopo:", err);
        setEscopoError(err.message || "Falha ao carregar equipes e assessores disponíveis.");
      } finally {
        if (!cancelled) setLoadingEscopo(false);
      }
    };
    carregarEscopo();
    return () => {
      cancelled = true;
    };
  }, []);

  const supervisorTeam =
    (accessUser as any)?.equipe || (accessUser as any)?.nome_equipe || currentUser?.equipe || "";

  const unidadeSupervisorRaw = escopo?.usuario?.unidadeId != null ? escopo.usuario.unidadeId : (accessUser as any)?.unidade_id;
  const unidadeSupervisor = unidadeSupervisorRaw != null ? Number(unidadeSupervisorRaw) : null;

  const unidadeTravadaPorUnidade = isSupervisor && unidadeSupervisor != null && UNIDADES_TRAVADAS_EQUIPE.includes(unidadeSupervisor);
  const unidadeTravadaPorEquipe = isSupervisor && !!supervisorTeam && isEquipeTravadaDestino(supervisorTeam);
  const unidadeTravada = unidadeTravadaPorUnidade || unidadeTravadaPorEquipe;
  const deveOcultarEquipesReservadas = isSupervisor && unidadeSupervisor === 1 && !unidadeTravadaPorEquipe;
  const restringirDestinoAoTimeSupervisor = isSupervisor && !!supervisorTeam && unidadeTravada; // Alterar Responsável segue a regra do Movimentar Lead

  const equipesDisponiveis = useMemo(() => {
    if (!escopo) return [];
    let lista = escopo.equipes.filter((nome) => !isExcludedTeam(nome));
    if (deveOcultarEquipesReservadas) lista = lista.filter((nome) => !isEquipeTravadaDestino(nome));
    if (restringirDestinoAoTimeSupervisor) lista = lista.filter((nome) => normalize(nome) === normalize(supervisorTeam));
    return lista;
  }, [escopo, restringirDestinoAoTimeSupervisor, supervisorTeam, deveOcultarEquipesReservadas]);

  useEffect(() => {
    if (!isSupervisor || !supervisorTeam) return;
    if (unidadeTravada) {
      setEquipe(supervisorTeam);
      return;
    }
    if (!equipe) setEquipe(supervisorTeam);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSupervisor, supervisorTeam, movimentacaoEmMassa, unidadeTravada]);

  const assessoresDisponiveis = useMemo(() => {
    if (!escopo?.assessores?.length) return [];
    let filtered = escopo.assessores.filter((a) => !isExcludedTeam(a.equipeNome));
    if (deveOcultarEquipesReservadas) filtered = filtered.filter((a) => !isEquipeTravadaDestino(a.equipeNome));
    if (restringirDestinoAoTimeSupervisor) filtered = filtered.filter((a) => normalize(a.equipeNome) === normalize(supervisorTeam));
    if (equipe) filtered = filtered.filter((a) => normalize(a.equipeNome) === normalize(equipe));
    return filtered.map((a) => ({ id: a.id, nome: a.nome, email: a.email })).sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
  }, [escopo, equipe, restringirDestinoAoTimeSupervisor, supervisorTeam, deveOcultarEquipesReservadas]);

  useEffect(() => {
    if (assessorId && !assessoresDisponiveis.find((a) => a.id === assessorId)) setAssessorId("");
  }, [assessoresDisponiveis, assessorId]);

  const produtoConfig: ProdutoConfig = useMemo(() => {
    const mapaBackend = escopo?.produtos?.porEquipe;
    const hit = findProdutoConfig(mapaBackend, equipe);
    if (hit) return hit;
    const defaultGlobal = escopo?.produtos?.default || FALLBACK_PRODUTO_DEFAULT;
    return { default: defaultGlobal, options: [defaultGlobal], allowChange: false };
  }, [escopo, equipe]);

  useEffect(() => {
    if (!equipe) return;
    if (!produtoConfig.allowChange) {
      if (produto !== produtoConfig.default) setProduto(produtoConfig.default);
      return;
    }
    if (!produtoConfig.options.includes(produto)) setProduto(produtoConfig.default);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [equipe, produtoConfig.allowChange, produtoConfig.default, produtoConfig.options.join("|")]);

  const loadUserHistory = useCallback(async () => {
    if (!currentUser?.nome) return;
    try {
      const params = new URLSearchParams({ colaborador_origem_nome: currentUser.nome });
      const res = await fetch(`${API_BASE}/suporte/tickets-movimentacao?${params}`, { credentials: "include" });
      if (!res.ok) {
        const data = await safeJson(res);
        throw new Error(data?.error || "Erro ao carregar histórico");
      }
      const data = await safeJson(res);
      if (data.success) {
        const historico: MovementItem[] = (data.data || []).map((ticket: any) => {
          let hubspotData;
          let motivoOriginal = "Registro Concluido";
          let observacao = "";
          let produtoHistorico: string | null = ticket.produto || null;

          if (ticket.observacao_sales_ops) {
            try {
              const parsed = JSON.parse(ticket.observacao_sales_ops);
              if (parsed.hubspot) hubspotData = parsed.hubspot;
              if (parsed.motivoOriginal) motivoOriginal = parsed.motivoOriginal;
              observacao = extrairObservacaoCaso(ticket.observacao_sales_ops);
              if (!produtoHistorico && parsed.produto) produtoHistorico = parsed.produto;
            } catch {
              observacao = extrairObservacaoCaso(ticket.observacao_sales_ops);
            }
          }

          const nome = ticket.nome_cliente_informado || "";
          const sobrenome = ticket.sobrenome_cliente_informado || "";
          const idNum = Number(ticket.id_ticket_movimentacao);

          return {
            id: `db_${ticket.id_ticket_movimentacao}`,
            id_ticket_movimentacao: idNum,
            timestamp: ticket.criado_em,
            cliente:
              ticket.crm_origem === "HUBSPOT_LINK"
                ? hubspotData?.dealName || `Deal ${ticket.crm_lead_id || ""}`.trim()
                : `${nome} ${sobrenome}`.trim(),
            nome_cliente_informado: nome,
            sobrenome_cliente_informado: sobrenome,
            email: ticket.email_cliente_informado || "",
            telefone: ticket.telefone_cliente_informado || "Não informado",
            cpf: ticket.cpf_cliente_informado || "Não informado",
            origem: ticket.origem_cliente_informada || "Não informada",
            equipe: ticket.equipe_destino_nome,
            assessor: ticket.colaborador_destino_nome,
            status: ticket.status_mapeamento || "pendente",
            resultado: motivoOriginal,
            usuario: ticket.colaborador_origem_nome,
            atualizadoEm: ticket.criado_em,
            observacao_sales_ops: observacao,
            hubspot: hubspotData,
            produto: produtoHistorico,
            link: ticket.link || null,
          };
        });
        setMovements(historico);
      }
    } catch (err: any) {
      console.error("Erro ao carregar histórico:", err);
    } finally {
      setLoadingHistory(false);
    }
  }, [currentUser?.nome]);

  useEffect(() => {
    loadUserHistory();
  }, [loadUserHistory]);

  useEffect(() => {
    const hasPending = movements.some(
      (m) => m.status === "pendente" || m.status === "processando",
    );
    const intervalId = setInterval(() => {
      if (document.visibilityState === "visible") loadUserHistory();
    }, hasPending ? 10000 : HISTORY_REFRESH_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, [movements, loadUserHistory]);

  const statusPermiteEdicao = (item: MovementItem): boolean => {
    return !STATUS_BLOQUEIAM_EDICAO_DADOS.has(normalizeStatus(item.status));
  };

  // [NOVO] Reaproveita o conjunto do SalesOps — só faz sentido reprocessar
  // casos que o worker pode tentar novamente. "suporte" e "aviso" continuam
  // podendo ser corrigidos, mas o reprocessamento é liberado só para os
  // status em que o worker atua.
  const statusPermiteReprocessar = (item: MovementItem): boolean => {
    return STATUS_REPROCESSAVEIS.has(normalizeStatus(item.status));
  };

  const podeEditarItemHistorico = (item: MovementItem): boolean =>
    podeEditarDadosHistorico && statusPermiteEdicao(item);

  const openEditHistory = (item: MovementItem) => {
    setEditingHistory(item);
    setEditHistoryForm({
      nome_cliente_informado: item.nome_cliente_informado || "",
      sobrenome_cliente_informado: item.sobrenome_cliente_informado || "",
      email_cliente_informado: item.email || "",
      telefone_cliente_informado: item.telefone || "",
      cpf_cliente_informado: item.cpf !== "Não informado" ? item.cpf : "",
      origem_cliente_informada: item.origem !== "Não informada" ? item.origem : "",
    });
  };

  const closeEditHistory = () => {
    setEditingHistory(null);
    setEditHistoryForm({
      nome_cliente_informado: "",
      sobrenome_cliente_informado: "",
      email_cliente_informado: "",
      telefone_cliente_informado: "",
      cpf_cliente_informado: "",
      origem_cliente_informada: "",
    });
  };

  const salvarEdicaoHistorico = async () => {
    if (!editingHistory) return;

    if (!editHistoryForm.nome_cliente_informado.trim()) {
      setMessage({ text: "Nome do cliente é obrigatório.", type: "error" });
      return;
    }
    if (!editHistoryForm.sobrenome_cliente_informado.trim()) {
      setMessage({ text: "Sobrenome do cliente é obrigatório.", type: "error" });
      return;
    }
    if (editHistoryForm.telefone_cliente_informado.trim() && !isValidBrazilianPhone(editHistoryForm.telefone_cliente_informado)) {
      setMessage({ text: "Telefone inválido. Informe DDD + número.", type: "error" });
      return;
    }

    setSavingHistory(true);
    try {
      const payload: Record<string, unknown> = {
        nome_cliente_informado: editHistoryForm.nome_cliente_informado.trim(),
        sobrenome_cliente_informado: editHistoryForm.sobrenome_cliente_informado.trim(),
        email_cliente_informado: editHistoryForm.email_cliente_informado.trim(),
        telefone_cliente_informado: editHistoryForm.telefone_cliente_informado.trim(),
        cpf_cliente_informado: editHistoryForm.cpf_cliente_informado.trim(),
        origem_cliente_informada: editHistoryForm.origem_cliente_informada.trim(),
      };

      const res = await fetch(`${API_BASE}/suporte/tickets-movimentacao/${editingHistory.id_ticket_movimentacao}`, {
        method: "PATCH",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify(payload),
      });
      const data = await safeJson(res);
      if (!res.ok || !data.success) throw new Error(data.error || "Erro ao salvar dados do cliente.");

      setMovements((prev) =>
        prev.map((m) => {
          if (m.id !== editingHistory.id) return m;
          return {
            ...m,
            nome_cliente_informado: editHistoryForm.nome_cliente_informado.trim(),
            sobrenome_cliente_informado: editHistoryForm.sobrenome_cliente_informado.trim(),
            cliente: `${editHistoryForm.nome_cliente_informado.trim()} ${editHistoryForm.sobrenome_cliente_informado.trim()}`.trim(),
            email: editHistoryForm.email_cliente_informado.trim(),
            telefone: editHistoryForm.telefone_cliente_informado.trim() || "Não informado",
            cpf: editHistoryForm.cpf_cliente_informado.trim() || "Não informado",
            origem: editHistoryForm.origem_cliente_informada.trim() || "Não informada",
          };
        }),
      );
      setMessage({ text: "Dados do cliente atualizados.", type: "success" });
      closeEditHistory();
    } catch (err: any) {
      setMessage({ text: err.message || "Erro ao salvar dados do cliente.", type: "error" });
    } finally {
      setSavingHistory(false);
    }
  };

  // [NOVO] Reprocessar — mesmo endpoint/força do SalesOps.
  // A regra de 24h NÃO é furada aqui (só o Coordenador tem essa prerrogativa
  // via /reprocessar-coordenador).
  const confirmarReprocessar = async (params: { force: boolean; observacao: string }) => {
    if (!reprocessingItem) return;
    setReprocessing(true);
    try {
      const res = await fetch(
        `${API_BASE}/suporte/tickets-movimentacao/${reprocessingItem.id_ticket_movimentacao}/reprocessar`,
        {
          method: "POST",
          headers: getCsrfHeaders(),
          credentials: "include",
          body: JSON.stringify(params),
        },
      );
      const data = await safeJson(res);
      if (!res.ok || !data.success) throw new Error(data.error || "Erro ao reprocessar");

      setMessage({
        text: data.message || `Caso #${reprocessingItem.id_ticket_movimentacao} reenfileirado.`,
        type: "success",
      });

      // Atualização otimista até o polling confirmar
      setMovements((prev) =>
        prev.map((m) =>
          m.id === reprocessingItem.id ? { ...m, status: "pendente", resultado: "Reprocessando" } : m,
        ),
      );

      setReprocessingItem(null);
      await loadUserHistory();
    } catch (err: any) {
      setMessage({ text: err.message || "Erro ao reprocessar caso.", type: "error" });
    } finally {
      setReprocessing(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting.current) return;

    const hubLinks = [
      ...new Set(
        hubLink
          .split(/[\r\n\s,;]+/)
          .map((link) => link.trim())
          .filter(Boolean),
      ),
    ];
    if (movimentacaoEmMassa && hubLinks.length === 0) {
      setMessage({ text: "Informe ao menos um link HubSpot", type: "error" });
      return;
    }
    if (movimentacaoEmMassa && hubLinks.length > 50) {
      setMessage({ text: "O limite é de 50 links por lote", type: "error" });
      return;
    }
    if (!movimentacaoEmMassa) {
      if (!firstName.trim()) {
        setMessage({ text: "Nome é obrigatório", type: "error" });
        return;
      }
      if (!lastName.trim()) {
        setMessage({ text: "Sobrenome é obrigatório", type: "error" });
        return;
      }
      if (!telefone.trim()) {
        setMessage({ text: "Telefone é obrigatório", type: "error" });
        return;
      }
      if (!isValidBrazilianPhone(telefone)) {
        setMessage({ text: "Telefone inválido. Informe DDD + número (ex.: 11 00000-1234).", type: "error" });
        return;
      }
    }
    if (!equipe || !assessorId) {
      setMessage({ text: "Selecione equipe e assessor", type: "error" });
      return;
    }

    const produtoSelecionado = produto || produtoConfig.default;
    if (!produtoConfig.options.includes(produtoSelecionado)) {
      setMessage({ text: "Selecione um produto válido para a equipe.", type: "error" });
      return;
    }

    isSubmitting.current = true;
    setLoading(true);
    setMessage(null);

    const assessorSelecionado = assessoresDisponiveis.find((a) => a.id === assessorId);
    const assessorNome = assessorSelecionado?.nome || assessorId;
    const assessorEmail = assessorSelecionado?.email || "";

    if (movimentacaoEmMassa) {
      try {
        const idempotencyKey = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
          const r = (Math.random() * 16) | 0;
          const v = c === "x" ? r : (r & 0x3) | 0x8;
          return v.toString(16);
        });
        const response = await fetch(`${API_BASE}/suporte/movimentacoes-linkhub/lotes`, {
          method: "POST",
          headers: getCsrfHeaders(),
          credentials: "include",
          body: JSON.stringify({
            links: hubLinks,
            equipe_destino_nome: equipe,
            colaborador_destino_nome: assessorNome,
            colaborador_destino_email: assessorEmail,
            idempotency_key: idempotencyKey,
            produto: produtoSelecionado,
          }),
        });
        const result = await safeJson(response);
        if (!response.ok) throw new Error(result.error || `Erro HTTP ${response.status}`);
        await loadUserHistory();
        setMessage({
          text: `Lote ${result.id_lote} enfileirado com ${result.total_itens} cards.${result.duplicados_removidos ? ` ${result.duplicados_removidos} duplicado(s) removido(s).` : ""}`,
          type: "success",
        });
        setHubLink("");
      } catch (error: any) {
        setMessage({ text: error.message || "Erro ao enfileirar lote Link Hub.", type: "error" });
      } finally {
        setLoading(false);
        setTimeout(() => {
          isSubmitting.current = false;
        }, 500);
      }
      return;
    }

    const idempotencyKey = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });

    const telefoneSemMascara = telefone.replace(/\D/g, "");
    const telefoneCompleto = `+55-${telefoneSemMascara.slice(0, 2)}-${telefoneSemMascara.slice(2, 7)}-${telefoneSemMascara.slice(7)}`;

    const payload = {
      crm_origem: "CRM",
      crm_lead_id: null,
      nome_cliente_informado: firstName.trim(),
      sobrenome_cliente_informado: lastName.trim(),
      email_cliente_informado: email.trim(),
      telefone_cliente_informado: telefoneCompleto,
      cpf_cliente_informado: cpf || null,
      origem_cliente_informada: origem || null,
      tipo_solicitacao: "Movimentação",
      colaborador_origem_nome: currentUser?.nome || currentUser?.email || "frontend",
      colaborador_origem_email: currentUser?.email || "",
      equipe_origem_nome: currentUser?.equipe || "",
      colaborador_destino_nome: assessorNome,
      colaborador_destino_email: assessorEmail,
      equipe_destino_nome: equipe,
      motivo_solicitacao: null,
      observacao_sales_ops: null,
      status_mapeamento: "pendente",
      idempotency_key: idempotencyKey,
      produto: produtoSelecionado,
    };

    try {
      const response = await fetch(`${API_BASE}/suporte/ticket-movimentacao`, {
        method: "POST",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const errorData = await safeJson(response);
        throw new Error(errorData.error || `Erro HTTP ${response.status}`);
      }
      const result = await safeJson(response);
      setMessage({ text: result.message || "Solicitação registrada e enfileirada.", type: result.success ? "success" : "error" });
      await loadUserHistory();
      if (result.success) {
        setFirstName("");
        setHubLink("");
        setLastName("");
        setEmail("");
        setTelefone("");
        setCpf("");
        setOrigem("");
        setProduto(isSupervisor ? produtoConfig.default : "");
        if (!isSupervisor) setEquipe("");
        setAssessorId("");
        setMovimentacaoEmMassa(false);
      }
    } catch (err: any) {
      setMessage({ text: err.message || "Erro na movimentação", type: "error" });
      await loadUserHistory();
    } finally {
      setLoading(false);
      setTimeout(() => {
        isSubmitting.current = false;
      }, 500);
    }
  };

  const filteredMovements = movements.filter((m) => {
    const statusMatch = filterStatus === "todos" || m.status === filterStatus;
    if (!statusMatch) return false;
    return isWithinDateRange(m.timestamp, filterDataInicio, filterDataFim);
  });
  const statusOptions = ["todos", "pendente", "processando", "concluido", "suporte", "aviso", "erro", "coordenador", "bloqueado"];

  const exportHistory = () => {
    if (movements.length === 0) return;
    const headers = ["Data/Hora", "Cliente", "E-mail", "Telefone", "CPF", "Equipe", "Assessor", "Produto", "Status", "HubSpot", "Resultado", "Link HubSpot"];
    const rows = movements.map((m) => {
      const hubspotInfo = m.hubspot
        ? m.hubspot.erro
          ? "Erro"
          : m.hubspot.status === "bloqueado"
            ? m.hubspot.mensagem || "Bloqueado"
            : `${m.hubspot.existe ? "Existe" : "Não existe"}${m.hubspot.pipeline ? ` - ${m.hubspot.pipeline}/${m.hubspot.stage}` : ""}${m.hubspot.status === "no_pipeline" ? " (no pipeline)" : ""}`
        : "Não verificado";
      return [
        new Date(m.timestamp).toLocaleString("pt-BR"),
        `"${m.cliente}"`,
        `"${m.email}"`,
        `"${m.telefone}"`,
        `"${m.cpf}"`,
        `"${m.equipe}"`,
        `"${m.assessor}"`,
        `"${maskProduct(m.produto)}"`,
        `"${getStatusInfo(m.status).label}"`,
        `"${hubspotInfo}"`,
        `"${m.resultado}"`,
        `"${m.link || ""}"`,
      ].join(";");
    });
    const csv = [headers.join(";"), ...rows].join("\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `movimentacoes_${new Date().toISOString().split("T")[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const clearHistory = () => {
    if (confirm("Limpar todo o histórico local?")) {
      setMovements([]);
      setMessage({ text: "Histórico local limpo.", type: "success" });
    }
  };

  return (
    <div className="space-y-6 animate-fade-in-up">
      <div className="card p-5">
        <h2 className="text-lg font-bold text-[#0f172a] mb-4">
          {movimentacaoEmMassa ? "Alterar responsável" : "Movimentação de Leads"}
        </h2>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => {
                setModoEscolhido("movimentar");
                setMovimentacaoEmMassa(true);
                setMessage(null);
                setFirstName("");
                setLastName("");
                setEmail("");
                setTelefone("");
                setCpf("");
                setOrigem("");
                setProduto(produtoConfig.default);
                if (isSupervisor && supervisorTeam) {
                  setEquipe(supervisorTeam);
                  setAssessorId("");
                }
              }}
              className={cn(
                "flex items-start gap-3 text-left p-4 rounded-lg border-2 transition-colors",
                modoEscolhido === "movimentar" ? "border-[#2F6FED] bg-blue-50" : "border-[#e2e8f0] bg-white hover:border-[#2F6FED]/50",
              )}
            >
              <ArrowRightLeft className={cn("w-5 h-5 mt-0.5 flex-shrink-0", modoEscolhido === "movimentar" ? "text-[#2F6FED]" : "text-[#64748b]")} />
              <div>
                <div className="text-sm font-semibold text-[#0f172a]">Alterar Responsável</div>
                <div className="text-xs text-[#64748b] mt-0.5">Altere o responsável de um card já existente via link da HubSpot.</div>
              </div>
            </button>

            <button
              type="button"
              onClick={() => {
                setModoEscolhido("criar");
                setMovimentacaoEmMassa(false);
                setMessage(null);
                setHubLink("");
              }}
              className={cn(
                "flex items-start gap-3 text-left p-4 rounded-lg border-2 transition-colors",
                modoEscolhido === "criar" ? "border-[#2F6FED] bg-blue-50" : "border-[#e2e8f0] bg-white hover:border-[#2F6FED]/50",
              )}
            >
              <UserPlus className={cn("w-5 h-5 mt-0.5 flex-shrink-0", modoEscolhido === "criar" ? "text-[#2F6FED]" : "text-[#64748b]")} />
              <div>
                <div className="text-sm font-semibold text-[#0f172a]">Movimentar Lead</div>
                <div className="text-xs text-[#64748b] mt-0.5">Informe os dados do cliente para cadastrar e movimentar um novo lead.</div>
              </div>
            </button>
          </div>
          {modoEscolhido && (
            <>
              <p className="mt-1 text-xs text-[#64748b]">
                {movimentacaoEmMassa
                  ? "Modo de alteração por link hub: Os links são lidos diretamente e os cards da HubSpot terão o responsável do card alterado para o colaborador selecionado. Pode ser feito o ajuste "
                  : "Modo individual: informe os dados do cliente para registrar a movimentação, sistema fará a busca do card e caso ele localize o card e valide que o card atende aos critérios estipulados fará a movimentação. Caso não o localize vai cadastra-lo (Para cadastro o campo e-mail é obrigatório)."}
              </p>

              {restringirDestinoAoTimeSupervisor && (
                <div className="rounded-md bg-blue-50 px-3 py-2 text-xs text-blue-800" role="note">
                  {movimentacaoEmMassa ? (
                    <>
                      Como supervisor, você só pode direcionar movimentações por Link Hub para assessores da sua equipe (<strong>{supervisorTeam}</strong>).
                    </>
                  ) : (
                    <>
                      Como supervisor, você só pode movimentar leads para assessores da sua equipe (<strong>{supervisorTeam}</strong>).
                    </>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {movimentacaoEmMassa && (
                  <div className="md:col-span-2">
                    <label className="block text-sm font-medium text-[#0f172a] mb-1">Links HubSpot *</label>
                    <textarea
                      value={hubLink}
                      onChange={(e) => setHubLink(e.target.value)}
                      className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg resize-y"
                      rows={4}
                      placeholder="Cole um link HubSpot por linha (máx. 50)"
                      required={movimentacaoEmMassa}
                    />
                    <p className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800" role="note">
                      Certifique-se de que os links informados estão corretos antes da alteração do responsável para o colaborador{" "}
                      {assessoresDisponiveis.find((assessor) => assessor.id === assessorId)?.nome || "[Selecione um colaborador]"}.
                    </p>
                  </div>
                )}

                {!movimentacaoEmMassa && (
                  <>
                    <div>
                      <label className="block text-sm font-medium text-[#0f172a] mb-1">Nome *</label>
                      <input type="text" value={firstName} onChange={(e) => setFirstName(e.target.value)} className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg" required />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-[#0f172a] mb-1">Sobrenome *</label>
                      <input type="text" value={lastName} onChange={(e) => setLastName(e.target.value)} className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg" required />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-[#0f172a] mb-1">E-mail</label>
                      <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg" />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-[#0f172a] mb-1">Origem do Lead</label>
                      <select value={origem} onChange={(e) => setOrigem(e.target.value)} className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg">
                        <option value="">Selecionar origem</option>
                        <option value="discadora">Discadora</option>
                        <option value="cat">CAT</option>
                        <option value="indicacao">Indicação</option>
                        <option value="trafego_pago">Marketing</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-[#0f172a] mb-1">Telefone *</label>
                      <div className="flex items-center">
                        <span className="px-3 py-2 bg-[#f1f5f9] border border-r-0 border-[#e2e8f0] rounded-l-lg text-sm text-[#64748b]">+55</span>
                        <input
                          type="tel"
                          value={telefone}
                          onChange={(e) => setTelefone(formatPhoneInput(e.target.value))}
                          onBlur={() => telefone && setTelefone(formatPhoneInput(telefone))}
                          className="w-full px-3 py-2 border border-[#e2e8f0] rounded-r-lg"
                          placeholder="(00) 00000-0000"
                          required
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-[#0f172a] mb-1">CPF</label>
                      <input type="text" value={cpf} onChange={(e) => setCpf(e.target.value)} onBlur={() => cpf && setCpf(formatCPF(cpf))} className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg" />
                    </div>
                  </>
                )}

                <div>
                  <label
                    className="block text-sm font-medium text-[#0f172a] mb-1"
                    title={
                      restringirDestinoAoTimeSupervisor
                        ? movimentacaoEmMassa
                          ? "Supervisores só podem movimentar por Link Hub para a própria equipe."
                          : "Supervisores só podem movimentar leads para a própria equipe."
                        : undefined
                    }
                  >
                    Equipe Destino *
                  </label>
                  <select value={equipe} onChange={(e) => setEquipe(e.target.value)} className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg" required disabled={loadingEscopo || restringirDestinoAoTimeSupervisor}>
                    <option value="" disabled>
                      {loadingEscopo ? "Carregando..." : equipesDisponiveis.length === 0 ? "Nenhuma equipe disponível" : "Selecione equipe"}
                    </option>
                    {equipesDisponiveis.map((nome) => (
                      <option key={nome} value={nome}>
                        {nome}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium text-[#0f172a] mb-1">Assessor Destino *</label>
                  <select value={assessorId} onChange={(e) => setAssessorId(e.target.value)} className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg" required disabled={loadingEscopo}>
                    <option value="" disabled>
                      {loadingEscopo ? "Carregando..." : assessoresDisponiveis.length === 0 ? "Nenhum assessor disponível" : "Selecione colaborador"}
                    </option>
                    {assessoresDisponiveis.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.nome}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-2">
                  <label
                    htmlFor="mov-produto"
                    className="block text-sm font-medium text-[#0f172a] mb-1"
                    title={produtoConfig.allowChange ? "Esta equipe permite escolher entre os produtos listados." : "O produto é definido automaticamente pela equipe selecionada."}
                  >
                    Produto {!produtoConfig.allowChange && <span className="text-[#94a3b8]">(definido pela equipe)</span>}
                  </label>

                  {produtoConfig.allowChange ? (
                    <select id="mov-produto" value={produto} onChange={(e) => setProduto(e.target.value)} className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg" disabled={!equipe} required>
                      <option value="" disabled>
                        {equipe ? "Selecione o produto" : "Selecione a equipe primeiro"}
                      </option>
                      {produtoConfig.options.map((opt) => (
                        <option key={opt} value={opt}>
                          {maskProduct(opt)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="mov-produto"
                      type="text"
                      value={equipe ? maskProduct(produto) : ""}
                      readOnly
                      className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg bg-[#f8fafc] text-[#475569] cursor-not-allowed"
                      placeholder={equipe ? "" : "Selecione a equipe primeiro"}
                    />
                  )}

                  {produtoConfig.allowChange && equipe && (
                    <p className="mt-1 text-xs text-[#64748b]">
                      A equipe <strong>{equipe}</strong> pode alternar entre: {produtoConfig.options.map(maskProduct).join(" / ")}.
                    </p>
                  )}
                </div>
              </div>

              {escopoError && (
                <div className="p-3 rounded-lg text-sm bg-red-50 text-red-700" role="status">
                  Erro ao carregar escopo: {escopoError}
                </div>
              )}

              {message && (
                <div
                  className={cn("p-3 rounded-lg text-sm", message.type === "success" ? "bg-green-50 text-green-700" : "bg-red-50 text-red-700")}
                  role="status"
                >
                  {message.text}
                </div>
              )}

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={loading || loadingEscopo}
                  className="bg-[#2F6FED] text-white px-6 py-2 rounded-lg font-semibold flex items-center gap-2 hover:bg-[#2F6FED]/90 transition-colors disabled:opacity-50"
                >
                  {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                  {loading ? "Enviando..." : movimentacaoEmMassa ? "Registrar mudança de responsável" : "Registrar Movimentação"}
                </button>
              </div>
            </>
          )}
        </form>
      </div>

      <div className="card p-5">
        <div className="flex flex-wrap justify-between items-center mb-4 gap-2">
          <h2 className="text-lg font-bold text-[#0f172a]">Histórico</h2>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={loadUserHistory}
              disabled={loadingHistory}
              className="text-sm bg-[#f1f5f9] px-3 py-1 rounded flex items-center gap-1 hover:bg-[#e2e8f0] disabled:opacity-50"
              title="Recarregar o histórico"
            >
              <RefreshCw className={cn("w-3 h-3", loadingHistory && "animate-spin")} /> Atualizar
            </button>
            <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm">
              {statusOptions.map((s) => (
                <option key={s} value={s}>
                  {s === "todos" ? "Todos" : s.charAt(0).toUpperCase() + s.slice(1)}
                </option>
              ))}
            </select>
            <input type="date" value={filterDataInicio} onChange={(e) => setFilterDataInicio(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Data inicial" />
            <span className="text-sm text-[#64748b]">até</span>
            <input type="date" value={filterDataFim} onChange={(e) => setFilterDataFim(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Data final" />
            <button onClick={exportHistory} className="text-sm bg-[#f1f5f9] px-3 py-1 rounded flex items-center gap-1 hover:bg-[#e2e8f0]">
              <Download className="w-3 h-3" /> Exportar
            </button>
            <button onClick={clearHistory} className="text-sm bg-red-50 text-red-700 px-3 py-1 rounded flex items-center gap-1 hover:bg-red-100">
              <X className="w-3 h-3" /> Limpar
            </button>
          </div>
        </div>
        {loadingHistory ? (
          <div className="flex justify-center py-8">
            <Loader2 className="w-6 h-6 animate-spin text-[#2F6FED]" />
          </div>
        ) : filteredMovements.length === 0 ? (
          <div className="text-center py-8 text-[#64748b]">Nenhuma movimentação registrada no período</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="simple-table">
              <thead>
                <tr>
                  <th>Data/Hora</th>
                  <th>Cliente</th>
                  <th>Contato</th>
                  <th>Status</th>
                  <th>Obs. Comercial</th>
                  {podeEditarDadosHistorico && <th className="w-48 text-center">Ações</th>}
                </tr>
              </thead>
              <tbody>
                {filteredMovements.map((m) => {
                  const info = getStatusInfo(m.status);
                  const habilitadoEdicao = podeEditarItemHistorico(m);
                  const habilitadoReprocessar = statusPermiteReprocessar(m);
                  return (
                    <tr key={m.id}>
                      <td className="whitespace-nowrap align-top">
                        {new Date(m.timestamp).toLocaleString("pt-BR")}
                      </td>
                      <td className="align-top">
                        <div>{m.cliente}</div>
                        <LinkHubSpotCaso link={m.link} />
                      </td>
                      <td className="align-top">
                        <div>{m.telefone}</div>
                        <div className="text-[#64748b]">{m.email}</div>
                        <small className="text-[#94a3b8]">{m.cpf}</small>
                      </td>
                      <td className="align-top">
                        <span className={cn("badge", info.className)} title={m.hubspot?.mensagem || info.label}>
                          {info.icon} {info.label}
                        </span>
                      </td>
                      <td className="max-w-md align-top" title={m.observacao_sales_ops || ""}>
                        <div
                          className={cn(
                            "rounded-md px-3 py-2 text-sm whitespace-pre-wrap break-words",
                            m.observacao_sales_ops
                              ? "bg-amber-50 border border-amber-200 text-amber-900 font-medium"
                              : "bg-gray-50 border border-dashed border-gray-300 text-gray-400 italic",
                          )}
                        >
                          {m.observacao_sales_ops || "Sem observação"}
                        </div>
                      </td>
                      {podeEditarDadosHistorico && (
                        <td className="text-center align-top">
                          <div className="flex items-center justify-center gap-1.5 flex-wrap">
                            {habilitadoEdicao ? (
                              <button
                                type="button"
                                onClick={() => openEditHistory(m)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-[#eff6ff] text-[#2F6FED] hover:bg-[#dbeafe] text-xs font-semibold transition-colors"
                                title="Corrigir dados do cliente"
                              >
                                <Edit2 className="w-3.5 h-3.5" /> Corrigir
                              </button>
                            ) : (
                              <span
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-gray-50 text-[#94a3b8] text-xs font-semibold cursor-not-allowed"
                                title="Correção bloqueada para este status (concluído, bloqueado, suporte ou coordenador)"
                              >
                                <Lock className="w-3.5 h-3.5" /> Bloqueado
                              </span>
                            )}

                            {habilitadoReprocessar ? (
                              <button
                                type="button"
                                onClick={() => setReprocessingItem(m)}
                                disabled={reprocessing}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-amber-50 text-amber-700 hover:bg-amber-100 border border-amber-200 text-xs font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                                title="Reprocessar o caso (mantém os dados já corrigidos)"
                              >
                                <RotateCcw className="w-3.5 h-3.5" /> Reprocessar
                              </button>
                            ) : (
                              <span
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-gray-50 text-[#94a3b8] text-xs font-semibold cursor-not-allowed"
                                title="Reprocessamento permitido apenas para status erro, bloqueado, aviso, suporte ou fora do pipeline"
                              >
                                <RotateCcw className="w-3.5 h-3.5" /> Reprocessar
                              </span>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <EditModal
        isOpen={editingHistory !== null}
        onClose={closeEditHistory}
        title={`Editar dados do cliente — Ticket #${editingHistory?.id_ticket_movimentacao ?? ""}`}
        onSave={salvarEdicaoHistorico}
        saving={savingHistory}
      >
        <div className="space-y-3">
          <div className="rounded-md bg-blue-50 border border-blue-200 px-3 py-2 text-xs text-blue-800" role="note">
            <strong>Atenção:</strong> apenas os dados do cliente podem ser alterados. A
            observação comercial e o status não podem ser modificados por esta ação. Casos
            com status <em>concluído</em>, <em>bloqueado</em>, <em>suporte</em> ou{" "}
            <em>coordenador</em> não são editáveis.
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-[#94a3b8] mb-0.5">Nome</label>
              <input
                type="text"
                value={editHistoryForm.nome_cliente_informado}
                onChange={(e) => setEditHistoryForm((prev) => ({ ...prev, nome_cliente_informado: e.target.value }))}
                className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
              />
            </div>
            <div>
              <label className="block text-xs text-[#94a3b8] mb-0.5">Sobrenome</label>
              <input
                type="text"
                value={editHistoryForm.sobrenome_cliente_informado}
                onChange={(e) => setEditHistoryForm((prev) => ({ ...prev, sobrenome_cliente_informado: e.target.value }))}
                className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
              />
            </div>
            <div>
              <label className="block text-xs text-[#94a3b8] mb-0.5">Telefone</label>
              <input
                type="text"
                value={editHistoryForm.telefone_cliente_informado}
                onChange={(e) => setEditHistoryForm((prev) => ({ ...prev, telefone_cliente_informado: e.target.value }))}
                onBlur={() =>
                  editHistoryForm.telefone_cliente_informado &&
                  setEditHistoryForm((prev) => ({
                    ...prev,
                    telefone_cliente_informado: formatPhoneInput(prev.telefone_cliente_informado),
                  }))
                }
                className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                placeholder="(00) 00000-0000"
              />
            </div>
            <div>
              <label className="block text-xs text-[#94a3b8] mb-0.5">E-mail</label>
              <input
                type="email"
                value={editHistoryForm.email_cliente_informado}
                onChange={(e) => setEditHistoryForm((prev) => ({ ...prev, email_cliente_informado: e.target.value }))}
                className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                placeholder="cliente@email.com"
              />
            </div>
            <div>
              <label className="block text-xs text-[#94a3b8] mb-0.5">CPF</label>
              <input
                type="text"
                value={editHistoryForm.cpf_cliente_informado}
                onChange={(e) => setEditHistoryForm((prev) => ({ ...prev, cpf_cliente_informado: e.target.value }))}
                onBlur={() =>
                  editHistoryForm.cpf_cliente_informado &&
                  setEditHistoryForm((prev) => ({
                    ...prev,
                    cpf_cliente_informado: formatCPF(prev.cpf_cliente_informado),
                  }))
                }
                className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                placeholder="000.000.000-00"
              />
            </div>
            <div>
              <label className="block text-xs text-[#94a3b8] mb-0.5">Origem</label>
              <input
                type="text"
                value={editHistoryForm.origem_cliente_informada}
                onChange={(e) => setEditHistoryForm((prev) => ({ ...prev, origem_cliente_informada: e.target.value }))}
                className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                placeholder="Discadora, CAT, Indicação..."
              />
            </div>
          </div>
        </div>
      </EditModal>

      <ReprocessModal
        isOpen={reprocessingItem !== null}
        onClose={() => setReprocessingItem(null)}
        ticket={
          reprocessingItem
            ? {
                id_ticket_movimentacao: reprocessingItem.id_ticket_movimentacao,
                crm_origem: "CRM",
                tipo_solicitacao: "Movimentação",
                nome_cliente_informado: reprocessingItem.nome_cliente_informado,
                sobrenome_cliente_informado: reprocessingItem.sobrenome_cliente_informado,
                email_cliente_informado: reprocessingItem.email,
                telefone_cliente_informado: reprocessingItem.telefone,
                cpf_cliente_informado: reprocessingItem.cpf,
                origem_cliente_informada: reprocessingItem.origem,
                colaborador_origem_nome: reprocessingItem.usuario,
                equipe_origem_nome: "",
                colaborador_destino_nome: reprocessingItem.assessor,
                equipe_destino_nome: reprocessingItem.equipe,
                status_mapeamento: reprocessingItem.status,
                observacao_sales_ops: reprocessingItem.observacao_sales_ops,
                criado_em: reprocessingItem.timestamp,
                produto: reprocessingItem.produto ?? null,
                link: reprocessingItem.link ?? null,
              }
            : null
        }
        onConfirm={confirmarReprocessar}
        saving={reprocessing}
      />
    </div>
  );
}

// =====================================================================
// Busca Cliente
// =====================================================================
interface BuscaClienteResultado {
  found: boolean;
  divergente?: boolean;
  duplicado?: boolean;
  restrito?: boolean;
  equipeCliente?: string | null;
  motivo?: string | null;
  link?: string | null;
  contato?: {
    id: string;
    nome: string | null;
    email: string | null;
    telefone: string | null;
    cpf: string | null;
  };
  negocio?: {
    id?: string;
    nome: string | null;
    pipeline: string | null;
    pipelineNome: string | null;
    etapa: string | null;
    etapaNome: string | null;
  } | null;
  responsavel?: { nome: string | null; email: string | null; equipe?: string | null } | null;
}

function BuscaClienteTab() {
  const { currentUser: accessUser } = useAccessControl();
  const accessLevel = getSupportAccessLevel(accessUser);
  const isJuridico = accessLevel === LEVELS.JURIDICO;

  const [telefone, setTelefone] = useState("");
  const [cpf, setCpf] = useState("");
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [resultado, setResultado] = useState<BuscaClienteResultado | null>(null);
  const [buscou, setBuscou] = useState(false);
  const [enviandoSuporte, setEnviandoSuporte] = useState(false);
  const [enviadoSuporte, setEnviadoSuporte] = useState(false);
  const [erroEnvioSuporte, setErroEnvioSuporte] = useState<string | null>(null);

  const handleEnviarSuporte = async () => {
    if (!resultado?.motivo) return;
    setEnviandoSuporte(true);
    setErroEnvioSuporte(null);
    try {
      const res = await fetch(`${API_BASE}/suporte/buscar-cliente/enviar-suporte`, {
        method: "POST",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify({
          telefone: telefone.replace(/\D/g, ""),
          cpf: cpf.replace(/\D/g, ""),
          email: email.trim(),
          motivo: resultado.motivo,
        }),
      });
      const data = await safeJson(res);
      if (!res.ok || !data.success) throw new Error(data.error || "Erro ao enviar para o suporte");
      setEnviadoSuporte(true);
    } catch (err: any) {
      setErroEnvioSuporte(err.message || "Erro ao enviar para o suporte");
    } finally {
      setEnviandoSuporte(false);
    }
  };

  const handleBuscar = async (e: React.FormEvent) => {
    e.preventDefault();
    const telefoneDigits = telefone.replace(/\D/g, "");
    const cpfDigits = cpf.replace(/\D/g, "");
    const emailLimpo = email.trim();

    if (!telefoneDigits && !cpfDigits && !emailLimpo) {
      setErro("Informe ao menos telefone, CPF ou e-mail.");
      return;
    }

    setLoading(true);
    setErro(null);
    setResultado(null);
    setBuscou(true);
    setEnviadoSuporte(false);
    setErroEnvioSuporte(null);

    try {
      const params = new URLSearchParams();
      if (telefoneDigits) params.set("telefone", telefoneDigits);
      if (cpfDigits) params.set("cpf", cpfDigits);
      if (emailLimpo) params.set("email", emailLimpo);

      const res = await fetch(`${API_BASE}/suporte/buscar-cliente?${params.toString()}`, { credentials: "include" });
      const data = await safeJson(res);
      if (!res.ok || !data.success) throw new Error(data.error || "Erro ao buscar cliente");
      setResultado(data.data as BuscaClienteResultado);
    } catch (err: any) {
      setErro(err.message || "Erro ao buscar cliente");
    } finally {
      setLoading(false);
    }
  };

  const showRestritoBlock = !!resultado?.restrito && !isJuridico && !resultado?.contato;

  return (
    <div className="space-y-6 animate-fade-in-up">
      <div className="card p-5">
        <h2 className="text-lg font-bold text-[#0f172a] mb-1">Busca Cliente</h2>
        <p className="text-xs text-[#64748b] mb-4">Procure um cliente na HubSpot por telefone, CPF ou e-mail. Preencha pelo menos um campo.</p>
        <form onSubmit={handleBuscar} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-sm font-medium text-[#0f172a] mb-1">Telefone</label>
              <div className="flex items-center">
                <span className="px-3 py-2 bg-[#f1f5f9] border border-r-0 border-[#e2e8f0] rounded-l-lg text-sm text-[#64748b]">+55</span>
                <input
                  type="tel"
                  value={telefone}
                  onChange={(e) => setTelefone(formatPhoneInput(e.target.value))}
                  onBlur={() => telefone && setTelefone(formatPhoneInput(telefone))}
                  className="w-full px-3 py-2 border border-[#e2e8f0] rounded-r-lg"
                  placeholder="(00) 00000-0000"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium text-[#0f172a] mb-1">CPF</label>
              <input
                type="text"
                value={cpf}
                onChange={(e) => setCpf(e.target.value)}
                onBlur={() => cpf && setCpf(formatCPF(cpf))}
                className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg"
                placeholder="000.000.000-00"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-[#0f172a] mb-1">E-mail</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg"
                placeholder="cliente@email.com"
              />
            </div>
          </div>

          {erro && (
            <div className="p-3 rounded-lg text-sm bg-red-50 text-red-700" role="status">
              {erro}
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={loading}
              className="bg-[#2F6FED] text-white px-6 py-2 rounded-lg font-semibold flex items-center gap-2 hover:bg-[#2F6FED]/90 transition-colors disabled:opacity-50"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
              {loading ? "Buscando..." : "Buscar"}
            </button>
          </div>
        </form>
      </div>

      {buscou && !loading && (
        <div className="card p-5">
          {!resultado?.found ? (
            <div className="text-center py-8 text-[#64748b]">Nenhum cliente encontrado com esses dados.</div>
          ) : showRestritoBlock ? (
            <div className="rounded-md bg-red-50 px-4 py-3 text-sm text-red-700 flex items-center gap-2" role="status">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              {resultado.motivo || `Cliente se encontra na equipe ${resultado.equipeCliente}. Fale com seu coordenador para obter mais informações do card.`}
            </div>
          ) : resultado.duplicado ? (
            <div className="space-y-3">
              <div className="rounded-md bg-amber-50 px-4 py-3 text-sm text-amber-800 flex items-center gap-2" role="status">
                <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                {resultado.motivo || "Caso duplicado: mais de um cadastro na HubSpot corresponde a esses dados."}
              </div>

              {enviadoSuporte ? (
                <div className="rounded-md bg-green-50 px-4 py-3 text-sm text-green-700 flex items-center gap-2" role="status">
                  <CheckCircle className="w-4 h-4 flex-shrink-0" />
                  Caso enviado para a esteira Suporte.
                </div>
              ) : (
                <>
                  {erroEnvioSuporte && (
                    <div className="p-3 rounded-lg text-sm bg-red-50 text-red-700" role="status">
                      {erroEnvioSuporte}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={handleEnviarSuporte}
                    disabled={enviandoSuporte}
                    className="bg-amber-600 text-white px-4 py-2 rounded-lg text-sm font-semibold flex items-center gap-2 hover:bg-amber-700 transition-colors disabled:opacity-50"
                  >
                    {enviandoSuporte ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                    {enviandoSuporte ? "Enviando..." : "Enviar ao Suporte"}
                  </button>
                </>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {resultado.restrito && resultado.motivo && (
                <div
                  className={cn(
                    "rounded-md px-3 py-2 text-xs border",
                    isJuridico ? "bg-blue-50 border-blue-200 text-blue-800" : "bg-amber-50 border-amber-200 text-amber-800",
                  )}
                  role="note"
                >
                  <strong>{isJuridico ? "Acesso jurídico:" : "Aviso:"}</strong> {resultado.motivo}
                </div>
              )}

              {resultado.divergente && resultado.motivo && !resultado.restrito && (
                <div className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800" role="note">
                  {resultado.motivo}
                </div>
              )}

              <div>
                <div className="text-xs text-[#94a3b8] mb-0.5">Nome</div>
                <div className="text-lg font-semibold text-[#0f172a]">{resultado.contato?.nome || "—"}</div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <div className="text-xs text-[#94a3b8] mb-0.5">Telefone</div>
                  <div className="text-[#0f172a]">{resultado.contato?.telefone || "—"}</div>
                </div>
                <div>
                  <div className="text-xs text-[#94a3b8] mb-0.5">E-mail</div>
                  <div className="text-[#0f172a] break-all">{resultado.contato?.email || "—"}</div>
                </div>
                <div>
                  <div className="text-xs text-[#94a3b8] mb-0.5">CPF</div>
                  <div className="text-[#0f172a]">{resultado.contato?.cpf || "—"}</div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2 border-t border-[#e2e8f0]">
                <div>
                  <div className="text-xs text-[#94a3b8] mb-0.5">Pipeline</div>
                  <div className="text-[#0f172a] font-medium">{resultado.negocio?.pipelineNome || "—"}</div>
                </div>
                <div>
                  <div className="text-xs text-[#94a3b8] mb-0.5">Etapa</div>
                  <div className="text-[#0f172a] font-medium">{resultado.negocio?.etapaNome || "—"}</div>
                </div>
                <div>
                  <div className="text-xs text-[#94a3b8] mb-0.5">Responsável</div>
                  <div className="text-[#0f172a] font-medium">{resultado.responsavel?.nome || "—"}</div>
                </div>
              </div>

              {resultado.link ? (
                <a
                  href={resultado.link}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 text-sm font-medium text-[#2F6FED] hover:underline"
                >
                  <ExternalLink className="w-4 h-4" />
                  Abrir card na HubSpot
                </a>
              ) : resultado.restrito && !isJuridico ? (
                <span className="inline-flex items-center gap-2 text-sm text-[#94a3b8]">
                  <Ban className="w-4 h-4" />
                  Link do card bloqueado — cliente pertence a outra equipe
                </span>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// =====================================================================
// Reportar
// =====================================================================
function ReportarTab() {
  const { currentUser } = useAppStore();
  const { currentUser: accessUser } = useAccessControl();
  const accessLevel = getSupportAccessLevel(accessUser);
  const isJuridico = accessLevel === LEVELS.JURIDICO;
  const isCoordOrAdmin = accessLevel >= LEVELS.COORDENADOR;
  const isSupervisor = accessLevel === LEVELS.SUPERVISAO;
  const isAssessorPlus = accessLevel === LEVELS.ASSESSOR_PLUS;

  const podeEditarDadosReporte = isSupervisor || isAssessorPlus || isCoordOrAdmin;

  const [titulo, setTitulo] = useState("");
  const [assunto, setAssunto] = useState("");
  const [descricao, setDescricao] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<{ text: string; type: string } | null>(null);
  const [reports, setReports] = useState<ReportItem[]>([]);
  const [filterStatus, setFilterStatus] = useState<string>("todos");
  const [filterDataInicio, setFilterDataInicio] = useState(getTodayString());
  const [filterDataFim, setFilterDataFim] = useState(getTodayString());
  const [loadingReports, setLoadingReports] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [editingReportData, setEditingReportData] = useState<ReportItem | null>(null);
  const [savingReportData, setSavingReportData] = useState(false);
  const [editReportForm, setEditReportForm] = useState({
    titulo: "",
    assunto: "",
    descricao: "",
  });
  const [reviewingReport, setReviewingReport] = useState<ReportItem | null>(null);
  const [reviewDescription, setReviewDescription] = useState("");
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [savingReview, setSavingReview] = useState(false);

  const [editingTicket, setEditingTicket] = useState<ReportItem | null>(null);
  const [editForm, setEditForm] = useState<{ status: ReportItem["status"]; observacao_sales_ops: string }>({
    status: "ENVIADO",
    observacao_sales_ops: "",
  });
  const [saving, setSaving] = useState(false);

  const loadUserReports = useCallback(async (showLoading = true) => {
    if (!currentUser?.email) {
      setLoadingReports(false);
      return;
    }
    try {
      if (showLoading) setLoadingReports(true);
      setLoadError(null);
      const res = await fetch(`${API_BASE}/suporte/ticket-suporte?solicitante_email=${encodeURIComponent(currentUser.email)}`, {
        credentials: "include",
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`Erro ${res.status}: ${res.statusText}`);
      const data = await safeJson(res);
      if (data.success && Array.isArray(data.data)) {
        const mapped: ReportItem[] = data.data.map((ticket: any) => ({
          id: `REP_${ticket.id_ticket_suporte}`,
          id_ticket_suporte: Number(ticket.id_ticket_suporte),
          data: ticket.criado_em,
          titulo: ticket.titulo || ticket.assunto || "",
          assunto: ticket.assunto || ticket.titulo || "",
          descricao: ticket.descricao || "",
          descricaoResumida: ticket.descricao ? (ticket.descricao.length > 200 ? ticket.descricao.substring(0, 200) + "..." : ticket.descricao) : "",
          solicitante: ticket.solicitante_nome,
          equipe: ticket.equipe_nome,
          status: (ticket.status || "ENVIADO") as ReportStatus,
          observacao_sales_ops: ticket.observacao_sales_ops || "",
          ultimaAtualizacao: ticket.atualizado_em || ticket.criado_em,
          revisoesSolicitadas: Number(ticket.revisoes_solicitadas) || 0,
        }));
        setReports(mapped);
      } else {
        setLoadError("Formato de resposta inesperado da API.");
      }
    } catch (err: any) {
      console.error("Erro ao carregar reportes:", err);
      setLoadError(err.message || "Erro desconhecido ao carregar reportes.");
    } finally {
      setLoadingReports(false);
    }
  }, [currentUser?.email]);

  useEffect(() => {
    if (!currentUser?.email) {
      setLoadingReports(false);
      return;
    }

    loadUserReports();
    const intervalId = setInterval(() => {
      if (document.visibilityState === "visible") loadUserReports(false);
    }, HISTORY_REFRESH_INTERVAL_MS);
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") loadUserReports(false);
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      clearInterval(intervalId);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [currentUser?.email, loadUserReports]);

  const statusReportePermiteEdicao = (r: ReportItem): boolean => {
    return !STATUS_REPORTE_BLOQUEIA_EDICAO.has(normalizeStatus(r.status));
  };

  const podeEditarItemReporte = (r: ReportItem): boolean =>
    podeEditarDadosReporte && statusReportePermiteEdicao(r);

  const openEditReportData = (r: ReportItem) => {
    setEditingReportData(r);
    setEditReportForm({
      titulo: r.titulo || "",
      assunto: r.assunto || "",
      descricao: r.descricao || "",
    });
  };

  const closeEditReportData = () => {
    setEditingReportData(null);
    setEditReportForm({ titulo: "", assunto: "", descricao: "" });
  };

  const openReviewModal = (report: ReportItem) => {
    setReviewingReport(report);
    setReviewDescription("");
    setReviewError(null);
  };

  const closeReviewModal = () => {
    setReviewingReport(null);
    setReviewDescription("");
    setReviewError(null);
  };

  const submitReviewRequest = async () => {
    if (!reviewingReport) return;
    const description = reviewDescription.trim();
    if (!description) {
      setReviewError("A descrição da revisão é obrigatória.");
      return;
    }

    setSavingReview(true);
    try {
      const res = await fetch(
        `${API_BASE}/suporte/tickets-suporte/${reviewingReport.id_ticket_suporte}/revisao`,
        {
          method: "POST",
          headers: getCsrfHeaders(),
          credentials: "include",
          body: JSON.stringify({ descricao: description }),
        },
      );
      const data = await safeJson(res);
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Não foi possível solicitar a revisão.");
      }

      closeReviewModal();
      await loadUserReports(false);
      setMessage({ text: "Revisão solicitada e notificada no Teams.", type: "success" });
    } catch (err: any) {
      setReviewError(err.message || "Erro ao solicitar revisão.");
    } finally {
      setSavingReview(false);
    }
  };

  const saveEditReportData = async () => {
    if (!editingReportData) return;
    if (!editReportForm.titulo.trim()) {
      setMessage({ text: "Título é obrigatório.", type: "error" });
      return;
    }
    if (!editReportForm.assunto.trim()) {
      setMessage({ text: "Assunto é obrigatório.", type: "error" });
      return;
    }
    if (!editReportForm.descricao.trim()) {
      setMessage({ text: "Descrição é obrigatória.", type: "error" });
      return;
    }

    setSavingReportData(true);
    try {
      const res = await fetch(`${API_BASE}/suporte/tickets-suporte/${editingReportData.id_ticket_suporte}`, {
        method: "PATCH",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify({
          titulo: editReportForm.titulo.trim(),
          assunto: editReportForm.assunto.trim(),
          descricao: editReportForm.descricao.trim(),
        }),
      });
      const data = await safeJson(res);
      if (!res.ok || !data.success) throw new Error(data.error || "Erro ao atualizar reporte.");

      setReports((prev) =>
        prev.map((r) =>
          r.id === editingReportData.id
            ? {
                ...r,
                titulo: editReportForm.titulo.trim(),
                assunto: editReportForm.assunto.trim(),
                descricao: editReportForm.descricao.trim(),
                descricaoResumida:
                  editReportForm.descricao.length > 200
                    ? editReportForm.descricao.substring(0, 200) + "..."
                    : editReportForm.descricao,
              }
            : r,
        ),
      );
      setMessage({ text: "Reporte atualizado.", type: "success" });
      closeEditReportData();
    } catch (err: any) {
      setMessage({ text: err.message || "Erro ao atualizar reporte.", type: "error" });
    } finally {
      setSavingReportData(false);
    }
  };

  const openEditModal = (ticket: ReportItem) => {
    setEditingTicket(ticket);
    setEditForm({ status: ticket.status, observacao_sales_ops: ticket.observacao_sales_ops || "" });
  };

  const closeEditModal = () => {
    setEditingTicket(null);
    setEditForm({ status: "ENVIADO", observacao_sales_ops: "" });
  };

  const saveEdit = async () => {
    if (!editingTicket) return;
    setSaving(true);
    try {
      const res = await fetch(`${API_BASE}/suporte/tickets-suporte/${editingTicket.id_ticket_suporte}`, {
        method: "PATCH",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify(editForm),
      });
      const data = await safeJson(res);
      if (!res.ok) throw new Error(data.error || "Erro ao atualizar");

      setReports((prev) =>
        prev.map((r) =>
          r.id === editingTicket.id
            ? { ...r, status: editForm.status, observacao_sales_ops: editForm.observacao_sales_ops }
            : r,
        ),
      );
      setMessage({ text: "Reporte atualizado com sucesso.", type: "success" });
      closeEditModal();
    } catch (err: any) {
      setMessage({ text: err.message, type: "error" });
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!titulo.trim()) {
      setMessage({ text: "Preencha o título", type: "error" });
      return;
    }
    if (!assunto || !descricao.trim()) {
      setMessage({ text: "Preencha assunto e descrição", type: "error" });
      return;
    }
    if (descricao.replace(/\n/g, "").length < 10) {
      setMessage({ text: "Descrição muito curta", type: "error" });
      return;
    }
    if (files.length === 0) {
      setMessage({ text: "Necessário 1 print para o envio", type: "error" });
      return;
    }

    setLoading(true);
    setMessage(null);

    try {
      const formData = new FormData();
      formData.append("titulo", titulo.trim());
      formData.append("assunto", assunto);
      formData.append("descricao", descricao);
      formData.append("solicitante_nome", currentUser?.nome || "");
      formData.append("solicitante_email", currentUser?.email || "");
      formData.append("equipe_nome", currentUser?.equipe || "");

      files.forEach((file) => formData.append("arquivos", file, file.name));

      const res = await fetch(`${API_BASE}/suporte/ticket-suporte`, {
        method: "POST",
        credentials: "include",
        headers: { "x-csrf-token": localStorage.getItem("csrfToken") || "" },
        body: formData,
      });

      const data = await safeJson(res);
      if (!res.ok) throw new Error(data.error || "Erro ao registrar ticket");

      setMessage({ text: "Reporte registado com sucesso.", type: "success" });
      setTitulo("");
      setAssunto("");
      setDescricao("");
      setFiles([]);
      const fileInput = document.getElementById("reportar-arquivos") as HTMLInputElement;
      if (fileInput) fileInput.value = "";

      await loadUserReports();
    } catch (err: any) {
      setMessage({ text: err.message, type: "error" });
    } finally {
      setLoading(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) setFiles(Array.from(e.target.files));
  };

  const removeFile = (index: number) => setFiles((prev) => prev.filter((_, i) => i !== index));

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      setFiles((prev) => [...prev, ...Array.from(e.dataTransfer.files)]);
      e.dataTransfer.clearData();
    }
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const cancelRequest = async (id: string) => {
    if (!confirm("Tem certeza que deseja cancelar esta solicitação?")) return;
    try {
      const numericId = id.replace("REP_", "");
      const res = await fetch(`${API_BASE}/suporte/tickets-suporte/${numericId}`, {
        method: "PATCH",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify({ status: "CANCELADO" }),
      });
      const data = await safeJson(res);
      if (!res.ok) throw new Error(data.error || "Erro ao cancelar solicitação");
      setMessage({ text: "Solicitação cancelada com sucesso.", type: "success" });
      await loadUserReports();
    } catch (err: any) {
      setMessage({ text: err.message, type: "error" });
    }
  };

  const exportReports = () => {
    if (reports.length === 0) return;
    const headers = ["Data", "Título", "Assunto", "Status", "Solicitante", "Equipe", "Obs. Comercial"];
    const rows = reports.map((r) =>
      [new Date(r.data).toLocaleString("pt-BR"), `"${r.titulo}"`, `"${r.assunto}"`, r.status, `"${r.solicitante}"`, `"${r.equipe}"`, `"${r.observacao_sales_ops}"`].join(";"),
    );
    const csv = [headers.join(";"), ...rows].join("\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `reportes_${new Date().toISOString().split("T")[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const filteredReports = reports.filter((r) => {
    const statusMatch = filterStatus === "todos" || r.status === filterStatus;
    if (!statusMatch) return false;
    return isWithinDateRange(r.data, filterDataInicio, filterDataFim);
  });
  const statusOptions = ["todos", "ENVIADO", "SUSPEITO", "CONCLUÍDO", "ERRO", "BLOQUEADO", "ANALISE", "REVISÃO", "CANCELADO"];

  const viewDetails = (report: ReportItem) => {
    const statusLabel = getStatusInfo(report.status).label;
    const dataFormatada = new Date(report.data).toLocaleString("pt-BR");
    const detalhes = `
Título: ${report.titulo}
Assunto: ${report.assunto}
Solicitante: ${report.solicitante || "Não informado"}
Equipe: ${report.equipe || "Não informada"}
Data de criação: ${dataFormatada}
Status: ${statusLabel}
${report.descricao ? `\nDescrição:\n${report.descricao}` : ""}
${report.observacao_sales_ops ? `\nObs. Comercial:\n${report.observacao_sales_ops}` : ""}
`.trim();
    alert(detalhes);
  };

  return (
    <div className="space-y-6 animate-fade-in-up">
      <div className="card p-5">
        <h2 className="text-lg font-bold text-[#0f172a] mb-4">Reportar Problema</h2>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="rep-titulo" className="block text-sm font-medium text-[#0f172a] mb-1">Título *</label>
            <input
              type="text"
              id="rep-titulo"
              value={titulo}
              onChange={(e) => setTitulo(e.target.value)}
              className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg"
              placeholder="Ex.: Erro ao carregar relatório"
              required
              maxLength={150}
            />
          </div>

          <div>
            <label htmlFor="rep-assunto" className="block text-sm font-medium text-[#0f172a] mb-1">Assunto</label>
            <select id="rep-assunto" value={assunto} onChange={(e) => setAssunto(e.target.value)} className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg" required>
              <option value="">Selecionar assunto</option>
              <option value="Discadora">Discadora</option>
              <option value="CRM">CRM</option>
              <option value="Dash">Dash</option>
              <option value="Acesso">Acessos</option>
              <option value="Reversao">Reversão</option>
              <option value="Outro">Outro</option>
            </select>
          </div>

          <div>
            <label htmlFor="rep-descricao" className="block text-sm font-medium text-[#0f172a] mb-1">Descrição</label>
            <textarea
              id="rep-descricao"
              value={descricao}
              onChange={(e) => setDescricao(e.target.value)}
              rows={5}
              className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg"
              required
            />
            <div className="text-right text-xs text-[#94a3b8] mt-1">{descricao.length}/1000</div>
          </div>

          <div>
            <span className="block text-sm font-medium text-[#0f172a] mb-1">
              Anexos <span className="text-red-500">*</span> <span className="text-xs text-[#64748b]">(obrigatório pelo menos 1 print)</span>
            </span>

            <div
              onDrop={handleDrop}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onClick={() => document.getElementById("reportar-arquivos")?.click()}
              className={cn(
                "flex flex-col items-center justify-center border-2 border-dashed rounded-lg p-6 cursor-pointer transition-colors",
                isDragging ? "border-[#2F6FED] bg-[#eff6ff]" : "border-[#cbd5e1] bg-[#f8fafc] hover:border-[#2F6FED] hover:bg-[#f0f7ff]",
              )}
            >
              <Upload className={cn("w-8 h-8 mb-2", isDragging ? "text-[#2F6FED]" : "text-[#94a3b8]")} />
              <p className="text-sm text-[#475569]">
                <span className="font-semibold text-[#2F6FED]">Clique para anexar</span> ou arraste os arquivos aqui
              </p>
              <p className="text-xs text-[#94a3b8] mt-1">PNG, JPG, PDF, DOC, XLS, ZIP (máx. 10 MB por arquivo)</p>
            </div>

            <input
              type="file"
              id="reportar-arquivos"
              multiple
              onChange={handleFileChange}
              className="hidden"
              accept="image/*,.pdf,.doc,.docx,.xls,.xlsx,.txt,.zip"
            />

            {files.length > 0 && (
              <ul className="mt-3 space-y-2">
                {files.map((f, idx) => (
                  <li key={idx} className="flex items-center justify-between bg-white border border-[#e2e8f0] rounded-lg p-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Paperclip className="w-4 h-4 text-[#64748b] flex-shrink-0" />
                      <div className="min-w-0">
                        <p className="text-sm text-[#0f172a] truncate">{f.name}</p>
                        <p className="text-xs text-[#94a3b8]">{(f.size / 1024).toFixed(0)} KB</p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        removeFile(idx);
                      }}
                      className="p-1 rounded hover:bg-red-50 text-red-500 hover:text-red-700 flex-shrink-0"
                      title="Remover arquivo"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {message && (
            <div className={cn("p-3 rounded-lg text-sm", message.type === "success" ? "bg-green-50 text-green-700" : "bg-red-50 text-red-700")} role="status">
              {message.text}
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={loading}
              className="bg-[#2F6FED] text-white px-6 py-2 rounded-lg font-semibold flex items-center gap-2 hover:bg-[#2F6FED]/90 transition-colors disabled:opacity-50"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              {loading ? "Enviando..." : "Enviar Reporte"}
            </button>
          </div>
        </form>
      </div>

      <div className="card p-5">
        <div className="flex flex-wrap justify-between items-center mb-4 gap-2">
          <h2 className="text-lg font-bold text-[#0f172a]">Meus Reportes</h2>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => loadUserReports()}
              disabled={loadingReports}
              className="text-sm bg-[#f1f5f9] px-3 py-1 rounded flex items-center gap-1 hover:bg-[#e2e8f0] disabled:opacity-50"
              title="Recarregar os reportes"
            >
              <RefreshCw className={cn("w-3 h-3", loadingReports && "animate-spin")} /> Atualizar
            </button>
            <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm">
              {statusOptions.map((s) => (
                <option key={s} value={s}>
                  {s === "todos" ? "Todos" : s}
                </option>
              ))}
            </select>
            <input type="date" value={filterDataInicio} onChange={(e) => setFilterDataInicio(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Data inicial" />
            <span className="text-sm text-[#64748b]">até</span>
            <input type="date" value={filterDataFim} onChange={(e) => setFilterDataFim(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Data final" />
            <button type="button" onClick={exportReports} className="text-sm bg-[#f1f5f9] px-3 py-1 rounded flex items-center gap-1 hover:bg-[#e2e8f0]">
              <Download className="w-3 h-3" /> Exportar
            </button>
          </div>
        </div>
        {loadError && <div className="p-3 rounded-lg text-sm bg-red-50 text-red-700 mb-4">Erro ao carregar reportes: {loadError}</div>}
        {loadingReports ? (
          <div className="flex justify-center py-8">
            <Loader2 className="w-6 h-6 animate-spin text-[#2F6FED]" />
          </div>
        ) : filteredReports.length === 0 ? (
          <div className="text-center py-8 text-[#64748b]">Nenhum reporte encontrado no período</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="simple-table">
              <thead>
                <tr>
                  <th>Data</th>
                  <th>Título</th>
                  <th>Obs. Comercial</th>
                  <th>Status</th>
                  <th>Ações</th>
                </tr>
              </thead>
              <tbody>
                {filteredReports.map((r) => {
                  const info = getStatusInfo(r.status);
                  const canCancel = r.status === "ENVIADO" || r.status === "REVISÃO";
                  const habilitadoEdicaoDados = podeEditarItemReporte(r);
                  const podeSolicitarRevisao =
                    (isSupervisor || isCoordOrAdmin) &&
                    normalizeStatus(r.status) === "concluido";
                  return (
                    <tr key={r.id}>
                      <td className="whitespace-nowrap">{new Date(r.data).toLocaleString("pt-BR")}</td>
                      <td>
                        <div>{r.titulo}</div>
                        {r.assunto && r.assunto !== r.titulo && <small className="text-[#94a3b8]">{r.assunto}</small>}
                      </td>
                      <td className="max-w-[200px] whitespace-pre-wrap break-words" title={r.observacao_sales_ops}>
                        {r.observacao_sales_ops || "—"}
                      </td>
                      <td>
                        <span className={cn("badge", info.className)}>
                          {info.icon} {info.label}
                        </span>
                      </td>
                      <td>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <button type="button" onClick={() => viewDetails(r)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap bg-[#eff6ff] text-[#2F6FED] hover:bg-[#dbeafe]" title="Ver detalhes">
                            <Eye className="w-3.5 h-3.5" /> Detalhes
                          </button>
                          {podeEditarDadosReporte &&
                            (habilitadoEdicaoDados ? (
                              <button
                                type="button"
                                onClick={() => openEditReportData(r)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap bg-[#eff6ff] text-[#2F6FED] hover:bg-[#dbeafe]"
                                title="Editar dados do reporte (título, assunto, descrição)"
                              >
                                <Edit2 className="w-3.5 h-3.5" /> Editar
                              </button>
                            ) : (
                              <span
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap bg-gray-50 text-[#94a3b8] cursor-not-allowed"
                                title="Edição bloqueada para este status (concluído, bloqueado ou cancelado)"
                              >
                                <Lock className="w-3.5 h-3.5" /> Bloqueado
                              </span>
                            ))}
                          {podeSolicitarRevisao && (
                            <button
                              type="button"
                              onClick={() => openReviewModal(r)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap bg-purple-50 text-purple-700 border border-purple-200 hover:bg-purple-100 disabled:cursor-not-allowed disabled:opacity-40"
                              title={`Solicitar revisão (${r.revisoesSolicitadas} solicitações anteriores)`}
                              aria-label={`Solicitar revisão do reporte ${r.id_ticket_suporte}`}
                            >
                              <RotateCcw className="w-3.5 h-3.5" /> Revisão
                            </button>
                          )}
                          {canCancel && !isJuridico && (
                            <button type="button" onClick={() => cancelRequest(r.id)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap bg-red-50 text-red-600 border border-red-200 hover:bg-red-100" title="Cancelar solicitação">
                              <Ban className="w-3.5 h-3.5" /> Cancelar
                            </button>
                          )}
                          {isCoordOrAdmin && (
                            <button
                              type="button"
                              onClick={() => openEditModal(r)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap bg-[#0f172a] text-white hover:bg-[#1e293b]"
                              title="Editar status e observação (SalesOps/Coordenador)"
                            >
                              <Save className="w-3.5 h-3.5" /> Status
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <EditModal
        isOpen={editingReportData !== null}
        onClose={closeEditReportData}
        title={`Editar dados do reporte #${editingReportData?.id_ticket_suporte ?? ""}`}
        onSave={saveEditReportData}
        saving={savingReportData}
      >
        <div className="space-y-3">
          <div className="rounded-md bg-blue-50 border border-blue-200 px-3 py-2 text-xs text-blue-800" role="note">
            <strong>Atenção:</strong> apenas os dados do reporte podem ser alterados.
            A observação comercial e o status não são modificáveis por esta ação.
            Casos com status <em>concluído</em>, <em>bloqueado</em> ou <em>cancelado</em>{" "}
            não são editáveis.
          </div>

          <div>
            <label className="block text-xs text-[#94a3b8] mb-0.5">Título</label>
            <input
              type="text"
              value={editReportForm.titulo}
              onChange={(e) => setEditReportForm((prev) => ({ ...prev, titulo: e.target.value }))}
              className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
              maxLength={150}
            />
          </div>

          <div>
            <label className="block text-xs text-[#94a3b8] mb-0.5">Assunto</label>
            <input
              type="text"
              value={editReportForm.assunto}
              onChange={(e) => setEditReportForm((prev) => ({ ...prev, assunto: e.target.value }))}
              className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
              maxLength={150}
            />
          </div>

          <div>
            <label className="block text-xs text-[#94a3b8] mb-0.5">Descrição</label>
            <textarea
              value={editReportForm.descricao}
              onChange={(e) => setEditReportForm((prev) => ({ ...prev, descricao: e.target.value }))}
              rows={5}
              className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm resize-y"
              maxLength={50000}
            />
          </div>
        </div>
      </EditModal>

      <EditModal
        isOpen={reviewingReport !== null}
        onClose={closeReviewModal}
        title={`Solicitar revisão do reporte #${reviewingReport?.id_ticket_suporte ?? ""}`}
        onSave={submitReviewRequest}
        saving={savingReview}
        saveLabel="Solicitar revisão"
      >
        <div className="space-y-3">
          <div className="rounded-md border border-purple-200 bg-purple-50 px-3 py-2 text-xs text-purple-800">
            A descrição atual será mantida. A nova descrição será acrescentada ao reporte.
            Solicitações anteriores: {reviewingReport?.revisoesSolicitadas ?? 0}.
          </div>
          <details className="rounded-md border border-[#e2e8f0] px-3 py-2">
            <summary className="cursor-pointer text-sm font-medium text-[#475569]">
              Ver descrição atual
            </summary>
            <p className="mt-2 whitespace-pre-wrap break-words text-sm text-[#64748b]">
              {reviewingReport?.descricao || "Sem descrição anterior."}
            </p>
          </details>
          <div>
            <label htmlFor="review-description" className="mb-1 block text-sm font-medium text-[#0f172a]">
              Nova descrição da revisão <span className="text-red-600">*</span>
            </label>
            <textarea
              id="review-description"
              value={reviewDescription}
              onChange={(event) => {
                setReviewDescription(event.target.value);
                setReviewError(null);
              }}
              rows={5}
              maxLength={50000}
              required
              aria-invalid={!!reviewError}
              className="w-full resize-y rounded-lg border border-[#e2e8f0] px-3 py-2 text-sm focus:border-[#2F6FED] focus:outline-none focus:ring-1 focus:ring-[#2F6FED]"
              placeholder="Descreva o motivo da revisão..."
            />
            {reviewError && (
              <p className="mt-1 text-sm text-red-600" role="alert">{reviewError}</p>
            )}
          </div>
        </div>
      </EditModal>

      <EditModal
        isOpen={editingTicket !== null}
        onClose={closeEditModal}
        title={`Editar Reporte #${editingTicket?.id_ticket_suporte || ""}`}
        onSave={saveEdit}
        saving={saving}
      >
        <div>
          <label className="block text-sm font-medium text-[#0f172a] mb-2">Status</label>
          <select
            value={editForm.status}
            onChange={(e) =>
              setEditForm((prev) => ({ ...prev, status: e.target.value as ReportItem["status"] }))
            }
            className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg text-sm"
          >
            <option value="ENVIADO">Enviado</option>
            <option value="SUSPEITO">Suspeito</option>
            <option value="CONCLUÍDO">Concluído</option>
            <option value="ERRO">Erro</option>
            <option value="BLOQUEADO">Bloqueado</option>
            <option value="ANALISE">Análise</option>
            <option value="REVISÃO">Revisão</option>
            <option value="CANCELADO">Cancelado</option>
          </select>
        </div>
        <div>
          <label className="block text-sm font-medium text-[#0f172a] mb-2">Observação SalesOps</label>
          <textarea
            value={editForm.observacao_sales_ops}
            onChange={(e) => setEditForm((prev) => ({ ...prev, observacao_sales_ops: e.target.value }))}
            rows={5}
            className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg text-sm resize-none"
            placeholder="Digite a observação..."
          />
        </div>
      </EditModal>
    </div>
  );
}

// =====================================================================
// SalesOps (abas)
// =====================================================================
function SalesOpsTab() {
  const [subTab, setSubTab] = useState<"movimentacoes" | "reportes" | "juridico">("reportes");
  return (
    <div className="space-y-4">
      <div className="flex gap-2 border-b border-[#e2e8f0] pb-2">
        {[
          { id: "reportes", label: "Reportes" },
          { id: "movimentacoes", label: "Movimentações" },
          { id: "juridico", label: "Movi. Jurídico" },
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setSubTab(tab.id as typeof subTab)}
            className={cn("filter-pill", subTab === tab.id && "active")}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {subTab === "movimentacoes" && <MovimentacoesSuporteTab />}
      {subTab === "reportes" && <ReportesSuporteTab />}
      {subTab === "juridico" && <MovimentacoesJuridicoSalesOpsTab />}
    </div>
  );
}

// =====================================================================
// SalesOps - Movimentações do time Jurídico
// =====================================================================
function getJuridicoStatusLabel(item: JuridicoMovementHistoryItem): string {
  if (item.status === "movimentado") return "Movimentado";
  if (item.status === "processando") return "Processando";
  if (item.status === "bloqueado") return "Bloqueado";
  if (item.status === "erro") return "Erro";
  return item.ticketStatus || item.status;
}

function MovimentacoesJuridicoSalesOpsTab() {
  const [items, setItems] = useState<JuridicoMovementHistoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterDataInicio, setFilterDataInicio] = useState(getTodayString());
  const [filterDataFim, setFilterDataFim] = useState(getTodayString());

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const all: JuridicoMovementHistoryItem[] = [];
      let page = 1;
      let hasMore = true;
      // Busca todas as páginas do período (limite de segurança de 50 páginas)
      while (hasMore && page <= 50) {
        const params = new URLSearchParams({ page: String(page), limit: "200", escopo: "todos" });
        if (filterDataInicio) params.set("dataInicio", filterDataInicio);
        if (filterDataFim) params.set("dataFim", filterDataFim);
        const response = await fetch(
          `${API_BASE}/suporte/movimentacao-juridico/historico?${params.toString()}`,
          { credentials: "include", cache: "no-store" },
        );
        const data = await safeJson(response);
        if (!response.ok || !data.success) {
          throw new Error(data.error || `Erro HTTP ${response.status}`);
        }
        const pageItems = Array.isArray(data.data) ? data.data : [];
        all.push(...pageItems);
        hasMore = Boolean(data.pagination?.hasMore) && pageItems.length > 0;
        page += 1;
      }
      setItems(all);
    } catch (err: any) {
      setError(err?.message || "Falha ao carregar as movimentações jurídicas.");
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [filterDataInicio, filterDataFim]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const filtered = useMemo(
    () => items.filter((item) => isWithinDateRange(item.createdAt, filterDataInicio, filterDataFim)),
    [items, filterDataInicio, filterDataFim],
  );

  const exportar = () => {
    if (filtered.length === 0) return;
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const headers = ["Data/Hora", "Ticket", "Solicitante", "E-mail", "Deal ID", "Status", "Etapa bloqueada", "Resultado", "Link HubSpot"];
    const rows = filtered.map((item) => [
      item.createdAt ? new Date(item.createdAt).toLocaleString("pt-BR") : "",
      item.ticketId,
      item.solicitanteNome,
      item.solicitanteEmail,
      item.dealId,
      getJuridicoStatusLabel(item),
      item.etapabloqueada,
      item.message,
      item.link || item.safeLink,
    ].map(esc).join(";"));
    const csv = "\uFEFF" + [headers.join(";"), ...rows].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `movimentacoes-juridico_${filterDataInicio || "inicio"}_${filterDataFim || "fim"}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="card p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-bold text-[#0f172a]">Movimentações do Jurídico</h2>
          <p className="text-xs text-[#64748b]">{filtered.length} solicitação(ões) no período</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input type="date" value={filterDataInicio} onChange={(e) => setFilterDataInicio(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Data inicial" />
          <span className="text-sm text-[#64748b]">até</span>
          <input type="date" value={filterDataFim} onChange={(e) => setFilterDataFim(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Data final" />
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="flex items-center gap-1 rounded bg-[#f1f5f9] px-3 py-1 text-sm hover:bg-[#e2e8f0] disabled:opacity-50"
            title="Atualizar"
          >
            <RefreshCw className={cn("h-3 w-3", loading && "animate-spin")} /> Atualizar
          </button>
          <button
            type="button"
            onClick={exportar}
            disabled={loading || filtered.length === 0}
            className="flex items-center gap-1 rounded bg-[#2F6FED] px-3 py-1 text-sm font-semibold text-white hover:bg-[#2F6FED]/90 disabled:opacity-50"
            title="Exportar dados do período (CSV)"
          >
            <Download className="h-3 w-3" /> Exportar
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">{error}</div>
      )}

      {loading && items.length === 0 ? (
        <div className="flex justify-center py-8">
          <Loader2 className="h-6 w-6 animate-spin text-[#2F6FED]" />
        </div>
      ) : filtered.length === 0 ? (
        <p className="py-8 text-center text-sm text-[#64748b]">Nenhuma movimentação jurídica no período selecionado.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[800px] text-left text-sm">
            <thead>
              <tr className="border-b border-[#e2e8f0] text-xs uppercase text-[#64748b]">
                <th className="px-3 py-2 font-semibold">Data</th>
                <th className="px-3 py-2 font-semibold">Solicitante</th>
                <th className="px-3 py-2 font-semibold">Card HubSpot</th>
                <th className="px-3 py-2 font-semibold">Status</th>
                <th className="px-3 py-2 font-semibold">Resultado</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((item) => {
                const isBlocked = item.status === "bloqueado";
                const isError = item.status === "erro";
                return (
                  <tr key={item.ticketId} className="border-b border-[#f1f5f9] align-top">
                    <td className="whitespace-nowrap px-3 py-3 text-[#475569]">
                      {item.createdAt ? new Date(item.createdAt).toLocaleString("pt-BR") : "—"}
                    </td>
                    <td className="px-3 py-3 text-[#0f172a]">
                      {item.solicitanteNome || "—"}
                      {item.solicitanteEmail && <div className="text-xs text-[#94a3b8]">{item.solicitanteEmail}</div>}
                    </td>
                    <td className="px-3 py-3">
                      {item.safeLink ? (
                        <a href={item.safeLink} target="_blank" rel="noopener noreferrer" className="text-[#2F6FED] underline">
                          {item.dealId ? `Abrir card #${item.dealId}` : "Abrir card"}
                        </a>
                      ) : (
                        <span className="break-all text-[#64748b]">{item.link || "Link indisponível"}</span>
                      )}
                      <div className="mt-1 text-xs text-[#94a3b8]">Ticket #{item.ticketId}</div>
                    </td>
                    <td className="px-3 py-3">
                      <span className={cn(
                        "inline-flex rounded-full px-2 py-1 text-xs font-semibold",
                        isBlocked && "bg-amber-100 text-amber-800",
                        isError && "bg-red-100 text-red-700",
                        !isBlocked && !isError && item.status !== "processando" && "bg-green-100 text-green-700",
                        item.status === "processando" && "bg-blue-100 text-blue-700",
                      )}>
                        {getJuridicoStatusLabel(item)}
                      </span>
                    </td>
                    <td className="max-w-md px-3 py-3 text-[#475569]">
                      {item.message || "—"}
                      {isBlocked && item.etapabloqueada && (
                        <div className="mt-1 text-xs font-medium text-amber-800">Etapa bloqueada: {item.etapabloqueada}</div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// =====================================================================
// EditModal
// =====================================================================
interface EditModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  onSave: () => void;
  saving: boolean;
  saveLabel?: string;
  onConcluir?: () => void;
  concluindo?: boolean;
  concluirDisabled?: boolean;
  concluirTitle?: string;
  onBloquear?: () => void;
  bloqueando?: boolean;
  bloquearDisabled?: boolean;
  bloquearTitle?: string;
  onReprocessar?: () => void;
  reprocessando?: boolean;
  reprocessarDisabled?: boolean;
  reprocessarTitle?: string;
}

function EditModal({
  isOpen,
  onClose,
  title,
  children,
  onSave,
  saving,
  saveLabel = "Salvar",
  onConcluir,
  concluindo = false,
  concluirDisabled = false,
  concluirTitle,
  onBloquear,
  bloqueando = false,
  bloquearDisabled = false,
  bloquearTitle,
  onReprocessar,
  reprocessando = false,
  reprocessarDisabled = false,
  reprocessarTitle,
}: EditModalProps) {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-3xl p-6 max-h-[90vh] overflow-y-auto">
        <div className="flex justify-between items-center mb-4">
          <h3 className="text-lg font-bold text-[#0f172a]">{title}</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-700">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="space-y-4">{children}</div>
        <div className="flex justify-end gap-3 mt-6 flex-wrap">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 border border-[#e2e8f0] rounded-lg text-sm font-medium text-[#475569] hover:bg-[#f1f5f9]"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={onSave}
            disabled={saving || concluindo || bloqueando || reprocessando}
            className="px-4 py-2 bg-[#2F6FED] text-white rounded-lg text-sm font-medium flex items-center gap-2 hover:bg-[#2F6FED]/90 disabled:opacity-50"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            {saving ? "Salvando..." : saveLabel}
          </button>
          {onBloquear && (
            <button
              type="button"
              onClick={onBloquear}
              disabled={saving || concluindo || bloqueando || reprocessando || bloquearDisabled}
              title={bloquearTitle}
              className="px-4 py-2 bg-amber-600 text-white rounded-lg text-sm font-medium flex items-center gap-2 hover:bg-amber-700 disabled:opacity-50"
            >
              {bloqueando ? <Loader2 className="w-4 h-4 animate-spin" /> : <Ban className="w-4 h-4" />}
              {bloqueando ? "Bloqueando..." : "Bloquear"}
            </button>
          )}
          {onReprocessar && (
            <button
              type="button"
              onClick={onReprocessar}
              disabled={saving || concluindo || bloqueando || reprocessando || reprocessarDisabled}
              title={reprocessarTitle}
              className="px-4 py-2 bg-purple-600 text-white rounded-lg text-sm font-medium flex items-center gap-2 hover:bg-purple-700 disabled:opacity-50"
            >
              {reprocessando ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
              {reprocessando ? "Reprocessando..." : "Reprocessar"}
            </button>
          )}
          {onConcluir && (
            <button
              type="button"
              onClick={onConcluir}
              disabled={saving || concluindo || bloqueando || reprocessando || concluirDisabled}
              title={concluirTitle}
              className="px-4 py-2 bg-green-600 text-white rounded-lg text-sm font-medium flex items-center gap-2 hover:bg-green-700 disabled:opacity-50"
            >
              {concluindo ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle className="w-4 h-4" />}
              {concluindo ? "Concluindo..." : "Concluir"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// ReprocessModal
// =====================================================================
interface ReprocessModalProps {
  isOpen: boolean;
  onClose: () => void;
  ticket: TicketMovimentacao | null;
  onConfirm: (params: { force: boolean; observacao: string }) => void;
  saving: boolean;
}

function ReprocessModal({ isOpen, onClose, ticket, onConfirm, saving }: ReprocessModalProps) {
  const [force, setForce] = useState(false);
  const [observacao, setObservacao] = useState("");

  useEffect(() => {
    if (isOpen) {
      setForce(false);
      setObservacao("");
    }
  }, [isOpen]);

  if (!isOpen || !ticket) return null;

  const escritaParcial = (() => {
    try {
      const parsed = JSON.parse(ticket.observacao_sales_ops || "{}");
      return Boolean(
        parsed?.hubspot?.resultadoParcial || parsed?.resultadoParcial || parsed?.requiresReconciliation || parsed?.hubspot?.requiresReconciliation,
      );
    } catch {
      return false;
    }
  })();

  const motivoAtual = extrairObservacaoCaso(ticket.observacao_sales_ops) || "—";

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg p-6">
        <div className="flex justify-between items-center mb-4">
          <h3 className="text-lg font-bold text-[#0f172a]">Reprocessar Movimentação #{ticket.id_ticket_movimentacao}</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-700">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="space-y-4">
          <div className="text-sm text-[#475569]">
            <div><strong>Status atual:</strong> {ticket.status_mapeamento}</div>
            <div><strong>Cliente:</strong> {`${ticket.nome_cliente_informado} ${ticket.sobrenome_cliente_informado}`.trim() || "—"}</div>
            <div><strong>Destino:</strong> {ticket.equipe_destino_nome} / {ticket.colaborador_destino_nome}</div>
          </div>

          <div className="rounded-md bg-gray-50 border border-[#e2e8f0] px-3 py-2 text-xs text-[#475569]">
            <strong>Motivo atual:</strong>
            <p className="mt-1 whitespace-pre-wrap break-words">{motivoAtual}</p>
          </div>

          {escritaParcial && (
            <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-800">
              <strong>Atenção:</strong> este ticket registrou gravação parcial no HubSpot. Verifique o estado atual do card e do contato no CRM antes de prosseguir. Ao continuar, marque a caixa abaixo para confirmar.
            </div>
          )}

          {escritaParcial && (
            <label className="flex items-center gap-2 text-sm text-[#0f172a]">
              <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} className="h-4 w-4 rounded border-[#cbd5e1] text-[#2F6FED] focus:ring-[#2F6FED]" />
              Confirmo que revisei o HubSpot e quero reprocessar mesmo assim
            </label>
          )}

          <div>
            <label className="block text-sm font-medium text-[#0f172a] mb-1">Observação (opcional)</label>
            <textarea
              value={observacao}
              onChange={(e) => setObservacao(e.target.value)}
              rows={3}
              placeholder="Ex.: ajustei o cadastro da colaboradora; pode reprocessar."
              className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg text-sm resize-none"
            />
          </div>
        </div>

        <div className="flex justify-end gap-3 mt-6">
          <button type="button" onClick={onClose} className="px-4 py-2 border border-[#e2e8f0] rounded-lg text-sm font-medium text-[#475569] hover:bg-[#f1f5f9]">
            Cancelar
          </button>
          <button
            type="button"
            onClick={() => onConfirm({ force, observacao })}
            disabled={saving || (escritaParcial && !force)}
            className="px-4 py-2 bg-[#2F6FED] text-white rounded-lg text-sm font-medium flex items-center gap-2 hover:bg-[#2F6FED]/90 disabled:opacity-50"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
            {saving ? "Reprocessando..." : "Reprocessar"}
          </button>
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// MovimentacoesSuporteTab (SalesOps)
// =====================================================================
function MovimentacoesSuporteTab() {
  const [tickets, setTickets] = useState<TicketMovimentacao[]>([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState<{ text: string; type: string } | null>(null);
  const [filterDataInicio, setFilterDataInicio] = useState(getTodayString());
  const [filterDataFim, setFilterDataFim] = useState(getTodayString());
  const [editingTicket, setEditingTicket] = useState<TicketMovimentacao | null>(null);

  const [editForm, setEditForm] = useState<{
    status_mapeamento: string;
    observacao_sales_ops: string;
    nome_cliente_informado: string;
    sobrenome_cliente_informado: string;
    email_cliente_informado: string;
    telefone_cliente_informado: string;
    cpf_cliente_informado: string;
    origem_cliente_informada: string;
  }>({
    status_mapeamento: "",
    observacao_sales_ops: "",
    nome_cliente_informado: "",
    sobrenome_cliente_informado: "",
    email_cliente_informado: "",
    telefone_cliente_informado: "",
    cpf_cliente_informado: "",
    origem_cliente_informada: "",
  });
  const [saving, setSaving] = useState(false);
  const [concluindo, setConcluindo] = useState(false);
  const [reprocessingTicket, setReprocessingTicket] = useState<TicketMovimentacao | null>(null);
  const [reprocessing, setReprocessing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [draggingTicketId, setDraggingTicketId] = useState<number | null>(null);
  const [dragOverColuna, setDragOverColuna] = useState<string | null>(null);

  const STATUS_REPROCESSAVEIS = new Set(["erro", "bloqueado", "aviso", "suporte", "fora_pipeline"]);

  const carregarTickets = async () => {
    try {
      const res = await fetch(`${API_BASE}/suporte/tickets-movimentacao?todos=1`, { credentials: "include" });
      const data = await safeJson(res);
      if (data.success) setTickets(data.data);
      else setMessage({ text: data.error || "Erro ao carregar tickets", type: "error" });
    } catch (err: any) {
      setMessage({ text: err.message || "Erro ao carregar tickets", type: "error" });
    } finally {
      setLoading(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await carregarTickets();
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    carregarTickets();
    const intervalId = setInterval(() => {
      if (document.visibilityState === "visible") carregarTickets();
    }, HISTORY_REFRESH_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, []);

  const openEditModal = (ticket: TicketMovimentacao) => {
    setEditingTicket(ticket);
    const observacao = extrairObservacaoCaso(ticket.observacao_sales_ops);
    setEditForm({
      status_mapeamento: ticket.status_mapeamento || "pendente",
      observacao_sales_ops: observacao,
      nome_cliente_informado: ticket.nome_cliente_informado || "",
      sobrenome_cliente_informado: ticket.sobrenome_cliente_informado || "",
      email_cliente_informado: ticket.email_cliente_informado || "",
      telefone_cliente_informado: ticket.telefone_cliente_informado || "",
      cpf_cliente_informado: ticket.cpf_cliente_informado || "",
      origem_cliente_informada: ticket.origem_cliente_informada || "",
    });
  };

  const closeEditModal = () => {
    setEditingTicket(null);
    setEditForm({
      status_mapeamento: "",
      observacao_sales_ops: "",
      nome_cliente_informado: "",
      sobrenome_cliente_informado: "",
      email_cliente_informado: "",
      telefone_cliente_informado: "",
      cpf_cliente_informado: "",
      origem_cliente_informada: "",
    });
  };

  const saveEdit = async () => {
    if (!editingTicket) return;
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        nome_cliente_informado: editForm.nome_cliente_informado,
        sobrenome_cliente_informado: editForm.sobrenome_cliente_informado,
        email_cliente_informado: editForm.email_cliente_informado,
        telefone_cliente_informado: editForm.telefone_cliente_informado,
        cpf_cliente_informado: editForm.cpf_cliente_informado,
        origem_cliente_informada: editForm.origem_cliente_informada,
        observacao_sales_ops: editForm.observacao_sales_ops,
      };
      if (editingTicket.crm_origem !== "HUBSPOT_LINK") {
        payload.status_mapeamento = editForm.status_mapeamento;
      }

      const res = await fetch(`${API_BASE}/suporte/tickets-movimentacao/${editingTicket.id_ticket_movimentacao}`, {
        method: "PATCH",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify(payload),
      });
      const data = await safeJson(res);
      if (!res.ok) throw new Error(data.error || "Erro ao atualizar");

      setTickets((prev) =>
        prev.map((t) => {
          if (t.id_ticket_movimentacao !== editingTicket.id_ticket_movimentacao) return t;
          let novoObservacao;
          try {
            const current = JSON.parse(t.observacao_sales_ops || "{}");
            current.observacao = editForm.observacao_sales_ops;
            novoObservacao = JSON.stringify(current);
          } catch {
            novoObservacao = JSON.stringify({ observacao: editForm.observacao_sales_ops });
          }
          return {
            ...t,
            status_mapeamento: editingTicket.crm_origem === "HUBSPOT_LINK" ? t.status_mapeamento : editForm.status_mapeamento,
            nome_cliente_informado: editForm.nome_cliente_informado,
            sobrenome_cliente_informado: editForm.sobrenome_cliente_informado,
            email_cliente_informado: editForm.email_cliente_informado,
            telefone_cliente_informado: editForm.telefone_cliente_informado,
            cpf_cliente_informado: editForm.cpf_cliente_informado,
            origem_cliente_informada: editForm.origem_cliente_informada,
            observacao_sales_ops: novoObservacao,
          };
        }),
      );

      setMessage({ text: "Ticket atualizado com sucesso.", type: "success" });
      closeEditModal();
    } catch (err: any) {
      setMessage({ text: err.message, type: "error" });
    } finally {
      setSaving(false);
    }
  };

  const handleConcluir = async () => {
    if (!editingTicket) return;
    if (!confirm('Deseja concluir este caso? O status será alterado para "Concluído".')) return;
    setConcluindo(true);
    try {
      const payload: Record<string, unknown> = {
        nome_cliente_informado: editForm.nome_cliente_informado,
        sobrenome_cliente_informado: editForm.sobrenome_cliente_informado,
        email_cliente_informado: editForm.email_cliente_informado,
        telefone_cliente_informado: editForm.telefone_cliente_informado,
        cpf_cliente_informado: editForm.cpf_cliente_informado,
        origem_cliente_informada: editForm.origem_cliente_informada,
        observacao_sales_ops: editForm.observacao_sales_ops,
        status_mapeamento: "concluido",
      };

      const res = await fetch(`${API_BASE}/suporte/tickets-movimentacao/${editingTicket.id_ticket_movimentacao}`, {
        method: "PATCH",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify(payload),
      });
      const data = await safeJson(res);
      if (!res.ok) throw new Error(data.error || "Erro ao concluir");

      setTickets((prev) =>
        prev.map((t) => {
          if (t.id_ticket_movimentacao !== editingTicket.id_ticket_movimentacao) return t;
          let novoObservacao;
          try {
            const current = JSON.parse(t.observacao_sales_ops || "{}");
            current.observacao = editForm.observacao_sales_ops;
            novoObservacao = JSON.stringify(current);
          } catch {
            novoObservacao = JSON.stringify({ observacao: editForm.observacao_sales_ops });
          }
          return {
            ...t,
            status_mapeamento: "concluido",
            nome_cliente_informado: editForm.nome_cliente_informado,
            sobrenome_cliente_informado: editForm.sobrenome_cliente_informado,
            email_cliente_informado: editForm.email_cliente_informado,
            telefone_cliente_informado: editForm.telefone_cliente_informado,
            cpf_cliente_informado: editForm.cpf_cliente_informado,
            origem_cliente_informada: editForm.origem_cliente_informada,
            observacao_sales_ops: novoObservacao,
          };
        }),
      );

      setMessage({ text: "Caso concluído com sucesso.", type: "success" });
      closeEditModal();
      setTimeout(() => {
        carregarTickets();
      }, 1500);
    } catch (err: any) {
      setMessage({ text: err.message, type: "error" });
    } finally {
      setConcluindo(false);
    }
  };

  const moverTicketParaStatus = async (ticketId: number, novoStatus: string) => {
    const ticketAtual = tickets.find((t) => t.id_ticket_movimentacao === ticketId);
    if (!ticketAtual || ticketAtual.status_mapeamento === novoStatus) return;

    const statusAnterior = ticketAtual.status_mapeamento;
    setTickets((prev) =>
      prev.map((t) => (t.id_ticket_movimentacao === ticketId ? { ...t, status_mapeamento: novoStatus } : t)),
    );

    try {
      const res = await fetch(`${API_BASE}/suporte/tickets-movimentacao/${ticketId}`, {
        method: "PATCH",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify({ status_mapeamento: novoStatus }),
      });
      const data = await safeJson(res);
      if (!res.ok) throw new Error(data.error || "Erro ao mover ticket");
    } catch (err: any) {
      setTickets((prev) =>
        prev.map((t) => (t.id_ticket_movimentacao === ticketId ? { ...t, status_mapeamento: statusAnterior } : t)),
      );
      setMessage({ text: err.message || "Erro ao mover ticket", type: "error" });
    }
  };

  const openReprocessModal = (ticket: TicketMovimentacao) => setReprocessingTicket(ticket);
  const closeReprocessModal = () => setReprocessingTicket(null);

  const reprocessarTicket = async ({ force, observacao }: { force: boolean; observacao: string }) => {
    if (!reprocessingTicket) return;
    setReprocessing(true);
    try {
      const res = await fetch(`${API_BASE}/suporte/tickets-movimentacao/${reprocessingTicket.id_ticket_movimentacao}/reprocessar`, {
        method: "POST",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify({ force, observacao }),
      });
      const data = await safeJson(res);
      if (!res.ok) throw new Error(data.error || "Erro ao reprocessar");

      setTickets((prev) =>
        prev.map((t) =>
          t.id_ticket_movimentacao === reprocessingTicket.id_ticket_movimentacao ? { ...t, status_mapeamento: "pendente" } : t,
        ),
      );

      setMessage({ text: data.message || "Ticket reenfileirado para reprocessamento.", type: "success" });
      closeReprocessModal();
      setTimeout(() => {
        carregarTickets();
      }, 5000);
    } catch (err: any) {
      setMessage({ text: err.message, type: "error" });
    } finally {
      setReprocessing(false);
    }
  };

  const filteredTickets = tickets.filter((t) => isWithinDateRange(t.criado_em, filterDataInicio, filterDataFim));

  const ticketsPorColuna = useMemo(() => {
    const grupos: Record<string, TicketMovimentacao[]> = {};
    for (const coluna of MOVIMENTACOES_STATUS_COLUMNS) grupos[coluna] = [];
    for (const ticket of filteredTickets) {
      const status = ticket.status_mapeamento || "pendente";
      if (!grupos[status]) grupos[status] = [];
      grupos[status].push(ticket);
    }
    return grupos;
  }, [filteredTickets]);

  const colunasExibidas = MOVIMENTACOES_STATUS_COLUMNS.filter(
    (coluna) => MOVIMENTACOES_STATUS_COLUMNS_VISIVEIS.includes(coluna) || (ticketsPorColuna[coluna]?.length || 0) > 0,
  );

  if (loading)
    return (
      <div className="flex justify-center py-12">
        <Loader2 className="w-6 h-6 animate-spin text-[#2F6FED]" />
      </div>
    );

  return (
    <div className="space-y-4">
      {message && (
        <div className={cn("p-3 rounded-lg text-sm", message.type === "success" ? "bg-green-50 text-green-700" : "bg-red-50 text-red-700")}>
          {message.text}
        </div>
      )}
      <div className="card p-5">
        <div className="flex flex-wrap justify-between items-center mb-4 gap-2">
          <h2 className="text-lg font-bold text-[#0f172a]">Movimentações (Suporte)</h2>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleRefresh}
              disabled={refreshing}
              className="px-3 py-1 rounded text-sm flex items-center gap-1 bg-[#f1f5f9] text-[#475569] hover:bg-[#e2e8f0] transition-colors disabled:opacity-50"
              title="Recarregar a lista de movimentações"
            >
              <RefreshCw className={cn("w-3 h-3", refreshing && "animate-spin")} /> Atualizar
            </button>
            <input type="date" value={filterDataInicio} onChange={(e) => setFilterDataInicio(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Data inicial" />
            <span className="text-sm text-[#64748b]">até</span>
            <input type="date" value={filterDataFim} onChange={(e) => setFilterDataFim(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Data final" />
          </div>
        </div>

        {filteredTickets.length === 0 ? (
          <div className="text-center py-8 text-[#64748b]">Nenhum ticket de movimentação encontrado</div>
        ) : (
          <div className="kanban-scroll flex gap-3 overflow-x-auto pb-3">
            {colunasExibidas.map((coluna) => {
              const statusInfo = getStatusInfo(coluna);
              const ticketsColuna = ticketsPorColuna[coluna] || [];
              const isDragOver = dragOverColuna === coluna;
              return (
                <div
                  key={coluna}
                  className={cn(
                    "flex-1 min-w-[220px] h-[65vh] flex flex-col bg-[#f8fafc] rounded-lg border-2 transition-colors",
                    isDragOver ? "border-[#2F6FED] bg-blue-50" : "border-[#e2e8f0]",
                  )}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOverColuna(coluna);
                  }}
                  onDragLeave={() => setDragOverColuna((prev) => (prev === coluna ? null : prev))}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOverColuna(null);
                    const ticketId = Number(e.dataTransfer.getData("text/plain"));
                    if (ticketId) moverTicketParaStatus(ticketId, coluna);
                    setDraggingTicketId(null);
                  }}
                >
                  <div className="flex items-center justify-between px-3 py-2 border-b border-[#e2e8f0]">
                    <span className={cn("badge", statusInfo.className)}>
                      {statusInfo.icon} {statusInfo.label}
                    </span>
                    <span className="text-xs text-[#94a3b8] font-medium">{ticketsColuna.length}</span>
                  </div>
                  <div className="flex-1 p-2 space-y-2 overflow-y-auto">
                    {ticketsColuna.length === 0 ? (
                      <div className="text-center py-6 text-xs text-[#94a3b8]">Nenhum ticket</div>
                    ) : (
                      ticketsColuna.map((ticket) => (
                        <div
                          key={ticket.id_ticket_movimentacao}
                          draggable
                          onDragStart={(e) => {
                            e.dataTransfer.setData("text/plain", String(ticket.id_ticket_movimentacao));
                            e.dataTransfer.effectAllowed = "move";
                            setDraggingTicketId(ticket.id_ticket_movimentacao);
                          }}
                          onDragEnd={() => {
                            setDraggingTicketId(null);
                            setDragOverColuna(null);
                          }}
                          onClick={() => openEditModal(ticket)}
                          className={cn(
                            "w-full text-left bg-white border border-[#e2e8f0] rounded-lg p-3 cursor-grab active:cursor-grabbing hover:border-[#2F6FED] hover:shadow-sm transition-colors",
                            draggingTicketId === ticket.id_ticket_movimentacao && "opacity-40",
                          )}
                        >
                          <div className="flex items-center justify-between mb-1">
                            <span className="text-xs text-[#94a3b8]">#{ticket.id_ticket_movimentacao}</span>
                            <span className="text-xs text-[#94a3b8] whitespace-nowrap">
                              {new Date(ticket.criado_em).toLocaleDateString("pt-BR")}
                            </span>
                          </div>
                          <div className="text-sm font-medium text-[#0f172a]">
                            {ticket.nome_cliente_informado} {ticket.sobrenome_cliente_informado}
                          </div>
                          <div className="text-xs text-[#64748b]">{ticket.equipe_destino_nome}</div>
                          <LinkHubSpotCaso link={ticket.link} compacto />
                        </div>
                      ))
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <EditModal
        isOpen={editingTicket !== null}
        onClose={closeEditModal}
        title={`Movimentação #${editingTicket?.id_ticket_movimentacao || ""}`}
        onSave={saveEdit}
        saving={saving}
        onConcluir={handleConcluir}
        concluindo={concluindo}
        concluirDisabled={editingTicket?.status_mapeamento === "concluido"}
        concluirTitle={editingTicket?.status_mapeamento === "concluido" ? "Este caso já está concluído." : undefined}
      >
        {editingTicket &&
          (() => {
            const produtoInterno = (() => {
              if (editingTicket.produto) return editingTicket.produto;
              try {
                const parsed = JSON.parse(editingTicket.observacao_sales_ops || "{}");
                return parsed.produto || null;
              } catch {
                return null;
              }
            })();

            const isJuridicoBlocked = Boolean(
              editingTicket.isJuridicoBlocked || editingTicket.ruleApplied === "contact_has_juridico_deal",
            );

            const podeReprocessar =
              !isJuridicoBlocked && STATUS_REPROCESSAVEIS.has(String(editingTicket.status_mapeamento || "").toLowerCase());

            return (
              <div className="space-y-3 mb-4 pb-4 border-b border-[#e2e8f0] text-sm">
                <div className="text-xs font-semibold text-[#475569] uppercase tracking-wide">Informações do Cliente</div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-[#94a3b8] mb-0.5">Nome</label>
                    <input
                      type="text"
                      value={editForm.nome_cliente_informado}
                      onChange={(e) => setEditForm((prev) => ({ ...prev, nome_cliente_informado: e.target.value }))}
                      className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                      placeholder="Nome do cliente"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#94a3b8] mb-0.5">Sobrenome</label>
                    <input
                      type="text"
                      value={editForm.sobrenome_cliente_informado}
                      onChange={(e) => setEditForm((prev) => ({ ...prev, sobrenome_cliente_informado: e.target.value }))}
                      className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                      placeholder="Sobrenome do cliente"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#94a3b8] mb-0.5">Telefone</label>
                    <input
                      type="text"
                      value={editForm.telefone_cliente_informado}
                      onChange={(e) => setEditForm((prev) => ({ ...prev, telefone_cliente_informado: e.target.value }))}
                      className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                      placeholder="+55-11-90000-0000"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#94a3b8] mb-0.5">E-mail</label>
                    <input
                      type="email"
                      value={editForm.email_cliente_informado}
                      onChange={(e) => setEditForm((prev) => ({ ...prev, email_cliente_informado: e.target.value }))}
                      className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                      placeholder="cliente@email.com"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#94a3b8] mb-0.5">CPF</label>
                    <input
                      type="text"
                      value={editForm.cpf_cliente_informado}
                      onChange={(e) => setEditForm((prev) => ({ ...prev, cpf_cliente_informado: e.target.value }))}
                      className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                      placeholder="000.000.000-00"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#94a3b8] mb-0.5">Origem</label>
                    <input
                      type="text"
                      value={editForm.origem_cliente_informada}
                      onChange={(e) => setEditForm((prev) => ({ ...prev, origem_cliente_informada: e.target.value }))}
                      className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                      placeholder="Discadora, CAT, Indicação..."
                    />
                  </div>
                </div>

                <div>
                  <div className="text-xs text-[#94a3b8] mb-0.5">Equipe que precisa cadastrar</div>
                  <div className="text-[#0f172a] font-medium">
                    {editingTicket.equipe_destino_nome}
                    {editingTicket.colaborador_destino_nome ? ` / ${editingTicket.colaborador_destino_nome}` : ""}
                  </div>
                </div>

                {produtoInterno && (
                  <div>
                    <div className="text-xs text-[#94a3b8] mb-0.5">Produto</div>
                    <div className="text-[#0f172a]">{maskProduct(produtoInterno)}</div>
                  </div>
                )}

                {editingTicket.motivo_solicitacao && (
                  <div>
                    <div className="text-xs text-[#94a3b8] mb-0.5">Motivo</div>
                    <div className="text-[#0f172a] whitespace-pre-wrap break-words">{editingTicket.motivo_solicitacao}</div>
                  </div>
                )}

                {editingTicket.link && (
                  <div>
                    <a
                      href={editingTicket.link}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[#eff6ff] text-[#2F6FED] hover:bg-[#dbeafe] transition-colors"
                    >
                      <ExternalLink className="w-3 h-3" />
                      Ver card na HubSpot
                    </a>
                  </div>
                )}

                {isJuridicoBlocked && (
                  <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-800" role="note">
                    <strong>Bloqueio por regra Jurídica:</strong> o contato possui negócio no pipeline <em>Jurídico Auditoria de Ganho</em>. O
                    reprocessamento automático está desabilitado — encaminhe o caso ao time Jurídico para validação.
                  </div>
                )}

                {podeReprocessar && (
                  <button
                    type="button"
                    onClick={() => openReprocessModal(editingTicket)}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-medium bg-amber-50 text-amber-700 hover:bg-amber-100 transition-colors"
                  >
                    <RotateCcw className="w-3 h-3" /> Reprocessar este caso
                  </button>
                )}
              </div>
            );
          })()}

        <div>
          <label className="block text-sm font-medium text-[#0f172a] mb-2">Status</label>
          {editingTicket?.crm_origem === "HUBSPOT_LINK" ? (
            <div className="px-3 py-2 border border-[#e2e8f0] rounded-lg text-sm bg-[#f8fafc] text-[#475569]">
              <strong className="capitalize">{editForm.status_mapeamento}</strong>
              <span className="text-xs text-[#94a3b8] ml-2">— use o botão <strong>Concluir</strong> para finalizar manualmente</span>
            </div>
          ) : (
            <select
              value={editForm.status_mapeamento}
              onChange={(e) => setEditForm((prev) => ({ ...prev, status_mapeamento: e.target.value }))}
              className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg text-sm"
            >
              <option value="pendente">Pendente</option>
              <option value="processando">Processando</option>
              <option value="concluido">Concluído</option>
              <option value="suporte">Suporte</option>
              <option value="aviso">Aviso</option>
              <option value="erro">Erro</option>
              <option value="coordenador">Coordenador</option>
              <option value="bloqueado">Bloqueado</option>
            </select>
          )}
        </div>

        <div>
          <label className="block text-sm font-medium text-[#0f172a] mb-2">Observação SalesOps</label>
          <textarea
            value={editForm.observacao_sales_ops}
            onChange={(e) => setEditForm((prev) => ({ ...prev, observacao_sales_ops: e.target.value }))}
            rows={4}
            className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg text-sm resize-none"
            placeholder="Digite a observação..."
          />
        </div>
      </EditModal>

      <ReprocessModal
        isOpen={reprocessingTicket !== null}
        onClose={closeReprocessModal}
        ticket={reprocessingTicket}
        onConfirm={reprocessarTicket}
        saving={reprocessing}
      />
    </div>
  );
}

// =====================================================================
// ReportesSuporteTab
// =====================================================================
function ReportesSuporteTab() {
  const [tickets, setTickets] = useState<TicketSuporte[]>([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState<{ text: string; type: string } | null>(null);
  const [filterStatus, setFilterStatus] = useState<string>("todos");
  const [filterAssunto, setFilterAssunto] = useState<string>("todos");
  const [filterDataInicio, setFilterDataInicio] = useState(getTodayString());
  const [filterDataFim, setFilterDataFim] = useState(getTodayString());
  const [editingTicket, setEditingTicket] = useState<TicketSuporte | null>(null);
  const [editForm, setEditForm] = useState<{ status: string; observacao_sales_ops: string }>({ status: "", observacao_sales_ops: "" });
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [detalheTicket, setDetalheTicket] = useState<TicketSuporte | null>(null);

  const carregarReportes = async () => {
    try {
      const res = await fetch(`${API_BASE}/suporte/ticket-suporte?todos=1`, { credentials: "include" });
      const data = await safeJson(res);
      if (data.success) setTickets(data.data);
      else setMessage({ text: data.error || "Erro ao carregar reportes", type: "error" });
    } catch (err: any) {
      setMessage({ text: err.message || "Erro ao carregar reportes", type: "error" });
    } finally {
      setLoading(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await carregarReportes();
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    carregarReportes();
    const intervalId = setInterval(() => {
      if (document.visibilityState === "visible") carregarReportes();
    }, HISTORY_REFRESH_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, []);

  const assuntosDisponiveis = useMemo(() => {
    const assuntos = tickets.map((t) => t.assunto).filter(Boolean);
    return Array.from(new Set(assuntos)).sort();
  }, [tickets]);

  const openEditModal = (ticket: TicketSuporte) => {
    setEditingTicket(ticket);
    setEditForm({ status: ticket.status || "ENVIADO", observacao_sales_ops: ticket.observacao_sales_ops || "" });
  };

  const closeEditModal = () => {
    setEditingTicket(null);
    setEditForm({ status: "", observacao_sales_ops: "" });
  };

  const saveEdit = async () => {
    if (!editingTicket) return;
    setSaving(true);
    try {
      const res = await fetch(`${API_BASE}/suporte/tickets-suporte/${editingTicket.id_ticket_suporte}`, {
        method: "PATCH",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify(editForm),
      });
      const data = await safeJson(res);
      if (!res.ok) throw new Error(data.error || "Erro ao atualizar");

      setTickets((prev) =>
        prev.map((t) =>
          t.id_ticket_suporte === editingTicket.id_ticket_suporte
            ? { ...t, status: editForm.status, observacao_sales_ops: editForm.observacao_sales_ops }
            : t,
        ),
      );
      setMessage({ text: "Reporte atualizado com sucesso.", type: "success" });
      closeEditModal();
    } catch (err: any) {
      setMessage({ text: err.message, type: "error" });
    } finally {
      setSaving(false);
    }
  };

  const filteredTickets = tickets.filter((t) => {
    const statusMatch = filterStatus === "todos" || t.status === filterStatus;
    const assuntoMatch = filterAssunto === "todos" || t.assunto === filterAssunto;
    if (!statusMatch || !assuntoMatch) return false;
    return isWithinDateRange(t.criado_em, filterDataInicio, filterDataFim);
  });

  if (loading)
    return (
      <div className="flex justify-center py-12">
        <Loader2 className="w-6 h-6 animate-spin text-[#2F6FED]" />
      </div>
    );

  return (
    <div className="space-y-4">
      {message && (
        <div className={cn("p-3 rounded-lg text-sm", message.type === "success" ? "bg-green-50 text-green-700" : "bg-red-50 text-red-700")}>
          {message.text}
        </div>
      )}
      <div className="card p-5">
        <div className="flex flex-wrap justify-between items-center mb-4 gap-2">
          <h2 className="text-lg font-bold text-[#0f172a]">Reportes (Suporte)</h2>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleRefresh}
              disabled={refreshing}
              className="px-3 py-1 rounded text-sm flex items-center gap-1 bg-[#f1f5f9] text-[#475569] hover:bg-[#e2e8f0] transition-colors disabled:opacity-50"
              title="Recarregar a lista de reportes"
            >
              <RefreshCw className={cn("w-3 h-3", refreshing && "animate-spin")} /> Atualizar
            </button>
            <select value={filterAssunto} onChange={(e) => setFilterAssunto(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Filtrar por assunto">
              <option value="todos">Todos os assuntos</option>
              {assuntosDisponiveis.map((assunto) => (
                <option key={assunto} value={assunto}>
                  {assunto}
                </option>
              ))}
            </select>
            <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Filtrar por status">
              <option value="todos">Todos</option>
              <option value="ENVIADO">Enviado</option>
              <option value="SUSPEITO">Suspeito</option>
              <option value="CONCLUÍDO">Concluído</option>
              <option value="ERRO">Erro</option>
              <option value="BLOQUEADO">Bloqueado</option>
              <option value="ANALISE">Análise</option>
              <option value="REVISÃO">Revisão</option>
              <option value="CANCELADO">Cancelado</option>
            </select>
            <input type="date" value={filterDataInicio} onChange={(e) => setFilterDataInicio(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Data inicial" />
            <span className="text-sm text-[#64748b]">até</span>
            <input type="date" value={filterDataFim} onChange={(e) => setFilterDataFim(e.target.value)} className="px-2 py-1 border border-[#e2e8f0] rounded text-sm" title="Data final" />
          </div>
        </div>

        {filteredTickets.length === 0 ? (
          <div className="text-center py-8 text-[#64748b]">Nenhum reporte encontrado</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="simple-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Data</th>
                  <th>Solicitante</th>
                  <th>Equipe</th>
                  <th>Título</th>
                  <th>Status</th>
                  <th>Anexos</th>
                  <th>Obs. Comercial</th>
                  <th className="w-20">Ações</th>
                </tr>
              </thead>
              <tbody>
                {filteredTickets.map((ticket) => {
                  const statusInfo = getStatusInfo(ticket.status || "ENVIADO");
                  return (
                    <tr key={ticket.id_ticket_suporte}>
                      <td>{ticket.id_ticket_suporte}</td>
                      <td className="whitespace-nowrap">{new Date(ticket.criado_em).toLocaleDateString("pt-BR")}</td>
                      <td>{ticket.solicitante_nome}</td>
                      <td>{ticket.equipe_nome}</td>
                      <td>{ticket.titulo || ticket.assunto}</td>
                      <td>
                        <span className={cn("badge", statusInfo.className)}>
                          {statusInfo.icon} {statusInfo.label}
                        </span>
                      </td>
                      <td>
                        {(ticket.arquivos?.length ?? 0) > 0 ? (
                          <button
                            type="button"
                            onClick={() => setDetalheTicket(ticket)}
                            className="inline-flex items-center gap-1 text-sm text-[#2F6FED] hover:underline"
                            title="Ver anexos"
                          >
                            <Paperclip className="w-3 h-3" /> {ticket.arquivos!.length}
                          </button>
                        ) : (
                          <span className="text-[#94a3b8]">—</span>
                        )}
                      </td>
                      <td className="max-w-[200px]">
                        <span className="block whitespace-pre-wrap break-words" title={ticket.observacao_sales_ops}>
                          {ticket.observacao_sales_ops || "—"}
                        </span>
                      </td>
                      <td className="whitespace-nowrap">
                        <button
                          onClick={() => setDetalheTicket(ticket)}
                          type="button"
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap mr-1.5 bg-[#eff6ff] text-[#2F6FED] hover:bg-[#dbeafe]"
                          title="Ver detalhes"
                        >
                          <Eye className="w-3.5 h-3.5" /> Detalhes
                        </button>
                        <button
                          onClick={() => openEditModal(ticket)}
                          type="button"
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap bg-[#0f172a] text-white hover:bg-[#1e293b]"
                          title="Editar"
                        >
                          <Edit2 className="w-3.5 h-3.5" /> Editar
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <EditModal
        isOpen={editingTicket !== null}
        onClose={closeEditModal}
        title={`Editar Reporte #${editingTicket?.id_ticket_suporte || ""}`}
        onSave={saveEdit}
        saving={saving}
      >
        {editingTicket && <ReporteDetalhesConteudo ticket={editingTicket} compacto />}
        <div>
          <label className="block text-sm font-medium text-[#0f172a] mb-2">Status</label>
          <select
            value={editForm.status}
            onChange={(e) => setEditForm((prev) => ({ ...prev, status: e.target.value }))}
            className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg text-sm"
          >
            <option value="ENVIADO">Enviado</option>
            <option value="SUSPEITO">Suspeito</option>
            <option value="CONCLUÍDO">Concluído</option>
            <option value="ERRO">Erro</option>
            <option value="BLOQUEADO">Bloqueado</option>
            <option value="ANALISE">Análise</option>
            <option value="REVISÃO">Revisão</option>
            <option value="CANCELADO">Cancelado</option>
          </select>
        </div>
        <div>
          <label className="block text-sm font-medium text-[#0f172a] mb-2">Observação SalesOps</label>
          <textarea
            value={editForm.observacao_sales_ops}
            onChange={(e) => setEditForm((prev) => ({ ...prev, observacao_sales_ops: e.target.value }))}
            rows={5}
            className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg text-sm resize-none"
            placeholder="Digite a observação..."
          />
        </div>
      </EditModal>
      <ReporteDetalhesModal
        ticket={detalheTicket}
        onClose={() => setDetalheTicket(null)}
        onEditar={(t) => {
          setDetalheTicket(null);
          openEditModal(t);
        }}
      />
    </div>
  );
}


// ---------------------------------------------------------------------
// Detalhes do reporte (Visão SalesOps › Reportes)
// ---------------------------------------------------------------------
function anexoHref(ticketId: number, indice: number, download = false) {
  return `${API_BASE}/suporte/tickets-suporte/${ticketId}/anexos/${indice}${download ? "?download=1" : ""}`;
}

function formatarTamanho(bytes?: number | null) {
  if (bytes == null || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatarDataHora(valor?: string | null) {
  if (!valor) return "—";
  const d = new Date(valor);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("pt-BR");
}

function ehImagem(anexo: AnexoReporte) {
  const ref = (anexo.tipo || anexo.nome || anexo.arquivo || "").toLowerCase();
  return /^image\//.test(ref) || /\.(png|jpe?g|gif|webp)$/.test(ref);
}

function ReporteDetalhesConteudo({ ticket, compacto = false }: { ticket: TicketSuporte; compacto?: boolean }) {
  const anexos = ticket.arquivos ?? [];
  const statusInfo = getStatusInfo(ticket.status || "ENVIADO");
  return (
    <div className="space-y-4">
      {!compacto && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
          <div><span className="text-[#64748b]">Solicitante:</span> <strong>{ticket.solicitante_nome || "—"}</strong></div>
          <div><span className="text-[#64748b]">E-mail:</span> {ticket.solicitante_email || "—"}</div>
          <div><span className="text-[#64748b]">Equipe:</span> {ticket.equipe_nome || "—"}</div>
          <div>
            <span className="text-[#64748b]">Status:</span>{" "}
            <span className={cn("badge", statusInfo.className)}>{statusInfo.icon} {statusInfo.label}</span>
          </div>
          <div><span className="text-[#64748b]">Aberto em:</span> {formatarDataHora(ticket.criado_em)}</div>
          <div><span className="text-[#64748b]">Atualizado em:</span> {formatarDataHora(ticket.atualizado_em)}</div>
          {ticket.concluido_em && (
            <div><span className="text-[#64748b]">Concluído em:</span> {formatarDataHora(ticket.concluido_em)}</div>
          )}
        </div>
      )}

      <div className="text-sm space-y-1">
        <div><span className="text-[#64748b]">Título:</span> <strong>{ticket.titulo || "—"}</strong></div>
        <div><span className="text-[#64748b]">Assunto:</span> {ticket.assunto || "—"}</div>
      </div>

      <div>
        <div className="text-sm font-medium text-[#0f172a] mb-1">Descrição</div>
        <div className="rounded-lg border border-[#e2e8f0] bg-[#f8fafc] px-3 py-2 text-sm text-[#334155] whitespace-pre-wrap break-words max-h-64 overflow-y-auto">
          {ticket.descricao || "—"}
        </div>
      </div>

      <div>
        <div className="text-sm font-medium text-[#0f172a] mb-1 flex items-center gap-1">
          <Paperclip className="w-4 h-4" /> Anexos ({anexos.length})
        </div>
        {anexos.length === 0 ? (
          <div className="text-sm text-[#94a3b8]">Nenhum arquivo encaminhado.</div>
        ) : (
          <ul className="space-y-2">
            {anexos.map((anexo, idx) => (
              <li key={`${anexo.arquivo || anexo.nome}-${idx}`} className="flex items-center gap-3 rounded-lg border border-[#e2e8f0] px-3 py-2">
                {ehImagem(anexo) ? (
                  <a href={anexoHref(ticket.id_ticket_suporte, idx)} target="_blank" rel="noopener noreferrer">
                    <img
                      src={anexoHref(ticket.id_ticket_suporte, idx)}
                      alt={anexo.nome}
                      className="w-12 h-12 object-cover rounded border border-[#e2e8f0]"
                      loading="lazy"
                    />
                  </a>
                ) : (
                  <FileText className="w-6 h-6 text-[#64748b] shrink-0" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-[#0f172a] truncate" title={anexo.nome}>{anexo.nome}</div>
                  {anexo.tamanho != null && <div className="text-xs text-[#94a3b8]">{formatarTamanho(anexo.tamanho)}</div>}
                </div>
                <a
                  href={anexoHref(ticket.id_ticket_suporte, idx)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-2 py-1 rounded text-xs flex items-center gap-1 bg-[#eff6ff] text-[#2F6FED] hover:bg-[#dbeafe]"
                  title="Abrir arquivo"
                >
                  <ExternalLink className="w-3 h-3" /> Abrir
                </a>
                <a
                  href={anexoHref(ticket.id_ticket_suporte, idx, true)}
                  className="px-2 py-1 rounded text-xs flex items-center gap-1 bg-[#f1f5f9] text-[#475569] hover:bg-[#e2e8f0]"
                  title="Baixar arquivo"
                >
                  <Download className="w-3 h-3" /> Baixar
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>

      {!compacto && (
        <div>
          <div className="text-sm font-medium text-[#0f172a] mb-1">Observação SalesOps</div>
          <div className="text-sm text-[#334155] whitespace-pre-wrap break-words">{ticket.observacao_sales_ops || "—"}</div>
        </div>
      )}
    </div>
  );
}

function ReporteDetalhesModal({
  ticket,
  onClose,
  onEditar,
}: {
  ticket: TicketSuporte | null;
  onClose: () => void;
  onEditar: (ticket: TicketSuporte) => void;
}) {
  if (!ticket) return null;
  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-3xl p-6 max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="flex justify-between items-center mb-4">
          <h3 className="text-lg font-bold text-[#0f172a]">Reporte #{ticket.id_ticket_suporte}</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-700">
            <X className="w-5 h-5" />
          </button>
        </div>
        <ReporteDetalhesConteudo ticket={ticket} />
        <div className="flex justify-end gap-3 mt-6">
          <button type="button" onClick={onClose} className="px-4 py-2 border border-[#e2e8f0] rounded-lg text-sm font-medium text-[#475569] hover:bg-[#f1f5f9]">
            Fechar
          </button>
          <button
            type="button"
            onClick={() => onEditar(ticket)}
            className="px-4 py-2 bg-[#2F6FED] text-white rounded-lg text-sm font-medium flex items-center gap-2 hover:bg-[#2F6FED]/90"
          >
            <Edit2 className="w-4 h-4" /> Editar
          </button>
        </div>
      </div>
    </div>
  );
}
// =====================================================================
// CoordenadorTab — Visão em Kanban (Coordenador · Bloqueado · Concluído)
// =====================================================================
function CoordenadorTab({ initialTicketId }: { initialTicketId?: number | null }) {
  const { currentUser: accessUser } = useAccessControl();
  const accessLevel = getSupportAccessLevel(accessUser);
  const isAdmin = accessLevel >= LEVELS.ADMINISTRATIVO;
  const unidadeId = (accessUser as any)?.unidade_id != null ? Number((accessUser as any).unidade_id) : null;

  const [tickets, setTickets] = useState<TicketMovimentacao[]>([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState<{ text: string; type: string } | null>(null);
  const [editingTicket, setEditingTicket] = useState<TicketMovimentacao | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [draggingTicketId, setDraggingTicketId] = useState<number | null>(null);
  const [dragOverColuna, setDragOverColuna] = useState<string | null>(null);

  const [filterDataInicio, setFilterDataInicio] = useState(getTodayString());
  const [filterDataFim, setFilterDataFim] = useState(getTodayString());

  const [editForm, setEditForm] = useState<{
    observacao_sales_ops: string;
    nome_cliente_informado: string;
    sobrenome_cliente_informado: string;
    email_cliente_informado: string;
    telefone_cliente_informado: string;
    cpf_cliente_informado: string;
    origem_cliente_informada: string;
  }>({
    observacao_sales_ops: "",
    nome_cliente_informado: "",
    sobrenome_cliente_informado: "",
    email_cliente_informado: "",
    telefone_cliente_informado: "",
    cpf_cliente_informado: "",
    origem_cliente_informada: "",
  });

  const [saving, setSaving] = useState(false);
  const [bloqueando, setBloqueando] = useState(false);
  const [reprocessando, setReprocessando] = useState(false);
  const focusConsumed = useRef(false);

  const carregar = async () => {
    setMessage(null);
    try {
      const baseQuery = "status_mapeamento=coordenador,bloqueado,concluido";
      const query = isAdmin ? `todos=1&${baseQuery}` : baseQuery;
      const url = `${API_BASE}/suporte/tickets-movimentacao?${query}`;

      const res = await fetch(url, { credentials: "include" });
      const data = await safeJson(res);
      if (!data.success) throw new Error(data.error || "Falha ao carregar");

      const raw: any[] = Array.isArray(data.data) ? data.data : [];
      let lista: TicketMovimentacao[] = raw
        .map((t: any) => ({
          ...t,
          status_mapeamento: normalizeStatus(t.status_mapeamento),
        }))
        .filter((t: TicketMovimentacao) => COORDENADOR_STATUS_COLUMNS.includes(t.status_mapeamento));

      if (!isAdmin && unidadeId != null) {
        lista = lista.filter((t) => {
          const u = t.unidade_id ?? null;
          return u == null || Number(u) === unidadeId;
        });
      }

      setTickets(lista);
    } catch (err: any) {
      setMessage({ text: err.message, type: "error" });
    } finally {
      setLoading(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await carregar();
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    carregar();
    const intervalId = setInterval(() => {
      if (document.visibilityState === "visible") carregar();
    }, HISTORY_REFRESH_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, []);

  useEffect(() => {
    if (!initialTicketId || focusConsumed.current) return;
    if (tickets.length === 0) return;
    const alvo = tickets.find((t) => t.id_ticket_movimentacao === initialTicketId);
    if (alvo) {
      openEditModal(alvo);
      focusConsumed.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTicketId, tickets]);

  const openEditModal = (ticket: TicketMovimentacao) => {
    setEditingTicket(ticket);
    const observacao = extrairObservacaoCaso(ticket.observacao_sales_ops);
    setEditForm({
      observacao_sales_ops: observacao,
      nome_cliente_informado: ticket.nome_cliente_informado || "",
      sobrenome_cliente_informado: ticket.sobrenome_cliente_informado || "",
      email_cliente_informado: ticket.email_cliente_informado || "",
      telefone_cliente_informado: ticket.telefone_cliente_informado || "",
      cpf_cliente_informado: ticket.cpf_cliente_informado || "",
      origem_cliente_informada: ticket.origem_cliente_informada || "",
    });
  };

  const closeEditModal = () => {
    setEditingTicket(null);
    setEditForm({
      observacao_sales_ops: "",
      nome_cliente_informado: "",
      sobrenome_cliente_informado: "",
      email_cliente_informado: "",
      telefone_cliente_informado: "",
      cpf_cliente_informado: "",
      origem_cliente_informada: "",
    });
  };

  const patch = async (
    extraPayload: Record<string, unknown>,
    mensagemSucesso: string,
  ) => {
    if (!editingTicket) return;
    const res = await fetch(
      `${API_BASE}/suporte/tickets-movimentacao/${editingTicket.id_ticket_movimentacao}`,
      {
        method: "PATCH",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify({
          nome_cliente_informado: editForm.nome_cliente_informado,
          sobrenome_cliente_informado: editForm.sobrenome_cliente_informado,
          email_cliente_informado: editForm.email_cliente_informado,
          telefone_cliente_informado: editForm.telefone_cliente_informado,
          cpf_cliente_informado: editForm.cpf_cliente_informado,
          origem_cliente_informada: editForm.origem_cliente_informada,
          observacao_sales_ops: editForm.observacao_sales_ops,
          ...extraPayload,
        }),
      },
    );
    const data = await safeJson(res);
    if (!res.ok || !data.success) throw new Error(data.error || "Erro ao salvar");
    setMessage({ text: mensagemSucesso, type: "success" });
    closeEditModal();
    await carregar();
  };

  const salvar = async () => {
    setSaving(true);
    try {
      await patch({}, "Alterações salvas (status mantido).");
    } catch (err: any) {
      setMessage({ text: err.message, type: "error" });
    } finally {
      setSaving(false);
    }
  };

  const bloquear = async () => {
    if (!editingTicket) return;
    if (!confirm("Manter este caso como BLOQUEADO com a observação informada?")) return;
    setBloqueando(true);
    try {
      await patch(
        { status_mapeamento: "bloqueado" },
        "Caso bloqueado — permanece na fila do coordenador.",
      );
    } catch (err: any) {
      setMessage({ text: err.message, type: "error" });
    } finally {
      setBloqueando(false);
    }
  };

  const reprocessar = async () => {
    if (!editingTicket) return;
    if (!confirm(
      "Autorizar o reprocessamento agora? A regra de prazo mínimo (24h) será IGNORADA " +
      "para este caso; todas as demais regras continuam sendo aplicadas.",
    )) return;

    setReprocessando(true);
    try {
      const res = await fetch(
        `${API_BASE}/suporte/tickets-movimentacao/${editingTicket.id_ticket_movimentacao}/reprocessar-coordenador`,
        {
          method: "POST",
          headers: getCsrfHeaders(),
          credentials: "include",
          body: JSON.stringify({
            nome_cliente_informado: editForm.nome_cliente_informado,
            sobrenome_cliente_informado: editForm.sobrenome_cliente_informado,
            email_cliente_informado: editForm.email_cliente_informado,
            telefone_cliente_informado: editForm.telefone_cliente_informado,
            cpf_cliente_informado: editForm.cpf_cliente_informado,
            origem_cliente_informada: editForm.origem_cliente_informada,
            observacao: editForm.observacao_sales_ops,
          }),
        },
      );
      const data = await safeJson(res);
      if (!res.ok || !data.success) throw new Error(data.error || "Erro ao reprocessar");

      setMessage({ text: data.message || "Caso reenfileirado com autorização.", type: "success" });
      closeEditModal();
      await carregar();
    } catch (err: any) {
      setMessage({ text: err.message, type: "error" });
    } finally {
      setReprocessando(false);
    }
  };

  const moverTicketParaStatus = async (ticketId: number, novoStatus: string) => {
    const ticketAtual = tickets.find((t) => t.id_ticket_movimentacao === ticketId);
    if (!ticketAtual || ticketAtual.status_mapeamento === novoStatus) return;

    const statusAnterior = ticketAtual.status_mapeamento;
    setTickets((prev) =>
      prev.map((t) => (t.id_ticket_movimentacao === ticketId ? { ...t, status_mapeamento: novoStatus } : t)),
    );

    try {
      const res = await fetch(`${API_BASE}/suporte/tickets-movimentacao/${ticketId}`, {
        method: "PATCH",
        headers: getCsrfHeaders(),
        credentials: "include",
        body: JSON.stringify({ status_mapeamento: novoStatus }),
      });
      const data = await safeJson(res);
      if (!res.ok) throw new Error(data.error || "Erro ao mover ticket");
    } catch (err: any) {
      setTickets((prev) =>
        prev.map((t) => (t.id_ticket_movimentacao === ticketId ? { ...t, status_mapeamento: statusAnterior } : t)),
      );
      setMessage({ text: err.message || "Erro ao mover ticket", type: "error" });
    }
  };

  const filteredTickets = useMemo(
    () => tickets.filter((t) => isWithinDateRange(t.criado_em, filterDataInicio, filterDataFim)),
    [tickets, filterDataInicio, filterDataFim],
  );

  const ticketsPorColuna = useMemo(() => {
    const grupos: Record<string, TicketMovimentacao[]> = {};
    for (const coluna of COORDENADOR_STATUS_COLUMNS) grupos[coluna] = [];
    for (const ticket of filteredTickets) {
      const status = normalizeStatus(ticket.status_mapeamento) || "coordenador";
      if (!COORDENADOR_STATUS_COLUMNS.includes(status)) continue;
      grupos[status].push(ticket);
    }
    return grupos;
  }, [filteredTickets]);

  const isConcluido = normalizeStatus(editingTicket?.status_mapeamento) === "concluido";
  const jaBloqueado = normalizeStatus(editingTicket?.status_mapeamento) === "bloqueado";

  return (
    <div className="space-y-4">
      <div className="card p-5">
        <div className="flex flex-wrap justify-between items-center mb-4 gap-2">
          <div>
            <h2 className="text-lg font-bold text-[#0f172a]">Visão Coordenador</h2>
            <p className="text-xs text-[#64748b] mt-0.5">
              Arraste os cards entre as colunas <strong>Coordenador</strong>, <strong>Bloqueado</strong> e{" "}
              <strong>Concluído</strong>, ou clique em um card para validar
              {!isAdmin && unidadeId != null ? ` — unidade ${unidadeId}` : ""}.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={handleRefresh}
              disabled={refreshing}
              className="px-3 py-1 text-sm rounded bg-[#f1f5f9] hover:bg-[#e2e8f0] flex items-center gap-1 disabled:opacity-50"
            >
              <RefreshCw className={cn("w-3 h-3", refreshing && "animate-spin")} />
              Atualizar
            </button>
            <input
              type="date"
              value={filterDataInicio}
              onChange={(e) => setFilterDataInicio(e.target.value)}
              className="px-2 py-1 border border-[#e2e8f0] rounded text-sm"
              title="Data inicial"
            />
            <span className="text-sm text-[#64748b]">até</span>
            <input
              type="date"
              value={filterDataFim}
              onChange={(e) => setFilterDataFim(e.target.value)}
              className="px-2 py-1 border border-[#e2e8f0] rounded text-sm"
              title="Data final"
            />
          </div>
        </div>

        {message && (
          <div
            className={cn(
              "p-3 rounded-lg text-sm mb-3",
              message.type === "success" ? "bg-green-50 text-green-700" : "bg-red-50 text-red-700",
            )}
          >
            {message.text}
          </div>
        )}

        {loading ? (
          <div className="flex justify-center py-8">
            <Loader2 className="w-6 h-6 animate-spin text-[#2F6FED]" />
          </div>
        ) : filteredTickets.length === 0 ? (
          <div className="text-center py-8 text-[#64748b]">Nenhum caso encontrado no período.</div>
        ) : (
          <div className="kanban-scroll flex gap-3 overflow-x-auto pb-3">
            {COORDENADOR_STATUS_COLUMNS.map((coluna) => {
              const statusInfo = getStatusInfo(coluna);
              const ticketsColuna = ticketsPorColuna[coluna] || [];
              const isDragOver = dragOverColuna === coluna;
              return (
                <div
                  key={coluna}
                  className={cn(
                    "flex-1 min-w-[220px] h-[65vh] flex flex-col bg-[#f8fafc] rounded-lg border-2 transition-colors",
                    isDragOver ? "border-[#2F6FED] bg-blue-50" : "border-[#e2e8f0]",
                  )}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOverColuna(coluna);
                  }}
                  onDragLeave={() => setDragOverColuna((prev) => (prev === coluna ? null : prev))}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOverColuna(null);
                    const ticketId = Number(e.dataTransfer.getData("text/plain"));
                    if (ticketId) moverTicketParaStatus(ticketId, coluna);
                    setDraggingTicketId(null);
                  }}
                >
                  <div className="flex items-center justify-between px-3 py-2 border-b border-[#e2e8f0]">
                    <span className={cn("badge", statusInfo.className)}>
                      {statusInfo.icon} {statusInfo.label}
                    </span>
                    <span className="text-xs text-[#94a3b8] font-medium">{ticketsColuna.length}</span>
                  </div>
                  <div className="flex-1 p-2 space-y-2 overflow-y-auto">
                    {ticketsColuna.length === 0 ? (
                      <div className="text-center py-6 text-xs text-[#94a3b8]">Nenhum caso</div>
                    ) : (
                      ticketsColuna.map((ticket) => {
                        const motivo = extrairObservacaoCaso(ticket.observacao_sales_ops);
                        return (
                          <div
                            key={ticket.id_ticket_movimentacao}
                            draggable
                            onDragStart={(e) => {
                              e.dataTransfer.setData("text/plain", String(ticket.id_ticket_movimentacao));
                              e.dataTransfer.effectAllowed = "move";
                              setDraggingTicketId(ticket.id_ticket_movimentacao);
                            }}
                            onDragEnd={() => {
                              setDraggingTicketId(null);
                              setDragOverColuna(null);
                            }}
                            onClick={() => openEditModal(ticket)}
                            className={cn(
                              "w-full text-left bg-white border border-[#e2e8f0] rounded-lg p-3 cursor-grab active:cursor-grabbing hover:border-[#2F6FED] hover:shadow-sm transition-colors",
                              draggingTicketId === ticket.id_ticket_movimentacao && "opacity-40",
                            )}
                          >
                            <div className="flex items-center justify-between mb-1">
                              <span className="text-xs text-[#94a3b8]">#{ticket.id_ticket_movimentacao}</span>
                              <span className="text-xs text-[#94a3b8] whitespace-nowrap">
                                {new Date(ticket.criado_em).toLocaleDateString("pt-BR")}
                              </span>
                            </div>
                            <div className="text-sm font-medium text-[#0f172a]">
                              {ticket.nome_cliente_informado} {ticket.sobrenome_cliente_informado}
                            </div>
                            <div className="text-xs text-[#64748b]">{ticket.equipe_destino_nome}</div>
                            {ticket.colaborador_destino_nome && (
                              <div className="text-xs text-[#94a3b8] mt-0.5 truncate">
                                {ticket.colaborador_destino_nome}
                              </div>
                            )}
                            {motivo && (
                              <div className="text-xs text-[#475569] mt-1.5 truncate" title={motivo}>
                                {motivo}
                              </div>
                            )}
                            <LinkHubSpotCaso link={ticket.link} compacto />
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <EditModal
        isOpen={editingTicket !== null}
        onClose={closeEditModal}
        title={`Validação #${editingTicket?.id_ticket_movimentacao || ""}`}
        onSave={salvar}
        saving={saving}
        onBloquear={bloquear}
        bloqueando={bloqueando}
        bloquearDisabled={jaBloqueado || isConcluido}
        bloquearTitle={
          isConcluido
            ? "Este caso já está concluído e não pode ser bloqueado."
            : jaBloqueado
              ? "Este caso já está bloqueado."
              : "Manter bloqueado com a observação atual"
        }
        onReprocessar={reprocessar}
        reprocessando={reprocessando}
        reprocessarDisabled={
          isConcluido ||
          (editingTicket
            ? !["coordenador", "bloqueado"].includes(normalizeStatus(editingTicket.status_mapeamento))
            : false)
        }
        reprocessarTitle={
          isConcluido
            ? "Este caso já está concluído e não pode ser reprocessado."
            : editingTicket?.crm_origem === "HUBSPOT_LINK"
              ? "Reprocessa o Link Hub mantendo as demais regras."
              : "Reprocessa ignorando a regra de prazo mínimo de 24h. As demais regras continuam válidas."
        }
      >
        {editingTicket &&
          (() => {
            const produtoInterno = (() => {
              if (editingTicket.produto) return editingTicket.produto;
              try {
                const parsed = JSON.parse(editingTicket.observacao_sales_ops || "{}");
                return parsed.produto || null;
              } catch {
                return null;
              }
            })();

            const isJuridicoBlocked = Boolean(
              editingTicket.isJuridicoBlocked || editingTicket.ruleApplied === "contact_has_juridico_deal",
            );

            const infoStatus = getStatusInfo(normalizeStatus(editingTicket.status_mapeamento) || "bloqueado");

            return (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <span className={cn("badge", infoStatus.className)}>
                    {infoStatus.icon} {infoStatus.label}
                  </span>
                  <span className="text-xs text-[#94a3b8]">
                    Solicitante: {editingTicket.colaborador_origem_nome || "—"} ·{" "}
                    {editingTicket.equipe_origem_nome || "sem equipe"}
                  </span>
                </div>

                <div className="space-y-3 pb-4 border-b border-[#e2e8f0] text-sm">
                  <div className="text-xs font-semibold text-[#475569] uppercase tracking-wide">
                    Informações do Cliente
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs text-[#94a3b8] mb-0.5">Nome</label>
                      <input
                        type="text"
                        value={editForm.nome_cliente_informado}
                        onChange={(e) => setEditForm((prev) => ({ ...prev, nome_cliente_informado: e.target.value }))}
                        className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                        placeholder="Nome do cliente"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-[#94a3b8] mb-0.5">Sobrenome</label>
                      <input
                        type="text"
                        value={editForm.sobrenome_cliente_informado}
                        onChange={(e) => setEditForm((prev) => ({ ...prev, sobrenome_cliente_informado: e.target.value }))}
                        className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                        placeholder="Sobrenome do cliente"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-[#94a3b8] mb-0.5">Telefone</label>
                      <input
                        type="text"
                        value={editForm.telefone_cliente_informado}
                        onChange={(e) => setEditForm((prev) => ({ ...prev, telefone_cliente_informado: e.target.value }))}
                        className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                        placeholder="+55-11-90000-0000"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-[#94a3b8] mb-0.5">E-mail</label>
                      <input
                        type="email"
                        value={editForm.email_cliente_informado}
                        onChange={(e) => setEditForm((prev) => ({ ...prev, email_cliente_informado: e.target.value }))}
                        className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                        placeholder="cliente@email.com"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-[#94a3b8] mb-0.5">CPF</label>
                      <input
                        type="text"
                        value={editForm.cpf_cliente_informado}
                        onChange={(e) => setEditForm((prev) => ({ ...prev, cpf_cliente_informado: e.target.value }))}
                        className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                        placeholder="000.000.000-00"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-[#94a3b8] mb-0.5">Origem</label>
                      <input
                        type="text"
                        value={editForm.origem_cliente_informada}
                        onChange={(e) => setEditForm((prev) => ({ ...prev, origem_cliente_informada: e.target.value }))}
                        className="w-full px-2 py-1.5 border border-[#e2e8f0] rounded text-sm"
                        placeholder="Discadora, CAT, Indicação..."
                      />
                    </div>
                  </div>
                </div>

                <div className="space-y-2 text-sm pb-4 border-b border-[#e2e8f0]">
                  <div className="text-xs font-semibold text-[#475569] uppercase tracking-wide">
                    Dados da Movimentação
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <div className="text-xs text-[#94a3b8] mb-0.5">Equipe destino</div>
                      <div className="text-[#0f172a] font-medium">{editingTicket.equipe_destino_nome || "—"}</div>
                    </div>
                    <div>
                      <div className="text-xs text-[#94a3b8] mb-0.5">Assessor destino</div>
                      <div className="text-[#0f172a] font-medium">{editingTicket.colaborador_destino_nome || "—"}</div>
                    </div>
                    <div>
                      <div className="text-xs text-[#94a3b8] mb-0.5">Produto</div>
                      <div className="text-[#0f172a]">{produtoInterno ? maskProduct(produtoInterno) : "—"}</div>
                    </div>
                    <div>
                      <div className="text-xs text-[#94a3b8] mb-0.5">Tipo</div>
                      <div className="text-[#0f172a]">{editingTicket.tipo_solicitacao || "—"}</div>
                    </div>
                  </div>

                  {editingTicket.motivo_solicitacao && (
                    <div>
                      <div className="text-xs text-[#94a3b8] mb-0.5">Motivo</div>
                      <div className="text-[#0f172a] whitespace-pre-wrap break-words">
                        {editingTicket.motivo_solicitacao}
                      </div>
                    </div>
                  )}

                  {editingTicket.link && (
                    <div className="pt-1">
                      <a
                        href={editingTicket.link}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[#eff6ff] text-[#2F6FED] hover:bg-[#dbeafe] transition-colors"
                      >
                        <ExternalLink className="w-3 h-3" />
                        Ver card na HubSpot
                      </a>
                    </div>
                  )}

                  {isJuridicoBlocked && (
                    <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-800" role="note">
                      <strong>Bloqueio por regra Jurídica:</strong> o contato possui negócio no pipeline{" "}
                      <em>Jurídico Auditoria de Ganho</em>. Encaminhe o caso ao time Jurídico.
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-sm font-medium text-[#0f172a] mb-2">
                    Observação do coordenador
                  </label>
                  <textarea
                    value={editForm.observacao_sales_ops}
                    onChange={(e) => setEditForm((prev) => ({ ...prev, observacao_sales_ops: e.target.value }))}
                    rows={4}
                    className="w-full px-3 py-2 border border-[#e2e8f0] rounded-lg text-sm resize-none"
                    placeholder="Motivo da validação, ajustes feitos, etc."
                  />
                </div>
              </div>
            );
          })()}
      </EditModal>
    </div>
  );
}