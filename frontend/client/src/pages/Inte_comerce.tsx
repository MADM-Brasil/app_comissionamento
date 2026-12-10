// src/pages/Inte_commerce.tsx
import { useState, useMemo, useCallback, useEffect, useRef } from "react";
import DashboardLayout from "@/components/DashboardLayout";
import FilterBar from "@/components/FilterBar";
import { useAppStore, Collaborator } from "@/lib/dataStore";
import { useAccessControl } from "@/hooks/useAccessControl";
import { getAccessLevel, LEVELS } from "@/lib/accessControl";
import {
  Download, AlertTriangle, Loader2,
  Send, Clock, Trash2, Megaphone, Info, AlertCircle,
  ChevronDown, RefreshCw,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  Popover, PopoverAnchor, PopoverContent,
} from "@/components/ui/popover";
import {
  ResponsiveContainer, BarChart, Bar, AreaChart, Area, XAxis, YAxis,
  CartesianGrid, Tooltip, Legend,
} from "recharts";
import {
  fetchLeadsRecebidos, fetchAssinados, fetchGanhos,
  fetchProtocolados, fetchPerdidos,
} from "@/lib/api";
import {
  getActiveRecommendationsFor, subscribeRecommendations, addRecommendation,
  removeRecommendation, getRemainingTimeLabel,
  type TemporaryRecommendation, type RecommendationPriority,
} from "@/lib/recommendations";
import {
  fetchInteComerceAll, fetchInteComerceCollaborators, fetchInteComerceTeams,
  type InteComerceOverview, type InteComerceStrategic, type InteComerceFunnel,
  type InteComerceReason, type InteComerceDaily,
  type InteComerceCollaborator, type InteComerceTeam,
} from "@/lib/inteComerce";
import { fetchResultadoDiscador } from "@/lib/resultDiscador";
import {
  applyScope, buildCollabIndex, collabId, isHiddenRow, normKey,
} from "@/lib/discadorFilters";

// ───────────────────────────────────────────────────────────
const EXCLUDED_TEAMS: string[] = [
  'Coordenacao Closer', 'Departamento Backoffice', 'Diretoria','Departamento Marketing','Departamento Comercial',
  'Equipe Erika', 'Equipe Leonardo', 'Equipe Leticia', 'Equipe Michael','Equipe Erica',
  'Equipe Thales', 'Equipe Yuri', 'Equipe Rodolfo','Equipe Jennifer','Equipe Natalia','Equipe Maria Eduarda',
  'Equipe Reciclagem','','Equipe','Equipe Camila','Sales Ops','Equipe Elizandra','Equipe Bruno Abreu',
  'Equipe Lucas Magno','Equipe SP1','Equipe Marcia','Equipe Lucilene','backoffice','Equipe Debora','Equipe Curitiba',
  'Equipe Gabriela Toledo','Equipe SP01', 'Equipe Adriele','Equipe Elizandra', 'Equipe Debora', 'Equipe Toledo'
];
const EXCLUDED_TEAMS_UPPER = new Set(
  EXCLUDED_TEAMS.map((t) => String(t).trim().toUpperCase()).filter(Boolean),
);
const EXTRA_EXCLUDED_DIALER_TEAMS = new Set(
  ["Equipe Priscila", "Equipe Maiana", "Equipe Marcio"].map((t) => t.toUpperCase()),
);
function isExcludedTeam(team: string | null | undefined): boolean {
  if (!team) return false;
  return EXCLUDED_TEAMS_UPPER.has(String(team).trim().toUpperCase());
}

const EXCLUDED_CARGOS_FOR_DISPLAY = [
  "desativado", "assistente", "analista juridico", "gestor de projetos", "analista",
  "analista de discadora", "supervisor", "coordenador", "salesops", "ceo",
  "analista de crm", "desenvolvedor", "diretora", "analista de dados", "desenvolvedor make",
];

// ───────────────────────────────────────────────────────────
const formatInt = (n: number) => (n || 0).toLocaleString("pt-BR");
const formatPct = (num: number, den: number) => {
  if (!den) return "—";
  return `${((num / den) * 100).toFixed(1).replace(".", ",")}%`;
};
const dateBr = (iso: string) => {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
};
const dateTimeBr = (iso: string) => new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short", timeStyle: "short",
}).format(new Date(iso));
function getInteComerceDateLimits(now = new Date(), lookbackMonths = 24) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(now);
  const [year, month, day] = today.split("-").map(Number);
  const minimumMonth = new Date(Date.UTC(year, month - 1 - lookbackMonths, 1));
  const daysInMinimumMonth = new Date(
    Date.UTC(minimumMonth.getUTCFullYear(), minimumMonth.getUTCMonth() + 1, 0),
  ).getUTCDate();
  const minimumDay = lookbackMonths >= 22 ? 1 : Math.min(day, daysInMinimumMonth);
  const minimum = new Date(Date.UTC(
    minimumMonth.getUTCFullYear(), minimumMonth.getUTCMonth(), minimumDay,
  )).toISOString().slice(0, 10);
  const maximumExclusive = new Date(Date.UTC(year, month - 1, day + 1))
    .toISOString().slice(0, 10);
  return { minimum, maximumExclusive, today };
}
function countWeekdays(start: string, end: string): number {
  if (!start || !end) return 0;
  const s = new Date(start + "T12:00:00Z");
  const e = new Date(end + "T12:00:00Z");
  let count = 0;
  for (const d = new Date(s); d < e; d.setUTCDate(d.getUTCDate() + 1)) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) count++;
  }
  return count;
}

// ─── Normalização / helpers de status e cargo ───
const normalizeKey = (s: string | undefined | null) =>
  String(s || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

const EXCLUDED_CARGOS_SET = new Set(EXCLUDED_CARGOS_FOR_DISPLAY.map(normalizeKey));

const DEACTIVATED_VALUES = new Set(
  [
    "desativado", "desativada", "desativados", "desativadas",
    "inativo", "inativa", "inativos", "inativas",
    "desligado", "desligada", "desligados", "desligadas",
    "inactive", "disabled", "off", "suspenso", "suspensa",
    "bloqueado", "bloqueada",
    "inabilitado", "inabilitada", "afastado", "afastada",
    "desativado(a)", "inativo(a)",
  ].map(normalizeKey),
);

const STATUS_LIKE_KEYS = [
  "status", "status_colaborador", "statusColaborador",
  "situacao", "situação", "situacao_colaborador", "situacaoColaborador",
  "estado", "state",
  "classificacao", "classificacaoOperacional", "classificacao_operacional",
  "grupo", "canal", "tipo",
  "situacao_operacional", "status_operacional",
];

function hasDeactivatedValue(c: any): boolean {
  if (!c) return false;
  for (const key of STATUS_LIKE_KEYS) {
    const n = normalizeKey((c as any)[key]);
    if (n && DEACTIVATED_VALUES.has(n)) return true;
  }
  for (const key of Object.keys(c)) {
    const kl = key.toLowerCase();
    if (
      !kl.includes("status") && !kl.includes("situacao") && !kl.includes("situação") &&
      !kl.includes("classificacao") && !kl.includes("classificação") &&
      !kl.includes("canal") && !kl.includes("grupo") &&
      !kl.includes("tipo") && !kl.includes("estado")
    ) continue;
    const v = (c as any)[key];
    if (typeof v !== "string") continue;
    const n = normalizeKey(v);
    if (n && DEACTIVATED_VALUES.has(n)) return true;
  }
  return false;
}

function pickCargo(c: any): string {
  if (!c) return "";
  return normalizeKey(
    c.cargo ?? c.cargoNome ?? c.cargo_nome ??
    c.role ?? c.funcao ?? c.função ?? c.cargoAtual,
  );
}

function pickStatus(c: any): string {
  if (!c) return "";
  for (const key of STATUS_LIKE_KEYS) {
    const v = (c as any)[key];
    if (v != null && String(v).trim() !== "") return normalizeKey(v);
  }
  return "";
}

function isHiddenCollaborator(c: any): boolean {
  if (!c) return false;
  if (hasDeactivatedValue(c)) return true;
  const cargo = pickCargo(c);
  if (!cargo) return false;
  if (DEACTIVATED_VALUES.has(cargo)) return true;
  if (EXCLUDED_CARGOS_SET.has(cargo)) return true;
  return false;
}

// Comparação de nomes tolerante.
function nameKey(fullName: string | undefined | null): string {
  return normalizeKey(fullName).replace(/\s+/g, " ").trim();
}
function nameKeyShort(fullName: string | undefined | null): string {
  const parts = nameKey(fullName).split(" ").filter(Boolean);
  if (parts.length <= 1) return parts[0] || "";
  return `${parts[0]} ${parts[parts.length - 1]}`;
}
function nameKeyFirstTwo(fullName: string | undefined | null): string {
  const parts = nameKey(fullName).split(" ").filter(Boolean);
  if (parts.length < 2) return parts[0] || "";
  return `${parts[0]} ${parts[1]}`;
}
const NAME_STOPWORDS = new Set(["de", "da", "do", "dos", "das", "e"]);
function nameTokens(fullName: string | undefined | null): string[] {
  return nameKey(fullName)
    .split(" ")
    .filter((t) => t.length >= 2 && !NAME_STOPWORDS.has(t));
}
function tokensContained(small: string[], big: string[]): boolean {
  if (small.length === 0 || big.length === 0) return false;
  const bigSet = new Set(big);
  return small.every((t) => bigSet.has(t));
}

const isUnassignedName = (s: string | null | undefined) =>
  normalizeKey(s).replace(/[()_]/g, " ").replace(/\s+/g, " ").trim() === "sem atribuicao";

const isNoTeam = (s: string | null | undefined) =>
  normalizeKey(s).replace(/[()_]/g, " ").replace(/\s+/g, " ").trim() === "sem equipe";

function formatMotivo(raw: string | undefined | null): string {
  const s = String(raw ?? "").trim();
  if (!s) return "(SEM MOTIVO)";
  const cleaned = s.replace(/_+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.replace(/(^|[\s/])(\p{Ll})/gu, (_, sep, ch) =>
    sep + ch.toLocaleUpperCase("pt-BR"),
  );
}

// `throughDay` limita o comparativo ao último dia disponível na referência.
function getMonthPeriod(month: string, today: string, throughDay?: number | null) {
  const [year, monthNumber] = month.split("-").map(Number);
  const start = `${month}-01`;
  const nextMonth = new Date(Date.UTC(year, monthNumber, 1)).toISOString().slice(0, 10);
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000)
    .toISOString().slice(0, 10);
  let end = nextMonth < tomorrow ? nextMonth : tomorrow;
  if (throughDay != null && throughDay > 0) {
    const lastDayOfMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
    const alignedDay = Math.min(throughDay, lastDayOfMonth);
    const alignedEnd = new Date(Date.UTC(year, monthNumber - 1, alignedDay + 1))
      .toISOString().slice(0, 10);
    if (alignedEnd < end) end = alignedEnd;
  }
  return { start, end };
}

type AvailableWeek = { value: string; start: string; end: string; label: string };
type WeekOption = AvailableWeek & { month: string; optionLabel: string };

function getAvailableWeeks(month: string, today: string, minimum: string): AvailableWeek[] {
  const [year, monthNumber] = month.split("-").map(Number);
  const monthStart = `${month}-01`;
  const nextMonth = new Date(Date.UTC(year, monthNumber, 1)).toISOString().slice(0, 10);
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000)
    .toISOString().slice(0, 10);
  const availableStart = monthStart < minimum ? minimum : monthStart;
  const availableEnd = nextMonth < tomorrow ? nextMonth : tomorrow;
  if (availableStart >= availableEnd) return [];

  const firstDay = new Date(`${monthStart}T00:00:00Z`);
  firstDay.setUTCDate(firstDay.getUTCDate() - ((firstDay.getUTCDay() + 6) % 7));

  const weeks: AvailableWeek[] = [];
  for (
    const weekStart = firstDay;
    weekStart.toISOString().slice(0, 10) < availableEnd;
    weekStart.setUTCDate(weekStart.getUTCDate() + 7)
  ) {
    const weekStartIso = weekStart.toISOString().slice(0, 10);
    const weekEnd = new Date(weekStart);
    weekEnd.setUTCDate(weekEnd.getUTCDate() + 7);
    const weekEndIso = weekEnd.toISOString().slice(0, 10);
    const start = weekStartIso < availableStart ? availableStart : weekStartIso;
    const end = weekEndIso > availableEnd ? availableEnd : weekEndIso;
    const lastDay = new Date(Date.parse(`${end}T00:00:00Z`) - 86_400_000)
      .toISOString().slice(0, 10);

    weeks.push({
      value: weekStartIso,
      start,
      end,
      label: `${dateBr(start)} a ${dateBr(lastDay)}`,
    });
  }
  return weeks;
}

// ───────────────────────────────────────────────────────────
type DailyPoint = {
  date: string; fullDate: string; leads: number;
  assinados: number; ganhos: number; protocolados: number; perdidos: number;
};
type RawSeriesItem = { data?: string; periodo?: string; total?: number; leads_recebidos?: number };

function buildDailySeries(
  start: string, end: string,
  series: {
    leads: RawSeriesItem[]; assinados: RawSeriesItem[];
    ganhos: RawSeriesItem[]; protocolados: RawSeriesItem[]; perdidos: RawSeriesItem[];
  },
): DailyPoint[] {
  const dataMap = new Map<
    string,
    { leads: number; assinados: number; ganhos: number; protocolados: number; perdidos: number }
  >();
  const process = (
    items: RawSeriesItem[] | undefined,
    field: "leads" | "assinados" | "ganhos" | "protocolados" | "perdidos",
    fallbackKey?: "leads_recebidos",
  ) => {
    for (const item of items ?? []) {
      const rawDate = item?.data ?? item?.periodo;
      if (!rawDate) continue;
      const dateStr = String(rawDate).split("T")[0];
      if (!dateStr) continue;
      const existing = dataMap.get(dateStr) ?? {
        leads: 0, assinados: 0, ganhos: 0, protocolados: 0, perdidos: 0,
      };
      const raw = (item.total ?? (fallbackKey ? (item as any)[fallbackKey] : 0) ?? 0);
      existing[field] += Number(raw) || 0;
      dataMap.set(dateStr, existing);
    }
  };
  process(series.leads, "leads", "leads_recebidos");
  process(series.assinados, "assinados");
  process(series.ganhos, "ganhos");
  process(series.protocolados, "protocolados");
  process(series.perdidos, "perdidos");

  const allDates: string[] = [];
  const [sy, sm, sd] = start.split("-").map(Number);
  const [ey, em, ed] = end.split("-").map(Number);
  const startDate = new Date(Date.UTC(sy, sm - 1, sd));
  const endDate = new Date(Date.UTC(ey, em - 1, ed));
  const cursor = new Date(startDate);
  while (cursor < endDate) {
    allDates.push(cursor.toISOString().split("T")[0]);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  if (allDates.length === 0 && start) allDates.push(start);

  return allDates.map((fullDate) => {
    const values = dataMap.get(fullDate) ?? {
      leads: 0, assinados: 0, ganhos: 0, protocolados: 0, perdidos: 0,
    };
    const [, m, d] = fullDate.split("-");
    return {
      date: `${d}/${m}`, fullDate,
      leads: values.leads, assinados: values.assinados,
      ganhos: values.ganhos, protocolados: values.protocolados, perdidos: values.perdidos,
    };
  });
}

// ───────────────────────────────────────────────────────────
type StatKey = "received" | "worked" | "contact" | "signed" | "gained" | "protocolados" | "disq";

type FiltersState = {
  equipe: string; colaborador: string; colaboradorId?: string | number;
  produto?: string;
  unidadeId?: number;
};

const STAT_CARDS: { key: StatKey; label: string; sub: string; highlight?: "signed" | "disq" | "gained" }[] = [
  { key: "received",     label: "Leads Recebidos", sub: "" },
  { key: "contact",      label: "Em contato",       sub: "" },
  { key: "signed",       label: "Assinados",        sub: "", highlight: "signed" },
  { key: "gained",       label: "Ganhos",           sub: "", highlight: "gained" },
  { key: "protocolados", label: "Protocolados",     sub: "", highlight: "gained" },
  { key: "disq",         label: "Desqualificados",  sub: "", highlight: "disq" },
];

const FUNNEL_STAGES: { key: keyof InteComerceFunnel; label: string; gradient: string }[] = [
  { key: "recebidos",     label: "Recebidos",   gradient: "from-[#3972e0] to-[#83adfa]" },
  { key: "em_contato",    label: "Em contato",    gradient: "from-[#269cc1] to-[#6ac4d5]" },
  { key: "coleta",        label: "Coleta",        gradient: "from-[#2c9aa8] to-[#5dbec4]" },
  { key: "emitidos",      label: "Emitidos",      gradient: "from-[#2c9aa8] to-[#5dbec4]" },
  { key: "assinados",     label: "Assinados",     gradient: "from-[#299875] to-[#6ac9a2]" },
  { key: "ganhos",        label: "Ganhos",        gradient: "from-[#299875] to-[#6ac9a2]" },
  { key: "protocolados",  label: "Protocolados",  gradient: "from-[#299875] to-[#6ac9a2]" },
];

const EMPTY_OVERVIEW: InteComerceOverview = {
  recebidos: 0, trabalhados_proxy: 0, em_contato_crm: 0,
  assinados: 0, ganhos: 0, protocolados: 0, desqualificados: 0,
};
const EMPTY_STRATEGIC: InteComerceStrategic = {
  recebidos: 0, em_contato: 0, assinados: 0, assinados_que_ganharam: 0,
  pct_recebidos_ate_assinados: 0, pct_recebidos_ate_em_contato: 0,
  pct_assinados_ate_ganhos: 0, variacao_safra_sem_maturidade_equivalente: null,
};
const EMPTY_FUNNEL: InteComerceFunnel = {
  recebidos: 0, trabalhados: 0, em_contato: 0, coleta: 0,
  emitidos: 0, assinados: 0, ganhos: 0, protocolados: 0,
  desqualificados_saida: 0, coleta_sem_contato_observado: 0,
};
type Row = {
  key: string; name: string; team: string;
  received: number; worked: number; contact: number; collection: number;
  signed: number; gained: number; protocolados: number;
  metaGanhosMensal: number;
};

type ComparisonSlice = Pick<InteComerceOverview, "recebidos" | "assinados" | "ganhos" | "protocolados">;
type ComparisonBlock = { day: ComparisonSlice | null; month: ComparisonSlice };
type AllResult = Awaited<ReturnType<typeof fetchInteComerceAll>>;

function ComparisonDelta({
  current,
  compared,
  currentLabel,
  comparedLabel,
}: {
  current: number;
  compared: number;
  currentLabel: string;
  comparedLabel: string;
}) {
  const variation = compared === 0 ? null : ((current - compared) / compared) * 100;
  const variationLabel = variation == null
    ? "—"
    : `${variation > 0 ? "+" : ""}${variation.toFixed(1).replace(".", ",")}%`;

  return (
    <div className="group relative inline-flex">
      <button
        type="button"
        aria-label={`Variação comparativa: ${variationLabel}. Ver totais dos períodos`}
        className={cn(
          "rounded px-1.5 py-0.5 text-[10px] md:text-xs font-semibold tabular-nums",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2F6FED]",
          variation == null
            ? "bg-slate-100 text-slate-500"
            : variation > 0
              ? "bg-emerald-50 text-emerald-700"
              : variation < 0
                ? "bg-red-50 text-red-700"
                : "bg-slate-100 text-slate-600",
        )}
      >
        {variationLabel}
      </button>
      <div
        role="tooltip"
        className={cn(
          "pointer-events-none invisible absolute bottom-full right-0 z-50 mb-2",
          "w-64 max-w-[calc(100vw-2rem)] rounded-md border border-slate-200 bg-white p-3",
          "text-xs opacity-0 shadow-md transition-opacity",
          "group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100",
        )}
      >
        <p className="mb-2 font-semibold text-slate-800">Totais comparados</p>
        <div className="flex items-center justify-between gap-3">
          <span className="text-slate-500">{currentLabel}</span>
          <strong className="tabular-nums text-slate-900">{formatInt(current)}</strong>
        </div>
        <div className="mt-1 flex items-center justify-between gap-3">
          <span className="text-slate-500">{comparedLabel}</span>
          <strong className="tabular-nums text-slate-900">{formatInt(compared)}</strong>
        </div>
      </div>
    </div>
  );
}

const REC_PRIORITY_STYLES: Record<
  RecommendationPriority,
  { border: string; bg: string; text: string; label: string; Icon: LucideIcon }
> = {
  info:    { border: "border-sky-200",   bg: "bg-sky-50",   text: "text-sky-700",   label: "Informativa", Icon: Info },
  warning: { border: "border-amber-200", bg: "bg-amber-50", text: "text-amber-700", label: "Atenção",     Icon: AlertCircle },
  danger:  { border: "border-red-200",   bg: "bg-red-50",   text: "text-red-700",   label: "Urgente",     Icon: AlertTriangle },
};

function RecomendacoesCard({ filters, colaboradores }: { filters: FiltersState; colaboradores: Collaborator[]; }) {
  const { currentUser } = useAccessControl();
  const userLevel = getAccessLevel(currentUser?.cargo, currentUser?.status);
  const canAuthorRecommendations = userLevel >= LEVELS.SUPERVISAO;
  const canDeleteAny = userLevel >= LEVELS.COORDENADOR;

  // ─── Resolução do escopo em cascata ─────────────────────────────────────
  // Ordem: base visível → unidade → equipe → colaborador.
  // - "todos" (nenhum filtro) = todos os colaboradores visíveis
  // - unidade sem equipe/colaborador = todos da unidade
  // - equipe sem colaborador = todos da equipe
  // - colaborador = somente ele (já intersectado com unidade/equipe, se setadas)
  const targetColaboradores = useMemo<Collaborator[]>(() => {
    let list = colaboradores.filter(
      (c) => !isHiddenCollaborator(c) && !isExcludedTeam((c as any).equipeNome),
    );

    // 1) Unidade — só aplica se a store carrega o campo, para não esvaziar
    //    silenciosamente a lista quando o dado não existe no front.
    if (filters.unidadeId != null) {
      const uid = Number(filters.unidadeId);
      const hasUnitField = list.some((c) => {
        const u = (c as any).unidadeId ?? (c as any).unidade_id;
        return u != null;
      });
      if (hasUnitField) {
        list = list.filter((c) => {
          const u = (c as any).unidadeId ?? (c as any).unidade_id;
          return u != null && Number(u) === uid;
        });
      }
    }

    // 2) Equipe
    if (filters.equipe && filters.equipe !== "todas") {
      const eq = normalizeKey(filters.equipe);
      list = list.filter((c) => normalizeKey(c.equipeNome) === eq);
    }

    // 3) Colaborador
    const isIndividual =
      filters.colaboradorId != null ||
      (filters.colaborador && filters.colaborador !== "todos");
    if (isIndividual) {
      list = list.filter(
        (c) =>
          (filters.colaboradorId != null &&
            String(c.id) === String(filters.colaboradorId)) ||
          (filters.colaborador &&
            filters.colaborador !== "todos" &&
            c.name === filters.colaborador),
      );
    }

    return list;
  }, [filters, colaboradores]);

  const targetLabel = useMemo(() => {
    if (targetColaboradores.length === 0) return "—";
    if (targetColaboradores.length === 1) return targetColaboradores[0].name;

    const isIndividual =
      filters.colaboradorId != null ||
      (filters.colaborador && filters.colaborador !== "todos");
    if (isIndividual && filters.colaborador && filters.colaborador !== "todos") {
      return filters.colaborador;
    }
    if (filters.equipe && filters.equipe !== "todas") {
      return `${targetColaboradores.length} colaboradores da equipe ${filters.equipe}`;
    }
    if (filters.unidadeId != null) {
      return `${targetColaboradores.length} colaboradores da unidade ${filters.unidadeId}`;
    }
    return `${targetColaboradores.length} colaboradores (todos)`;
  }, [targetColaboradores, filters]);

  const [tempRecs, setTempRecs] = useState<TemporaryRecommendation[]>([]);
  const [newRecText, setNewRecText] = useState("");
  const [newRecPriority, setNewRecPriority] = useState<RecommendationPriority>("info");
  const [sendingRec, setSendingRec] = useState(false);
  const targetIdsKey = targetColaboradores.map((c) => c.id).join(",");

  useEffect(() => {
    if (targetColaboradores.length === 0) { setTempRecs([]); return; }
    const refresh = () => {
      const all: TemporaryRecommendation[] = [];
      for (const c of targetColaboradores) all.push(...getActiveRecommendationsFor(c.id));
      setTempRecs(all);
    };
    refresh();
    const unsub = subscribeRecommendations(refresh);
    const timer = window.setInterval(refresh, 60_000);
    return () => { unsub(); window.clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetIdsKey]);

  const grouped = useMemo(() => {
    const map = new Map<string, { key: string; rec: TemporaryRecommendation; ids: string[]; targetNames: string[] }>();
    const nameById = new Map(targetColaboradores.map((c) => [String(c.id), c.name]));
    for (const r of tempRecs) {
      const key = `${r.text}|${r.authorId}|${r.expiresAt}`;
      if (!map.has(key)) map.set(key, { key, rec: r, ids: [], targetNames: [] });
      const entry = map.get(key)!;
      entry.ids.push(r.id);
      const name = nameById.get(String((r as any).targetId)) || (r as any).targetName || "—";
      if (!entry.targetNames.includes(name)) entry.targetNames.push(name);
    }
    return Array.from(map.values());
  }, [tempRecs, targetColaboradores]);

  const handleAddRec = () => {
    if (!currentUser || targetColaboradores.length === 0) return;
    const txt = newRecText.trim();
    if (!txt) return;
    setSendingRec(true);
    try {
      for (const c of targetColaboradores) {
        addRecommendation({
          targetId: c.id, targetName: c.name, targetEmail: c.email,
          authorId: currentUser.id,
          authorName: currentUser.nome ?? currentUser.email ?? "Usuário",
          authorCargo: currentUser.cargo ?? "Não informado",
          text: txt, priority: newRecPriority,
        });
      }
      setNewRecText(""); setNewRecPriority("info");
    } finally { setSendingRec(false); }
  };

  const handleRemoveRec = (ids: string[]) => { for (const id of ids) removeRecommendation(id); };
  if (!canAuthorRecommendations) return null;
  const hasTarget = targetColaboradores.length > 0;

  return (
    <details className="card mb-4 group">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-3 text-sm font-semibold text-slate-700 [&::-webkit-details-marker]:hidden">
        <Megaphone size={16} className="text-amber-600" />
        <span>Recomendações temporárias</span>
        <span className="text-[11px] text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded font-medium">Ativas por 24h</span>
        <span className="text-xs font-normal text-slate-500 ml-auto">Recomendação para: <b>{targetLabel}</b></span>
        <ChevronDown size={16} className="shrink-0 text-slate-400 transition-transform group-open:rotate-180" />
      </summary>
      <div className="border-t border-slate-100 p-4">
        <div className="flex items-center gap-2 mb-3 flex-wrap">
          <span className="text-xs text-slate-500">Orientações direcionadas ao filtro selecionado.</span>
        </div>

        {!hasTarget ? (
          <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 p-4">
            <p className="text-sm text-slate-500">
              Nenhum colaborador corresponde ao filtro atual. Ajuste os filtros
              (equipe, unidade ou colaborador) para publicar recomendações.
            </p>
          </div>
        ) : (
          <>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 mb-3">
              <p className="text-xs font-semibold text-slate-700 mb-2">
                Nova recomendação para <b>{targetLabel}</b>
              </p>
              <textarea
                value={newRecText}
                onChange={(e) => setNewRecText(e.target.value)}
                placeholder="Escreva uma orientação temporária (válida por 24h)..."
                rows={2} maxLength={500}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/20 resize-none"
              />
              <div className="flex flex-wrap items-center gap-2 mt-2 justify-between">
                <div className="flex items-center gap-1.5">
                  {(["info", "warning", "danger"] as RecommendationPriority[]).map((p) => {
                    const style = REC_PRIORITY_STYLES[p];
                    const PIcon = style.Icon;
                    const active = newRecPriority === p;
                    return (
                      <button
                        key={p}
                        type="button"
                        onClick={() => setNewRecPriority(p)}
                        className={cn(
                          "inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium border transition-colors",
                          active ? `${style.bg} ${style.text} ${style.border}` : "bg-white text-slate-500 border-slate-200 hover:bg-slate-50",
                        )}
                      >
                        <PIcon size={11} />{style.label}
                      </button>
                    );
                  })}
                  <span className="text-[11px] text-slate-400 ml-1">{newRecText.length}/500</span>
                </div>
                <button
                  type="button"
                  onClick={handleAddRec}
                  disabled={!newRecText.trim() || sendingRec}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {sendingRec ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
                  Publicar (24h)
                </button>
              </div>
            </div>

            {grouped.length > 0 ? (
              <div className="space-y-2">
                <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Orientações ativas</p>
                <ul className="space-y-2">
                  {grouped.map((entry) => {
                    const style = REC_PRIORITY_STYLES[entry.rec.priority];
                    const canDelete = canDeleteAny || entry.rec.authorId === currentUser?.id;
                    const targetsLabel =
                      entry.targetNames.length === 1
                        ? entry.targetNames[0]
                        : `${entry.targetNames.length} colaboradores`;
                    return (
                      <li key={entry.key} className={cn("flex gap-2 items-start p-3 rounded-lg border", style.border, style.bg)}>
                        <style.Icon size={15} className={cn("mt-0.5 shrink-0", style.text)} />
                        <div className="flex-1 min-w-0">
                          <p className={cn("text-sm whitespace-pre-wrap break-words", style.text)}>{entry.rec.text}</p>
                          <p className="text-[11px] text-slate-500 mt-1 flex flex-wrap items-center gap-2">
                            <span>{entry.rec.authorName} · {entry.rec.authorCargo}</span>
                            <span className="inline-flex items-center gap-1">
                              <Clock size={10} /> expira em {getRemainingTimeLabel(entry.rec.expiresAt)}
                            </span>
                            <span className="text-slate-400">· para {targetsLabel}</span>
                          </p>
                        </div>
                        {canDelete && (
                          <button
                            type="button"
                            onClick={() => handleRemoveRec(entry.ids)}
                            className="shrink-0 p-1 rounded text-slate-400 hover:text-red-600 hover:bg-white"
                            title="Remover recomendação"
                          >
                            <Trash2 size={15} />
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : (
              <p className="text-sm text-slate-400 italic">Nenhuma orientação temporária ativa para {targetLabel}.</p>
            )}
          </>
        )}
      </div>
    </details>
  );
}

const EvolucaoTooltip = ({ active, payload, label }: any) => {
  if (active && payload && payload.length) {
    return (
      <div className="bg-white border border-[#e2e8f0] rounded-lg p-3 shadow-lg text-xs max-h-60 overflow-y-auto">
        <p className="font-semibold text-[#0f172a] mb-1">{label}</p>
        {payload.map((entry: any, i: number) => (
          <p key={i} style={{ color: entry.color }} className="font-medium">
            {entry.name}: {formatInt(entry.value)}
          </p>
        ))}
      </div>
    );
  }
  return null;
};

export default function Inte_commerce() {
  const { collaborators } = useAppStore();
  const discadorCollabIndex = useMemo(
    () => buildCollabIndex(collaborators),
    [collaborators],
  );
  const hiddenDiscadorKeys = useMemo(() => {
    const ids = new Set<string>();
    const names = new Set<string>();
    for (const collaborator of collaborators) {
      if (!isHiddenCollaborator(collaborator)) continue;
      const id = collabId(collaborator);
      if (id) ids.add(id);
      const name = normKey(collaborator.name);
      if (name) names.add(name);
    }
    return { ids, names };
  }, [collaborators]);
  const [today] = useState(() => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date()));
  const [viewMode, setViewMode] = useState<"safra" | "producao">("safra");
  const [periodGranularity, setPeriodGranularity] = useState<"day" | "week" | "month">("month");
  const [selectedMonth, setSelectedMonth] = useState(today.slice(0, 7));
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [selectedWeek, setSelectedWeek] = useState<string | null>(null);
  const [comparisonDay, setComparisonDay] = useState<string | null>(null);
  const [comparisonWeek, setComparisonWeek] = useState<string | null>(null);
  const [comparisonMonth, setComparisonMonth] = useState<string | null>(null);
  const [filtersReady, setFiltersReady] = useState(false);

  // ─────────────────────────────────────────────────────────────
  // OVERLAY DE CARREGAMENTO AO TROCAR SAFRA ↔ PRODUÇÃO
  //   Marcado no clique do botão de modo e limpo no finally do
  //   reloadData. Renderizado como `absolute inset-0` DENTRO do
  //   wrapper `relative` do conteúdo — assim fica abaixo do
  //   DashboardLayout (header/título) e do FilterBar, cobrindo
  //   apenas a área dos gráficos/tabela/KPIs.
  //   O card de loading é ancorado no TOPO do conteúdo (`items-start`
  //   + `pt-4`), ficando logo abaixo do FilterBar.
  // ─────────────────────────────────────────────────────────────
  const [modeChangeInProgress, setModeChangeInProgress] = useState(false);

  const dateLimits = useMemo(
    () => getInteComerceDateLimits(new Date(`${today}T12:00:00`), 24),
    [today],
  );
  const weekOptions = useMemo(() => {
    const options: WeekOption[] = [];
    const lastMonth = today.slice(0, 7);
    let month = dateLimits.minimum.slice(0, 7);

    while (month <= lastMonth) {
      const monthWeeks = getAvailableWeeks(month, today, dateLimits.minimum);
      monthWeeks.forEach((week, index) => {
        const shortDate = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;
        options.push({
          ...week,
          month,
          optionLabel: `${month.slice(5, 7)}/${month.slice(2, 4)} · S${index + 1} (${shortDate(week.start)}–${shortDate(new Date(Date.parse(`${week.end}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10))})`,
        });
      });

      const [year, monthNumber] = month.split("-").map(Number);
      month = new Date(Date.UTC(year, monthNumber, 1)).toISOString().slice(0, 7);
    }

    return options;
  }, [dateLimits.minimum, today]);
  const weekOptionsByMonth = useMemo(() => {
    const groups = new Map<string, WeekOption[]>();
    for (const week of weekOptions) {
      const group = groups.get(week.month) ?? [];
      group.push(week);
      groups.set(week.month, group);
    }
    return Array.from(groups.entries());
  }, [weekOptions]);
  const availableWeeks = useMemo(
    () => weekOptions.filter((week) => week.month === selectedMonth),
    [selectedMonth, weekOptions],
  );
  const comparisonWeeks = useMemo(
    () => comparisonMonth
      ? weekOptions.filter((week) => week.month === comparisonMonth)
      : [],
    [comparisonMonth, weekOptions],
  );
  const activeWeek = availableWeeks.find((week) => week.value === selectedWeek)
    ?? availableWeeks.find((week) => week.start <= today && today < week.end)
    ?? availableWeeks[availableWeeks.length - 1]
    ?? null;
  const activeComparisonWeek = comparisonWeeks.find((week) => week.value === comparisonWeek) ?? null;

  const reportPeriod = useMemo(() => {
    if (periodGranularity === "day") {
      if (!selectedDay) {
        return { start: "", end: "", clipped: false, unavailable: true, limits: dateLimits };
      }
      const end = new Date(Date.parse(`${selectedDay}T00:00:00Z`) + 86_400_000)
        .toISOString().slice(0, 10);
      return {
        start: selectedDay, end, clipped: false,
        unavailable: selectedDay < dateLimits.minimum || selectedDay > today,
        limits: dateLimits,
      };
    }

    if (periodGranularity === "week") {
      return {
        start: activeWeek?.start || "",
        end: activeWeek?.end || "",
        clipped: false,
        unavailable: !activeWeek,
        limits: dateLimits,
      };
    }

    const [year, month] = selectedMonth.split("-").map(Number);
    const start = `${selectedMonth}-01`;
    const nextMonth = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
    const end = nextMonth < dateLimits.maximumExclusive ? nextMonth : dateLimits.maximumExclusive;
    return {
      start, end, clipped: false,
      unavailable: selectedMonth > today.slice(0, 7) || start < dateLimits.minimum || end <= start,
      limits: dateLimits,
    };
  }, [activeWeek, dateLimits, periodGranularity, selectedDay, selectedMonth, today]);

  // Último dia disponível no período de referência; o comparativo mensal
  // usa esse mesmo dia do mês comparado.
  const referenceDayLimit = useMemo(() => {
    if (
      periodGranularity !== "month" ||
      !reportPeriod.start ||
      !reportPeriod.end ||
      reportPeriod.unavailable
    ) return null;
    const [year, month] = reportPeriod.start.split("-").map(Number);
    const nextMonth = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
    if (reportPeriod.end >= nextMonth) return null;
    const lastAvailableDate = Date.parse(`${reportPeriod.end}T00:00:00Z`) - 86_400_000;
    if (lastAvailableDate < Date.parse(`${reportPeriod.start}T00:00:00Z`)) return null;
    return new Date(lastAvailableDate).getUTCDate();
  }, [periodGranularity, reportPeriod]);

  const comparisonPeriod = useMemo(() => {
    if (periodGranularity === "day") {
      if (!comparisonDay || comparisonDay < dateLimits.minimum || comparisonDay > today) return null;
      const end = new Date(Date.parse(`${comparisonDay}T00:00:00Z`) + 86_400_000)
        .toISOString().slice(0, 10);
      return { start: comparisonDay, end };
    }

    if (periodGranularity === "week") {
      return activeComparisonWeek
        ? { start: activeComparisonWeek.start, end: activeComparisonWeek.end }
        : null;
    }

    return comparisonMonth ? getMonthPeriod(comparisonMonth, today, referenceDayLimit) : null;
  }, [
    activeComparisonWeek, comparisonDay, comparisonMonth, dateLimits.minimum,
    periodGranularity, referenceDayLimit, today,
  ]);

  const [filters, setFilters] = useState<FiltersState>({
    equipe: "todas", colaborador: "todos", produto: "Todos", unidadeId: undefined,
  });

  const { equipe, colaborador, colaboradorId } = filters;
  const produto = filters.produto ?? "Todos";

  const [grouping, setGrouping] = useState<"person" | "team">("person");
  const [search, setSearch] = useState<string>("");
  const [sortKey, setSortKey] = useState<string>("name");
  const [sortDir, setSortDir] = useState<1 | -1>(1);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tableError, setTableError] = useState<string | null>(null);
  const [showAllReasons, setShowAllReasons] = useState(false);
  const [dataAsOf, setDataAsOf] = useState<string | null>(null);
  const [safraComparison, setSafraComparison] = useState<ComparisonBlock | null>(null);
  const [productionComparison, setProductionComparison] = useState<ComparisonBlock | null>(null);
  const [comparisonResult, setComparisonResult] = useState<AllResult | null>(null);
  const [comparisonError, setComparisonError] = useState<string | null>(null);
  const [discadorSigned, setDiscadorSigned] = useState<number | null>(null);
  const [discadorSignedError, setDiscadorSignedError] = useState<string | null>(null);
  const [discadorSignedLoading, setDiscadorSignedLoading] = useState(false);
  const [signedOriginPopoverOpen, setSignedOriginPopoverOpen] = useState(false);
  const [overview, setOverview] = useState<InteComerceOverview>(EMPTY_OVERVIEW);
  const [strategic, setStrategic] = useState<InteComerceStrategic>(EMPTY_STRATEGIC);
  const [funnel, setFunnel] = useState<InteComerceFunnel>(EMPTY_FUNNEL);
  const [reasons, setReasons] = useState<InteComerceReason[]>([]);
  const [daily, setDaily] = useState<InteComerceDaily[]>([]);
  const [dailySeries, setDailySeries] = useState<DailyPoint[]>([]);
  const [dailySeriesError, setDailySeriesError] = useState<string | null>(null);
  const [collabTable, setCollabTable] = useState<InteComerceCollaborator[]>([]);
  const [teamTable, setTeamTable] = useState<InteComerceTeam[]>([]);
  const reloadRequestRef = useRef(0);

  const reloadData = useCallback(async (opts?: { refresh?: boolean }) => {
    if (!reportPeriod.start || !reportPeriod.end) return;
    const requestId = ++reloadRequestRef.current;
    if (reportPeriod.unavailable) {
      setLoading(false);
      setModeChangeInProgress(false);
      setOverview(EMPTY_OVERVIEW);
      setStrategic(EMPTY_STRATEGIC);
      setFunnel(EMPTY_FUNNEL);
      setReasons([]);
      setDaily([]);
      setDailySeries([]);
      setDailySeriesError(null);
      setDataAsOf(null);
      setCollabTable([]);
      setTeamTable([]);
      setTableError(null);
      setDiscadorSigned(null);
      setDiscadorSignedError(null);
      setDiscadorSignedLoading(false);
      setSafraComparison(null);
      setProductionComparison(null);
      setComparisonResult(null);
      setError(
        `O período selecionado não contém datas disponíveis. Esta visão permite consultar de ${dateBr(reportPeriod.limits?.minimum || "")} até hoje.`,
      );
      return;
    }
    setLoading(true);
    setError(null);
    setTableError(null);
    setDiscadorSigned(null);
    setDiscadorSignedError(null);
    setDiscadorSignedLoading(true);

    const produtoNormalizado =
      produto && produto !== "Todos" ? produto : undefined;

    const refreshFlag = opts?.refresh === true ? ({ refresh: true as const }) : {};

    const params = {
      start: reportPeriod.start, end: reportPeriod.end,
      equipe: equipe !== "todas" ? equipe : undefined,
      colaboradorId,
      produto: produtoNormalizado,
      unidadeId: filters.unidadeId,
      mode: viewMode,
      ...refreshFlag,
    };

    console.log("[Inte_commerce] reloadData params", params);

    const dailySeriesParams = {
      start: reportPeriod.start, end: reportPeriod.end,
      equipe: equipe !== "todas" ? equipe : undefined,
      colaborador: colaborador !== "todos" ? colaborador : undefined,
      colaboradorId,
      produto: produtoNormalizado,
      granularity: "daily" as const,
      mode: viewMode,
      ...refreshFlag,
    };

    const comparisonParams = comparisonPeriod
      ? { ...params, start: comparisonPeriod.start, end: comparisonPeriod.end, mode: viewMode }
      : null;

    try {
      let allResult: { status: "fulfilled"; value: AllResult } | { status: "rejected"; reason: unknown };
      try {
        const mainData = await fetchInteComerceAll(params);
        allResult = { status: "fulfilled", value: mainData };
      } catch (reason) {
        allResult = { status: "rejected", reason };
      }
      if (requestId !== reloadRequestRef.current) return;

      if (allResult.status === "fulfilled") {
        setDataAsOf(allResult.value.dataAsOf || null);
        setOverview(allResult.value.overview || EMPTY_OVERVIEW);
        setStrategic(allResult.value.strategic || EMPTY_STRATEGIC);
        setFunnel(allResult.value.funnel || EMPTY_FUNNEL);
        setReasons(allResult.value.reasons || []);
        setDaily(allResult.value.daily || []);
        setSafraComparison((allResult.value.safraComparison as any) || null);
        setProductionComparison((allResult.value.productionComparison as any) || null);
      } else {
        console.error("Erro ao carregar indicadores de Inte_commerce:", allResult.reason);
        setError(
          allResult.reason instanceof Error ? allResult.reason.message : "Falha ao carregar os indicadores.",
        );
      }

      const dialerEnd = new Date(Date.parse(`${reportPeriod.end}T00:00:00Z`) - 86_400_000)
        .toISOString().slice(0, 10);
      const [tableResult, wave2DailyResult, dialerResult] = await Promise.allSettled([
        grouping === "team"
          ? fetchInteComerceTeams(params).then((data) => ({ kind: "team" as const, data }))
          : fetchInteComerceCollaborators(params).then((data) => ({ kind: "person" as const, data })),
        Promise.all([
          fetchLeadsRecebidos(dailySeriesParams),
          fetchAssinados(dailySeriesParams),
          fetchGanhos(dailySeriesParams),
        ]),
        fetchResultadoDiscador({ start: reportPeriod.start, end: dialerEnd }),
      ]);
      if (requestId !== reloadRequestRef.current) return;

      if (tableResult.status === "fulfilled") {
        setTableError(null);
        if (tableResult.value.kind === "team") setTeamTable(tableResult.value.data || []);
        else setCollabTable(tableResult.value.data || []);
      } else {
        console.warn("Tabela de Inte_commerce indisponível:", tableResult.reason);
        setTableError(
          tableResult.reason instanceof Error ? tableResult.reason.message : "Falha ao carregar a tabela.",
        );
        if (grouping === "team") setTeamTable([]);
        else setCollabTable([]);
      }

      if (dialerResult.status === "fulfilled") {
        const scopedDialerRows = applyScope(
          dialerResult.value.filter((row) => {
            const team = String(row.nome_equipe || "").trim().toUpperCase();
            return !isExcludedTeam(row.nome_equipe) && !EXTRA_EXCLUDED_DIALER_TEAMS.has(team);
          }),
          { equipe, colaborador, unidadeId: filters.unidadeId },
          discadorCollabIndex,
        ).filter((row) => !isHiddenRow(row, hiddenDiscadorKeys));
        setDiscadorSigned(
          scopedDialerRows.reduce((total, row) => total + (Number(row.assinados) || 0), 0),
        );
        setDiscadorSignedError(null);
      } else {
        console.error("Erro ao carregar assinados da Discadora:", dialerResult.reason);
        setDiscadorSigned(null);
        setDiscadorSignedError(
          dialerResult.reason instanceof Error
            ? dialerResult.reason.message
            : "Falha ao carregar os assinados da Discadora.",
        );
      }

      const [wave3DailyResult, monthCompareResult] = await Promise.allSettled([
        Promise.all([
          fetchProtocolados(dailySeriesParams),
          fetchPerdidos(dailySeriesParams),
        ]),
        comparisonParams ? fetchInteComerceAll(comparisonParams) : Promise.resolve(null),
      ]);
      if (requestId !== reloadRequestRef.current) return;

      if (wave2DailyResult.status === "fulfilled" && wave3DailyResult.status === "fulfilled") {
        const [leadsR, assinadosR, ganhosR] = wave2DailyResult.value;
        const [protocoladosR, perdidosR] = wave3DailyResult.value;
        setDailySeries(
          buildDailySeries(reportPeriod.start, reportPeriod.end, {
            leads: leadsR as unknown as RawSeriesItem[],
            assinados: assinadosR as unknown as RawSeriesItem[],
            ganhos: ganhosR as unknown as RawSeriesItem[],
            protocolados: protocoladosR as unknown as RawSeriesItem[],
            perdidos: perdidosR as unknown as RawSeriesItem[],
          }),
        );
        setDailySeriesError(null);
      } else {
        console.warn("[Inte_commerce] série diária parcialmente indisponível");
        setDailySeries([]);
        setDailySeriesError("Falha parcial ao carregar a série diária.");
      }

      if (comparisonParams) {
        if (monthCompareResult.status === "fulfilled" && monthCompareResult.value) {
          setComparisonResult(monthCompareResult.value as AllResult);
          setComparisonError(null);
        } else {
          setComparisonResult(null);
          setComparisonError(
            monthCompareResult.status === "rejected"
              ? (monthCompareResult.reason instanceof Error
                  ? monthCompareResult.reason.message
                  : "Falha ao carregar o mês de comparação.")
              : null,
          );
        }
      } else {
        setComparisonResult(null);
        setComparisonError(null);
      }
    } finally {
      if (requestId === reloadRequestRef.current) {
        setLoading(false);
        setModeChangeInProgress(false);
        setDiscadorSignedLoading(false);
      }
    }
  }, [
    reportPeriod, equipe, colaborador, colaboradorId, produto, filters.unidadeId,
    grouping, viewMode, comparisonPeriod, discadorCollabIndex, hiddenDiscadorKeys,
  ]);

  useEffect(() => {
    if (!filtersReady) return;
    void reloadData();
  }, [filtersReady, reloadData]);

  useEffect(() => {
    if (filtersReady) return;
    const t = setTimeout(() => {
      console.warn("[Inte_commerce] FilterBar não notificou em 8s — liberando reload");
      setFiltersReady(true);
    }, 8000);
    return () => clearTimeout(t);
  }, [filtersReady]);

  useEffect(() => {
    console.log("[Inte_commerce] filters state changed:", filters, "filtersReady=", filtersReady);
  }, [filters, filtersReady]);

  // ─────────────────────────────────────────────────────────────
  // Troca de modo: aciona overlay imediatamente (antes do refetch)
  // ─────────────────────────────────────────────────────────────
  const handleViewModeChange = useCallback((mode: "safra" | "producao") => {
    if (mode === viewMode) return;
    setModeChangeInProgress(true);
    setViewMode(mode);
  }, [viewMode]);

  const handleFilterChange = useCallback((rawFilters: Partial<FiltersState>) => {
    setLoading(true);
    setFiltersReady(true);
    setFilters((prev) => {
      const next: FiltersState = {
        ...prev,
        ...rawFilters,
        produto: (rawFilters.produto ?? prev.produto ?? "Todos") || "Todos",
      };
      if (
        prev.equipe === next.equipe &&
        prev.colaborador === next.colaborador &&
        String(prev.colaboradorId ?? "") === String(next.colaboradorId ?? "") &&
        prev.produto === next.produto &&
        prev.unidadeId === next.unidadeId
      ) return prev;
      console.log("[Inte_commerce] filters updated", { from: prev, to: next });
      return next;
    });
  }, []);

  const handleRefresh = useCallback(async () => {
    await reloadData({ refresh: true });
  }, [reloadData]);

  const aggregates = useMemo(
    () => ({
      received: overview.recebidos, worked: overview.trabalhados_proxy,
      contact: overview.em_contato_crm, signed: overview.assinados,
      gained: overview.ganhos, protocolados: overview.protocolados,
      disq: overview.desqualificados,
    }),
    [overview],
  );

  const comparisonOverview = comparisonResult?.overview ?? null;
  const comparisonFunnel = comparisonResult?.funnel ?? null;
  const comparisonStrategic = comparisonResult?.strategic ?? null;
  const comparisonReasons = comparisonResult?.reasons ?? [];
  const comparisonDaily = comparisonResult?.daily ?? [];
  const hasComparison = !!comparisonResult;
  const comparisonAggregates = useMemo<Partial<Record<StatKey, number>> | null>(
    () => comparisonOverview ? {
      received: comparisonOverview.recebidos,
      contact: comparisonOverview.em_contato_crm,
      signed: comparisonOverview.assinados,
      gained: comparisonOverview.ganhos,
      protocolados: comparisonOverview.protocolados,
      disq: comparisonOverview.desqualificados,
    } : null,
    [comparisonOverview],
  );

  const seriesData = useMemo(() => {
    if (periodGranularity !== "month") {
      return daily.map((d, index) => {
        const comp = comparisonDaily[index];
        return {
          dayOfMonth: d.dia.slice(-2), date: d.dia,
          received: d.recebidos, signed: d.assinados_ate_corte,
          receivedComp: comp?.recebidos ?? null,
          signedComp: comp?.assinados_ate_corte ?? null,
        };
      });
    }

    const compByDom = new Map<string, InteComerceDaily>();
    for (const d of comparisonDaily) compByDom.set(d.dia.slice(-2), d);
    return daily.map((d) => {
      const dom = d.dia.slice(-2);
      const comp = compByDom.get(dom);
      return {
        dayOfMonth: dom, date: d.dia,
        received: d.recebidos, signed: d.assinados_ate_corte,
        receivedComp: comp?.recebidos ?? null,
        signedComp: comp?.assinados_ate_corte ?? null,
      };
    });
  }, [daily, comparisonDaily, periodGranularity]);

  const dailyChartData = useMemo(() => {
    return dailySeries.map((d) => ({
      date: d.date, fullDate: d.fullDate,
      leads: d.leads, assinados: d.assinados,
      ganhos: d.ganhos, protocolados: d.protocolados, perdidos: d.perdidos,
    }));
  }, [dailySeries]);

  const collabMetaByKey = useMemo(() => {
    const map = new Map<string, { metaMensalGanhos: number; metaMensalAssinados: number }>();
    for (const c of collaborators) {
      const metaMensalGanhos = Number((c as any).metaMensalGanhos ?? 0);
      const metaMensalAssinados = Number((c as any).metaMensalAssinados ?? 0);
      if (c.id != null) map.set(`id:${String(c.id)}`, { metaMensalGanhos, metaMensalAssinados });
      if (c.name) map.set(`name:${c.name}`, { metaMensalGanhos, metaMensalAssinados });
    }
    return map;
  }, [collaborators]);

  const hiddenCollabKeys = useMemo(() => {
    const ids = new Set<string>();
    const names = new Set<string>();
    const namesShort = new Set<string>();
    const firstTwoNames = new Set<string>();
    const emails = new Set<string>();
    const tokenSets: string[][] = [];

    for (const c of collaborators) {
      if (!isHiddenCollaborator(c)) continue;

      if (c.id != null) ids.add(String(c.id).trim());
      if (c.email) emails.add(String(c.email).trim().toLowerCase());

      if (c.name) {
        names.add(nameKey(c.name));
        namesShort.add(nameKeyShort(c.name));
        const ft = nameKeyFirstTwo(c.name);
        if (ft) firstTwoNames.add(ft);
        const toks = nameTokens(c.name);
        if (toks.length > 0) tokenSets.push(toks);
      }
    }
    return { ids, names, namesShort, firstTwoNames, emails, tokenSets };
  }, [collaborators]);

  const hiddenByTeam = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const c of collaborators) {
      if (!isHiddenCollaborator(c)) continue;
      const eq = normalizeKey(c.equipeNome);
      if (!eq) continue;
      if (!map.has(eq)) map.set(eq, new Set());
      const set = map.get(eq)!;
      if (c.name) {
        set.add(nameKey(c.name));
        set.add(nameKeyShort(c.name));
        const ft = nameKeyFirstTwo(c.name);
        if (ft) set.add(ft);
      }
    }
    return map;
  }, [collaborators]);

  // Índice rápido de tokens de TODOS os colaboradores ativos do store
  // (para detectar "órfãos": linha da API que não casa com nenhum do store).
  const storeTokensIndex = useMemo(() => {
    const arr: string[][] = [];
    for (const c of collaborators) {
      if (!c.name) continue;
      const toks = nameTokens(c.name);
      if (toks.length > 0) arr.push(toks);
    }
    return arr;
  }, [collaborators]);

  // Diagnóstico — mostra quem está sendo ocultado no store.
  useEffect(() => {
    const desativadosNoStore = collaborators
      .filter((c) => isHiddenCollaborator(c))
      .slice(0, 20)
      .map((c) => ({
        name: c.name,
        status: (c as any).status,
        classificacaoOperacional: (c as any).classificacaoOperacional,
        cargo: (c as any).cargo,
        canal: (c as any).canal,
        grupo: (c as any).grupo,
        _pickStatus: pickStatus(c),
        _pickCargo: pickCargo(c),
        _hasDeactivatedValue: hasDeactivatedValue(c),
      }));
    console.debug("[Inte_commerce] desativados no STORE:", {
      total: hiddenCollabKeys.ids.size,
      amostra: desativadosNoStore,
    });
    if (import.meta.env.DEV && hiddenCollabKeys.tokenSets.length > 0) {
      console.debug(
        "[Inte_commerce] amostra de tokens de desativados no STORE:",
        hiddenCollabKeys.tokenSets.slice(0, 10),
      );
    }
  }, [collaborators, hiddenCollabKeys]);

  // Diagnóstico cruzado: para cada linha da tabela, mostra o que o store tem.
  useEffect(() => {
    if (!import.meta.env.DEV || !collabTable.length) return;
    const storeByName = new Map<string, any[]>();
    for (const c of collaborators) {
      const k = nameKey(c.name);
      if (!storeByName.has(k)) storeByName.set(k, []);
      storeByName.get(k)!.push(c);
    }
    const rows = collabTable.slice(0, 50).map((r) => {
      const matches = storeByName.get(nameKey(r.colaborador)) || [];
      return {
        api: r.colaborador,
        id: r.colaborador_id,
        eq: r.equipe_atual,
        storeMatches: matches.map((m) => ({
          name: m.name,
          status: m.status,
          classificacaoOperacional: m.classificacaoOperacional,
          cargo: m.cargo,
          canal: m.canal,
          grupo: m.grupo,
          _hidden: isHiddenCollaborator(m),
        })),
      };
    });
    console.debug("[Inte_commerce][CROSS] API × STORE (primeiros 50):", rows);
  }, [collabTable, collaborators]);

  const teamMetaByKey = useMemo(() => {
    const map = new Map<string, { metaMensalGanhos: number; metaMensalAssinados: number }>();
    for (const c of collaborators) {
      const key = normalizeKey(c.equipeNome);
      if (!key) continue;
      const existing = map.get(key) || { metaMensalGanhos: 0, metaMensalAssinados: 0 };
      existing.metaMensalGanhos += Number((c as any).metaMensalGanhos ?? 0);
      existing.metaMensalAssinados += Number((c as any).metaMensalAssinados ?? 0);
      map.set(key, existing);
    }
    return map;
  }, [collaborators]);

  const tableRows = useMemo<Row[]>(() => {
    if (grouping === "team") {
      return teamTable
        .filter((t) =>
          !isExcludedTeam(t.equipe) &&
          !isUnassignedName(t.equipe) &&
          !isNoTeam(t.equipe)
        )
        .map((t) => {
          const meta = teamMetaByKey.get(normalizeKey(t.equipe));
          return {
            key: t.equipe, name: t.equipe, team: t.equipe,
            received: t.recebimentos_assessor_deal_dia,
            worked: t.trabalhados, contact: t.em_contato,
            collection: t.coleta, signed: t.assinados,
            gained: t.ganhos, protocolados: t.protocolados,
            metaGanhosMensal: meta?.metaMensalGanhos ?? 0,
          };
        });
    }

    return collabTable
      .filter((c) => {
        const apiName = nameKey(c.colaborador);
        const apiNameShort = nameKeyShort(c.colaborador);
        const apiNameFT = nameKeyFirstTwo(c.colaborador);
        const apiTokens = nameTokens(c.colaborador);

        const eqNorm = normalizeKey(c.equipe_atual);
        const hiddenNamesInTeam = eqNorm ? hiddenByTeam.get(eqNorm) : undefined;

        const byTokens = hiddenCollabKeys.tokenSets.some((storeTokens) => {
          if (tokensContained(storeTokens, apiTokens)) return true;
          if (tokensContained(apiTokens, storeTokens)) return true;
          const common = storeTokens.filter((t) => apiTokens.includes(t));
          return common.length >= 2;
        });

        // Órfão: a linha da API não casa com NENHUM colaborador do store
        // (nem por nome completo, nem por tokens em qualquer direção).
        // Cobre owners do HubSpot que não existem mais no banco.
        const existsInStore = storeTokensIndex.some((storeTokens) => {
          return (
            tokensContained(storeTokens, apiTokens) ||
            tokensContained(apiTokens, storeTokens)
          );
        });
        const orphan = !existsInStore && !isUnassignedName(c.colaborador);

        const drop = {
          team: isExcludedTeam(c.equipe_atual),
          unassigned: isUnassignedName(c.colaborador),
          apiHidden: isHiddenCollaborator(c as any),
          byId:
            c.colaborador_id != null &&
            hiddenCollabKeys.ids.has(String(c.colaborador_id).trim()),
          byEmail:
            !!(c as any).colaborador_email &&
            hiddenCollabKeys.emails.has(
              String((c as any).colaborador_email).trim().toLowerCase(),
            ),
          byName: !!apiName && hiddenCollabKeys.names.has(apiName),
          byNameShort: !!apiNameShort && hiddenCollabKeys.namesShort.has(apiNameShort),
          byFirstTwo: !!apiNameFT && hiddenCollabKeys.firstTwoNames.has(apiNameFT),
          byTeam:
            !!hiddenNamesInTeam &&
            (hiddenNamesInTeam.has(apiName) ||
              hiddenNamesInTeam.has(apiNameShort) ||
              hiddenNamesInTeam.has(apiNameFT)),
          byTokens,
          orphan,
        };
        const shouldDrop = Object.values(drop).some(Boolean);

        if (import.meta.env.DEV) {
          console.debug("[row]", c.colaborador, "id:", c.colaborador_id, "eq:", c.equipe_atual, drop);
        }
        return !shouldDrop;
      })
      .map((c) => {
        const byId = c.colaborador_id != null ? collabMetaByKey.get(`id:${String(c.colaborador_id)}`) : undefined;
        const byName = collabMetaByKey.get(`name:${c.colaborador}`);
        const meta = byId ?? byName;
        return {
          key: c.colaborador_id || c.colaborador,
          name: c.colaborador,
          team: isNoTeam(c.equipe_atual) ? "—" : (c.equipe_atual || "—"),
          received: c.recebimentos_deal_dia,
          worked: c.trabalhados, contact: c.em_contato,
          collection: c.coleta, signed: c.assinados,
          gained: c.ganhos, protocolados: c.protocolados,
          metaGanhosMensal: meta?.metaMensalGanhos ?? 0,
        };
      });
  }, [grouping, collabTable, teamTable, collabMetaByKey, teamMetaByKey, hiddenCollabKeys, hiddenByTeam, storeTokensIndex]);

  const filteredTable = useMemo(() => {
    const q = search.trim().toLocaleLowerCase("pt-BR");
    let arr = tableRows;
    if (q) arr = arr.filter((r) =>
      `${r.name} ${r.team}`.toLocaleLowerCase("pt-BR").includes(q),
    );
    return [...arr].sort((a, b) => {
      if (sortKey === "metaGanhosMensal") {
        const pA = a.metaGanhosMensal ? a.gained / a.metaGanhosMensal : 0;
        const pB = b.metaGanhosMensal ? b.gained / b.metaGanhosMensal : 0;
        return (pA - pB) * sortDir;
      }
      const va: any = (a as any)[sortKey];
      const vb: any = (b as any)[sortKey];
      if (typeof va === "string" || typeof vb === "string") {
        return String(va || "").localeCompare(String(vb || ""), "pt-BR") * sortDir;
      }
      return ((va || 0) - (vb || 0)) * sortDir;
    });
  }, [tableRows, search, sortKey, sortDir]);

  // Cada etapa é calculada sobre a etapa imediatamente anterior.
  const pctOfPrevious = (index: number) => {
    if (index === 0) return "100%";
    const curr = FUNNEL_STAGES[index].key;
    const prev = FUNNEL_STAGES[index - 1].key;
    return formatPct(funnel[curr] as number, funnel[prev] as number);
  };

  const weekdays = countWeekdays(reportPeriod.start, reportPeriod.end);
  const avgSignedPerDay = weekdays ? aggregates.signed / weekdays : 0;
  const comparisonWeekdays = comparisonPeriod
    ? countWeekdays(comparisonPeriod.start, comparisonPeriod.end)
    : 0;
  const comparisonAvgSignedPerDay =
    comparisonWeekdays && comparisonStrategic
      ? comparisonStrategic.assinados / comparisonWeekdays
      : 0;

  const hasActiveFilters =
    equipe !== "todas" || colaborador !== "todos" || produto !== "Todos";

  const maxDisqReasons = reasons.reduce(
    (m, r) => Math.max(m, r.deals_desqualificados), 0,
  );

  const mergedReasons = useMemo(() => {
    const map = new Map<string, { motivo: string; current: number; comp: number }>();
    for (const r of reasons) {
      map.set(r.motivo, { motivo: r.motivo, current: r.deals_desqualificados, comp: 0 });
    }
    for (const r of comparisonReasons) {
      const e = map.get(r.motivo) || { motivo: r.motivo, current: 0, comp: 0 };
      e.comp = r.deals_desqualificados;
      map.set(r.motivo, e);
    }
    return Array.from(map.values())
      .sort((a, b) => Math.max(b.current, b.comp) - Math.max(a.current, a.comp))
      .slice(0, showAllReasons ? undefined : 10);
  }, [reasons, comparisonReasons, showAllReasons]);

  const maxMergedReason = mergedReasons.reduce(
    (m, r) => Math.max(m, r.current, r.comp), 0,
  );

  const comparisonTableRows = useMemo(() => {
    const data = viewMode === "safra" ? safraComparison : productionComparison;
    const hasComp = hasComparison;
    const metrics = [
      ["recebidos", viewMode === "producao" ? "Leads Recebidos" : "Leads Recebidos"],
      ["assinados", "Assinados"],
      ["ganhos", viewMode === "safra" ? "Ganhos (da safra)" : "Ganhos (no período)"],
      ["protocolados", viewMode === "safra" ? "Protocolados (da safra)" : "Protocolados (no período)"],
    ] as const;
    return metrics.map(([key, label]) => {
      const monthValue = (data as any)?.month?.[key] as number | undefined;
      const comparedValue = hasComp
        ? ((comparisonOverview as any)?.[key] as number | undefined)
        : undefined;
      const variation =
        hasComp && comparedValue
          ? (((monthValue || 0) - comparedValue) / comparedValue) * 100
          : null;
      return { key, label, monthValue, comparedValue, variation };
    });
  }, [viewMode, safraComparison, productionComparison, hasComparison, comparisonOverview]);

  const currentPeriodLabel = periodGranularity === "day"
    ? `Dia ${dateBr(reportPeriod.start)}`
    : periodGranularity === "week"
      ? `Semana ${activeWeek?.label ?? ""}`
      : `Total ${selectedMonth}${selectedMonth === today.slice(0, 7) ? " · até hoje" : ""}`;
  const comparedPeriodLabel = periodGranularity === "day"
    ? `Dia ${comparisonDay ? dateBr(comparisonDay) : ""}`
    : periodGranularity === "week"
      ? `Semana ${activeComparisonWeek?.label ?? ""}`
      : `Total ${comparisonMonth ?? ""}`;
  const comparedPeriodDetailLabel =
    periodGranularity === "month" && referenceDayLimit != null && comparisonPeriod
      ? `${comparedPeriodLabel} · até dia ${String(
          new Date(Date.parse(`${comparisonPeriod.end}T00:00:00Z`) - 86_400_000).getUTCDate(),
        ).padStart(2, "0")}`
      : comparedPeriodLabel;

  const handleExportCsv = () => {
    if (filteredTable.length === 0) return;
    const header = [
      grouping === "person" ? "Colaborador" : "Equipe",
      "Equipe", "Recebidos", "Em contato",
      "Coleta", "Assinados", "Ganhos", "Protocolados",
      "Meta mensal (Ganhos)", "% da meta",
    ];
    const rows = filteredTable.map((r) => [
      r.name, r.team, r.received, r.worked, r.contact,
      r.collection, r.signed, r.gained, r.protocolados,
      r.metaGanhosMensal > 0 ? r.metaGanhosMensal : "",
      r.metaGanhosMensal > 0
        ? `${((r.gained / r.metaGanhosMensal) * 100).toFixed(1).replace(".", ",")}%`
        : "",
    ]);
    const csv = "\uFEFF" + [header, ...rows]
      .map((row) => row.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(";"))
      .join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `producao_comercial_${reportPeriod.start || "inicio"}_${reportPeriod.end || "fim"}_${viewMode}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportComparison = () => {
    if (comparisonTableRows.length === 0) return;
    const hasComp = hasComparison;
    const header = ["Indicador", currentPeriodLabel];
    if (hasComp) header.push(comparedPeriodLabel, "Variação");
    const rows = comparisonTableRows.map((r) => {
      const row: (string | number)[] = [r.label];
      row.push(r.monthValue == null ? "" : r.monthValue);
      if (hasComp) {
        row.push(r.comparedValue == null ? "" : r.comparedValue);
        row.push(
          r.variation == null
            ? ""
            : `${r.variation > 0 ? "+" : ""}${r.variation.toFixed(1).replace(".", ",")}%`,
        );
      }
      return row;
    });
    const csv = "\uFEFF" + [header, ...rows]
      .map((row) => row.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(";"))
      .join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `comparativo_${viewMode}_${reportPeriod.start || selectedMonth}${comparisonPeriod ? `_vs_${comparisonPeriod.start}` : ""}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleMonthChange = (value: string) => {
    if (!/^\d{4}-\d{2}$/.test(value)) return;
    setSelectedMonth(value);
    setSelectedWeek(null);
    if (periodGranularity === "month" && comparisonMonth === value) {
      setComparisonMonth(null);
      setComparisonWeek(null);
    }
  };

  const handleDayChange = (value: string) => {
    if (!value || value < reportPeriod.limits.minimum || value > today) return;
    setSelectedDay(value);
    setSelectedMonth(value.slice(0, 7));
  };

  const handleComparisonDayChange = (value: string) => {
    if (value && (value < dateLimits.minimum || value > today)) return;
    setComparisonDay(value || null);
  };

  const handleComparisonMonthChange = (value: string) => {
    setComparisonMonth(value || null);
    setComparisonWeek(null);
  };

  const handleWeekOptionChange = (value: string) => {
    const option = weekOptions.find((week) => `${week.month}|${week.value}` === value);
    if (!option) return;
    setSelectedMonth(option.month);
    setSelectedWeek(option.value);
  };

  const handleComparisonWeekOptionChange = (value: string) => {
    const option = weekOptions.find((week) => `${week.month}|${week.value}` === value);
    if (!option) {
      setComparisonMonth(null);
      setComparisonWeek(null);
      return;
    }
    setComparisonMonth(option.month);
    setComparisonWeek(option.value);
  };

  const handleGranularityChange = (value: "day" | "week" | "month") => {
    setPeriodGranularity(value);
    if (value === "month" && comparisonMonth === selectedMonth) {
      setComparisonMonth(null);
      setComparisonWeek(null);
    }
    if (value === "day") {
      const monthStart = `${selectedMonth}-01`;
      const defaultDay = selectedMonth === today.slice(0, 7)
        ? today
        : monthStart < dateLimits.minimum ? dateLimits.minimum : monthStart;
      setSelectedDay((current) =>
        current && current.startsWith(`${selectedMonth}-`) ? current : defaultDay,
      );
    }
    if (value === "week") setSelectedWeek(null);
  };

  const comparisonSectionTitle = viewMode === "safra" ? "Comparativo de Safra" : "Comparativo de Produção";
  const comparisonSectionDescription = periodGranularity === "day"
    ? `${currentPeriodLabel} × ${comparedPeriodLabel}`
    : periodGranularity === "week"
      ? `${currentPeriodLabel} × ${comparedPeriodLabel}`
      : referenceDayLimit
        ? `Dias 01 a ${String(referenceDayLimit).padStart(2, "0")} de ${selectedMonth} × mesmo intervalo de ${comparisonMonth}.`
        : `Total de ${selectedMonth} × mês ${comparisonMonth}.`;

  const getCardLabel = (card: typeof STAT_CARDS[number]) => {
    if (card.key === "received" && viewMode === "producao") return "Leads Recebidos";
    if (card.key === "gained") return viewMode === "safra" ? "Ganhos" : "Ganhos";
    if (card.key === "protocolados") return viewMode === "safra" ? "Protocolados" : "Protocolados";
    return card.label;
  };

  const headerControls = (
    <div className="flex flex-wrap items-center gap-2">
      <div
        className="flex items-center rounded-lg border border-slate-200 bg-white overflow-hidden"
        role="group"
        aria-label="Modo do relatório"
      >
        {([["safra", "Safra"], ["producao", "Produção"]] as const).map(([mode, label]) => (
          <button
            key={mode}
            type="button"
            aria-pressed={viewMode === mode}
            onClick={() => handleViewModeChange(mode)}
            className={cn(
              "px-2.5 py-1.5 text-[11px] font-semibold transition-colors",
              viewMode === mode ? "bg-blue-600 text-white" : "bg-white text-slate-600 hover:bg-slate-50",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      <div
        className="flex items-center rounded-lg border border-slate-200 bg-white overflow-hidden"
        role="group"
        aria-label="Intervalo de datas"
      >
        {([["day", "Dia"], ["week", "Semana"], ["month", "Mês"]] as const).map(([granularity, label]) => (
          <button
            key={granularity}
            type="button"
            aria-pressed={periodGranularity === granularity}
            onClick={() => handleGranularityChange(granularity)}
            className={cn(
              "px-2.5 py-1.5 text-[11px] font-semibold transition-colors",
              periodGranularity === granularity
                ? "bg-blue-600 text-white"
                : "bg-white text-slate-600 hover:bg-slate-50",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="flex items-center gap-1">
        {periodGranularity === "day" && (
          <>
            <input
              type="date"
              min={dateLimits.minimum}
              max={today}
              value={selectedDay ?? ""}
              onChange={(event) => handleDayChange(event.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-normal text-slate-700"
              title="Dia da safra"
              aria-label="Dia da safra"
            />
            <span className="text-[10px] font-semibold text-slate-400 px-0.5">vs</span>
            <input
              type="date"
              min={dateLimits.minimum}
              max={today}
              value={comparisonDay ?? ""}
              onChange={(event) => handleComparisonDayChange(event.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-normal text-slate-700"
              title="Dia para comparação (opcional)"
              aria-label="Dia para comparação (opcional)"
            />
            {comparisonDay && (
              <button
                type="button"
                onClick={() => setComparisonDay(null)}
                className="rounded-md px-1.5 py-1 text-[10px] font-semibold text-slate-500 hover:bg-slate-100"
                title="Limpar dia de comparação"
                aria-label="Limpar dia de comparação"
              >
                ×
              </button>
            )}
          </>
        )}
        {periodGranularity === "week" && (
          <>
            <select
              value={activeWeek ? `${selectedMonth}|${activeWeek.value}` : ""}
              onChange={(event) => handleWeekOptionChange(event.target.value)}
              className="w-[190px] max-w-[42vw] rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-normal text-slate-700"
              title="Semana principal"
              aria-label="Semana principal"
            >
              {weekOptionsByMonth.map(([month, weeks]) => (
                <optgroup key={month} label={`Mês ${month.slice(5, 7)}/${month.slice(0, 4)}`}>
                  {weeks.map((week) => (
                    <option key={`${week.month}|${week.value}`} value={`${week.month}|${week.value}`}>
                      {week.optionLabel}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <span className="text-[10px] font-semibold text-slate-400 px-0.5">vs</span>
            <select
              value={comparisonMonth && comparisonWeek ? `${comparisonMonth}|${comparisonWeek}` : ""}
              onChange={(event) => handleComparisonWeekOptionChange(event.target.value)}
              className="w-[190px] max-w-[42vw] rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-normal text-slate-700"
              title="Semana para comparação"
              aria-label="Semana para comparação"
            >
              <option value="">Comparar com...</option>
              {weekOptionsByMonth.map(([month, weeks]) => (
                <optgroup key={month} label={`Mês ${month.slice(5, 7)}/${month.slice(0, 4)}`}>
                  {weeks.map((week) => (
                    <option key={`${week.month}|${week.value}`} value={`${week.month}|${week.value}`}>
                      {week.optionLabel}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            {!availableWeeks.length && (
              <span className="text-xs text-slate-500">Nenhuma semana disponível neste mês</span>
            )}
            {comparisonMonth && !comparisonWeeks.length && (
              <span className="text-xs text-slate-500">Nenhuma semana disponível para comparar</span>
            )}
          </>
        )}
        {periodGranularity === "month" && (
          <>
            <input
              type="month"
              min={dateLimits.minimum.slice(0, 7)}
              max={today.slice(0, 7)}
              value={selectedMonth}
              onChange={(event) => handleMonthChange(event.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-normal text-slate-700"
              title="Mês de referência"
              aria-label="Mês de referência"
            />
            <span className="text-[10px] font-semibold text-slate-400 px-0.5">vs</span>
            <input
              type="month"
              min={dateLimits.minimum.slice(0, 7)}
              max={today.slice(0, 7)}
              value={comparisonMonth ?? ""}
              onChange={(event) => handleComparisonMonthChange(event.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-normal text-slate-700"
              title="Mês de comparação (opcional)"
              aria-label="Mês de comparação (opcional)"
              placeholder="Comparar"
            />
          </>
        )}
        {(periodGranularity === "month" || periodGranularity === "week") && comparisonMonth && (
          <button
            type="button"
            onClick={() => {
              setComparisonMonth(null);
              setComparisonWeek(null);
            }}
            className="rounded-md px-1.5 py-1 text-[10px] font-semibold text-slate-500 hover:bg-slate-100"
            title="Limpar comparação"
            aria-label="Limpar comparação"
          >
            ×
          </button>
        )}
      </div>
    </div>
  );

  return (
    <DashboardLayout
      title="Comercial"
      subtitle=""
      showPeriodFilter={false}
      headerActions={headerControls}
    >
      <FilterBar
        onFilterChange={handleFilterChange}
        showColaboradorFilter={true}
        className="mb-4"
      />

      {/*
        Container com posicionamento relativo. O overlay de
        carregamento é `absolute inset-0` DENTRO deste wrapper,
        ficando restrito à área de conteúdo (abaixo do header do
        DashboardLayout e do FilterBar). O card de loading é
        ancorado no TOPO do conteúdo (`items-start` + `pt-4`),
        ficando logo abaixo do FilterBar.
      */}
      <div className="relative">
        {hasComparison && (
          <details className="card mb-4 mt-3 group">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2.5 [&::-webkit-details-marker]:hidden">
              <div className="flex-1 min-w-0">
                <h2 className="text-base font-bold text-slate-800">{comparisonSectionTitle}</h2>
                <p className="mt-0.5 text-[11px] text-slate-500 truncate">{comparisonSectionDescription}</p>
              </div>
              <button
                type="button"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  handleExportComparison();
                }}
                disabled={comparisonTableRows.length === 0}
                className="inline-flex items-center gap-1 px-2 py-1 border border-[#e2e8f0] rounded-md text-[11px] font-semibold text-[#475569] bg-white hover:bg-[#f1f5f9] disabled:opacity-50 disabled:cursor-not-allowed"
                title="Exportar comparativo em CSV"
              >
                <Download className="w-3 h-3" />
                CSV
              </button>
              <ChevronDown size={15} className="shrink-0 text-slate-400 transition-transform group-open:rotate-180" />
            </summary>
            <div className="overflow-x-auto border-t border-slate-100 [&_th]:py-1.5 [&_th]:text-[11px] [&_td]:py-1.5 [&_td]:text-[11px]">
              <table className="simple-table w-full">
                <thead>
                  <tr>
                    <th>Indicador</th>
                    <th className="text-right">{currentPeriodLabel}</th>
                    <th className="text-right">{comparedPeriodLabel}</th>
                    <th className="text-right">Variação entre períodos</th>
                  </tr>
                </thead>
                <tbody>
                  {comparisonTableRows.map((r) => (
                    <tr key={r.key}>
                      <td className="font-semibold">{r.label}</td>
                      <td className="text-right tabular-nums">{r.monthValue == null ? "—" : formatInt(r.monthValue)}</td>
                      <td className="text-right tabular-nums">{r.comparedValue == null ? "—" : formatInt(r.comparedValue)}</td>
                      <td className="text-right tabular-nums">
                        {r.variation == null
                          ? "—"
                          : `${r.variation > 0 ? "+" : ""}${r.variation.toFixed(1).replace(".", ",")}%`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {comparisonError && (
              <p className="border-t border-red-100 bg-red-50 px-4 py-1.5 text-[11px] text-red-700">
                Não foi possível carregar o mês de comparação: {comparisonError}
              </p>
            )}
          </details>
        )}

        {dataAsOf && (
          <div className="mb-4 text-xs text-slate-500" role="status">
            Dados consultados até {dateTimeBr(dataAsOf)}.
          </div>
        )}

        {hasActiveFilters && (
          <div className="mb-4 px-4 py-2 bg-[#eff6ff] rounded-lg text-xs text-[#2F6FED] flex items-center gap-2 flex-wrap">
            <span>📊</span>
            <span>
              Mostrando dados de:
              {equipe !== "todas" && ` ${equipe}`}
              {colaborador !== "todos" && ` - ${colaborador}`}
              {produto !== "Todos" && ` - Produto: ${produto}`}
            </span>
          </div>
        )}

        {error && (
          <div className="mb-4 bg-red-50 text-red-700 p-3 rounded-lg text-xs flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
            <div>
              <p className="font-semibold">Não foi possível carregar os dados.</p>
              <p className="mt-0.5">{error}</p>
              <button
                type="button"
                onClick={() => void reloadData()}
                className="mt-2 px-3 py-1 bg-red-600 text-white rounded text-[11px] font-semibold hover:bg-red-700"
              >
                Tentar novamente
              </button>
            </div>
          </div>
        )}

        {/* 1) VISÃO GERAL */}
        <div className="mb-6">
          <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
            <div>
              <h2 className="text-lg font-bold text-[#0f172a]">
                Visão geral do funil
                {periodGranularity === "day" && reportPeriod.start &&
                  ` · ${viewMode === "safra" ? "Safra" : "Produção"} de ${dateBr(reportPeriod.start)}`}
                {periodGranularity === "week" && activeWeek &&
                  ` · ${viewMode === "safra" ? "Safra" : "Produção"} da semana ${activeWeek.label}`}
              </h2>
            </div>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4 xl:gap-6">
            {STAT_CARDS.map((card) => {
              const isSignedCard = card.key === "signed";
              const valueClassName = cn(
                "text-3xl md:text-4xl font-extrabold tabular-nums leading-none",
                card.highlight === "signed" && "text-[#2F6FED]",
                card.highlight === "gained" && "text-[#16A34A]",
                card.highlight === "disq" && "text-[#DC2626]",
                !card.highlight && "text-[#0f172a]",
              );
              const comparedValue = comparisonAggregates?.[card.key];
              const cardContent = (
                <div
                  key={card.key}
                  role={isSignedCard ? "button" : undefined}
                  tabIndex={isSignedCard ? 0 : undefined}
                  aria-label={isSignedCard ? "Detalhar assinados por origem" : undefined}
                  aria-haspopup={isSignedCard ? "dialog" : undefined}
                  onClick={isSignedCard
                    ? () => setSignedOriginPopoverOpen((open) => !open)
                    : undefined}
                  onKeyDown={isSignedCard ? (event) => {
                    if (
                      event.target !== event.currentTarget ||
                      (event.key !== "Enter" && event.key !== " ")
                    ) return;
                    event.preventDefault();
                    setSignedOriginPopoverOpen((open) => !open);
                  } : undefined}
                  className={cn(
                    "card relative flex min-h-[110px] flex-col justify-between px-4 pt-4 md:px-5 md:pt-5",
                    hasComparison
                      ? "min-h-[140px] pb-12 md:pb-12"
                      : "pb-4 md:pb-5",
                    isSignedCard && "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2F6FED]",
                  )}
                >
                  <div className="text-xs md:text-sm text-[#64748b] font-medium leading-tight min-h-[28px]">
                    {getCardLabel(card)}
                  </div>
                  <div className="mt-2 min-w-0 w-full">
                    {isSignedCard ? (
                      <span className={cn(valueClassName, "inline-flex max-w-full items-center gap-1.5 whitespace-nowrap tracking-tight")}>
                        {formatInt(aggregates[card.key])}
                        <Info size={15} aria-hidden="true" />
                      </span>
                    ) : (
                      <span className={cn(valueClassName, "whitespace-nowrap tracking-tight")}>
                        {formatInt(aggregates[card.key])}
                      </span>
                    )}
                  </div>
                  {hasComparison && comparedValue != null && (
                    <div className="absolute bottom-3 right-4">
                      <ComparisonDelta
                        current={aggregates[card.key]}
                        compared={comparedValue}
                        currentLabel={currentPeriodLabel}
                        comparedLabel={comparedPeriodDetailLabel}
                      />
                    </div>
                  )}
                </div>
              );

              if (!isSignedCard) return cardContent;

              return (
                <Popover
                  key={card.key}
                  open={signedOriginPopoverOpen}
                  onOpenChange={setSignedOriginPopoverOpen}
                >
                  <PopoverAnchor asChild>{cardContent}</PopoverAnchor>
                  <PopoverContent align="start" className="w-72 p-3 text-xs">
                    <p className="mb-2 font-semibold text-slate-800">
                      Origem dos assinados · {currentPeriodLabel}
                    </p>
                    {discadorSignedLoading ? (
                      <p className="text-slate-500">Carregando dados da Discadora…</p>
                    ) : discadorSignedError ? (
                      <div className="space-y-2 text-red-700">
                        <p>Não foi possível carregar a quantidade da Discadora.</p>
                        <p className="text-[11px]">{discadorSignedError}</p>
                        <button
                          type="button"
                          onClick={() => void reloadData()}
                          className="font-semibold underline underline-offset-2"
                        >
                          Tentar novamente
                        </button>
                      </div>
                    ) : discadorSigned == null ? (
                      <p className="text-slate-500">Os dados da Discadora ainda não estão disponíveis.</p>
                    ) : (
                      <>
                        <div className="flex items-center justify-between gap-3">
                          <span className="text-slate-500">Discadora</span>
                          <strong className="tabular-nums text-slate-900">
                            {formatInt(discadorSigned)}
                          </strong>
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-3">
                          <span className="text-slate-500">Outros ambientes</span>
                          <strong className="tabular-nums text-slate-900">
                            {formatInt(aggregates.signed - discadorSigned)}
                          </strong>
                        </div>
                        <div className="mt-2 flex items-center justify-between gap-3 border-t border-slate-200 pt-2">
                          <span className="font-semibold text-slate-700">Total do funil</span>
                          <strong className="tabular-nums text-slate-900">
                            {formatInt(aggregates.signed)}
                          </strong>
                        </div>
                        {discadorSigned > aggregates.signed && (
                          <p className="mt-2 text-[11px] leading-snug text-amber-700">
                            A Discadora supera o total do funil; a diferença entre as fontes é exibida para conferência.
                          </p>
                        )}
                      </>
                    )}
                  </PopoverContent>
                </Popover>
              );
            })}
          </div>
        </div>

        {/* 2) PERFORMANCE COMERCIAL */}
        <div className="mb-6">
          <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
            <div><h2 className="text-lg font-bold text-[#0f172a]">Performance Comercial</h2></div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
            <div className="card p-5 relative overflow-hidden">
              <div className="absolute inset-x-0 top-0 h-1 bg-[#407de5]" />
              <h3 className="text-sm font-bold text-[#50627a]">Média de assinados / dia</h3>
              <div className="text-4xl font-black tracking-tight mt-3 tabular-nums text-[#0f172a]">
                {avgSignedPerDay.toFixed(1).replace(".", ",")}
              </div>
            </div>
            <div className="card p-5 relative overflow-hidden">
              <div className="absolute inset-x-0 top-0 h-1 bg-[#1a9ac5]" />
              <h3 className="text-sm font-bold text-[#50627a]">Conversão geral operacional</h3>
              <div className="text-4xl font-black tracking-tight mt-3 tabular-nums text-[#0f172a]">
                {strategic.pct_recebidos_ate_assinados != null
                  ? `${strategic.pct_recebidos_ate_assinados.toFixed(1).replace(".", ",")}%`
                  : "—"}
              </div>
            </div>
            <div className="card p-5 relative overflow-hidden">
              <div className="absolute inset-x-0 top-0 h-1 bg-[#189e79]" />
              <h3 className="text-sm font-bold text-[#50627a]">
                Conversão assinados → ganhos
              </h3>
              <div className="text-4xl font-black tracking-tight mt-3 tabular-nums text-[#0f172a]">
                {viewMode === "producao"
                  ? aggregates.signed > 0
                    ? `${((aggregates.gained / aggregates.signed) * 100).toFixed(1).replace(".", ",")}%`
                    : "—"
                  : strategic.pct_assinados_ate_ganhos != null
                    ? `${strategic.pct_assinados_ate_ganhos.toFixed(1).replace(".", ",")}%`
                    : "—"}
              </div>
            </div>
          </div>
        </div>

        <RecomendacoesCard filters={filters} colaboradores={collaborators} />

        {/* 3) FUNIL + DESQUALIFICAÇÃO */}
        <div className="mb-6">
          <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
            <div>
              <h2 className="text-lg font-bold text-[#0f172a]">
                Progressão do funil Comercial e Desqualificação
              </h2>
            </div>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-stretch">
            <div className="card p-5 lg:col-span-2 h-full flex flex-col">
              <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
                <h3 className="text-sm font-bold text-[#0f172a]">Progressão do Funil Comercial</h3>
                {comparisonFunnel && (
                  <div className="flex items-center gap-3 text-[10px] text-slate-500">
                    <span className="flex items-center gap-1">
                      <span className="inline-block w-3 h-1.5 rounded-full bg-slate-400/50" /> Comparação
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="inline-block w-3 h-2.5 rounded-full bg-gradient-to-r from-[#3972e0] to-[#83adfa]" /> Referência
                    </span>
                  </div>
                )}
              </div>
              <div className="flex-1 flex flex-col justify-between gap-2">
                {FUNNEL_STAGES.map((stage, i) => {
                  const value = (funnel[stage.key] as number) || 0;
                  const base = funnel.recebidos;
                  const width = base ? Math.max(2, (value / base) * 100) : 2;
                  const compValue = comparisonFunnel ? ((comparisonFunnel[stage.key] as number) || 0) : null;
                  const compBase = comparisonFunnel?.recebidos;
                  const compWidth = comparisonFunnel && compBase
                    ? Math.max(2, (compValue! / compBase) * 100)
                    : 0;
                  const grid = comparisonFunnel
                    ? "grid-cols-[110px_1fr_56px_56px_56px]"
                    : "grid-cols-[110px_1fr_70px_70px]";
                  return (
                    <div
                      key={stage.key}
                      className={cn("w-full grid items-center gap-3 text-xs py-1 px-1", grid)}
                    >
                        <span className="font-medium text-[#0f172a] text-left">{stage.label}</span>
                        <div className="flex flex-col gap-0.5">
                          {comparisonFunnel && (
                            <div className="h-1.5 rounded-full bg-[#edf2f8] overflow-hidden">
                              <div className="h-full rounded-full bg-slate-400/50" style={{ width: `${compWidth}%` }} />
                            </div>
                          )}
                          <div className="h-2.5 rounded-full bg-[#edf2f8] overflow-hidden">
                            <div className={cn("h-full rounded-full bg-gradient-to-r", stage.gradient)} style={{ width: `${width}%` }} />
                          </div>
                        </div>
                        <span className="font-bold text-right text-[#0f172a] tabular-nums">{formatInt(value)}</span>
                        {comparisonFunnel && (
                          <span className="text-right text-slate-400 tabular-nums">{formatInt(compValue || 0)}</span>
                        )}
                        <span className="text-right text-[#94a3b8] tabular-nums">{pctOfPrevious(i)}</span>
                    </div>
                  );
                })}
                <div
                  className={cn(
                    "w-full grid items-center gap-3 text-xs border-t border-dashed border-[#e2e8f0] pt-3 mt-1 py-1 px-1",
                    comparisonFunnel
                      ? "grid-cols-[110px_1fr_56px_56px_56px]"
                      : "grid-cols-[110px_1fr_70px_70px]",
                  )}
                >
                  <span className="font-medium text-[#DC2626] text-left">↳ Desqualificados</span>
                  <div className="flex flex-col gap-0.5">
                    {comparisonFunnel && (
                      <div className="h-1.5 rounded-full bg-[#fef2f2] overflow-hidden">
                        <div
                          className="h-full rounded-full bg-[#df8d93]/60"
                          style={{
                            width: `${
                              comparisonFunnel.recebidos
                                ? Math.max(2, (comparisonFunnel.desqualificados_saida / comparisonFunnel.recebidos) * 100)
                                : 2
                            }%`,
                          }}
                        />
                      </div>
                    )}
                    <div className="h-2.5 rounded-full bg-[#fef2f2] overflow-hidden">
                      <div
                        className="h-full rounded-full bg-[#df8d93]"
                        style={{
                          width: `${
                            funnel.recebidos
                              ? Math.max(2, (funnel.desqualificados_saida / funnel.recebidos) * 100)
                              : 2
                          }%`,
                        }}
                      />
                    </div>
                  </div>
                  <span className="font-bold text-right text-[#0f172a] tabular-nums">
                    {formatInt(funnel.desqualificados_saida)}
                  </span>
                  {comparisonFunnel && (
                    <span className="text-right text-slate-400 tabular-nums">
                      {formatInt(comparisonFunnel.desqualificados_saida)}
                    </span>
                  )}
                  <span className="text-right text-[#94a3b8] tabular-nums">
                    {formatPct(funnel.desqualificados_saida, funnel.recebidos)}
                  </span>
                </div>
              </div>
            </div>

            <div className="card p-5 h-full flex flex-col">
              <div className="flex items-center justify-between flex-wrap gap-2 mb-4">
                <h3 className="text-sm font-bold text-[#0f172a]">Principais motivos de desqualificação</h3>
              </div>
              <div className="space-y-3 flex-1">
                {mergedReasons.length === 0 && (
                  <p className="text-xs text-[#94a3b8]">
                    {loading ? "Carregando motivos…" : "Nenhum motivo registrado no período."}
                  </p>
                )}
                {mergedReasons.map((reason) => {
                  const width = maxMergedReason
                    ? Math.max(2, (reason.current / maxMergedReason) * 100)
                    : 2;
                  const compWidth = maxMergedReason && hasComparison
                    ? Math.max(2, (reason.comp / maxMergedReason) * 100)
                    : 0;
                  const displayMotivo = formatMotivo(reason.motivo);
                  return (
                    <div key={reason.motivo} className="grid grid-cols-[1fr_1.6fr_56px] items-center gap-3 text-xs">
                      <span className="text-[#0f172a] font-medium leading-tight break-words min-w-0" title={displayMotivo}>
                        {displayMotivo}
                      </span>
                      <div className="flex flex-col gap-0.5">
                        {hasComparison && (
                          <div className="h-1.5 rounded-full bg-[#edf1f7] overflow-hidden">
                            <div className="h-full rounded-full bg-slate-400/50" style={{ width: `${compWidth}%` }} />
                          </div>
                        )}
                        <div className="h-2 rounded-full bg-[#edf1f7] overflow-hidden">
                          <div className="h-full rounded-full bg-[#d99362]" style={{ width: `${width}%` }} />
                        </div>
                      </div>
                      <div className="text-right">
                        {hasComparison && (
                          <strong className="text-[10px] text-slate-400 tabular-nums">{formatInt(reason.comp)}</strong>
                        )}<br/>
                        <strong className="text-[#0f172a] tabular-nums">{formatInt(reason.current)}</strong>
                      </div>
                    </div>
                  );
                })}
              </div>
              {reasons.length > 10 && (
                <button
                  type="button"
                  aria-expanded={showAllReasons}
                  aria-label={showAllReasons ? "Mostrar menos motivos" : "Mostrar todos os motivos"}
                  title={showAllReasons ? "Mostrar menos" : "Mostrar todos os motivos"}
                  onClick={() => setShowAllReasons((expanded) => !expanded)}
                  className="mt-5 rounded px-2 py-1 text-sm font-bold text-[#2F6FED] hover:bg-[#eff6ff] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2F6FED]"
                >
                  {showAllReasons ? "Mostrar menos" : "..."}
                </button>
              )}
            </div>
          </div>
        </div>

        {/* 4) TABELA DE PRODUÇÃO */}
        <div className="mb-6">
          <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
            <div><h2 className="text-lg font-bold text-[#0f172a]">Tabela de Produção comercial</h2></div>
            <span className="badge info">
              {formatInt(filteredTable.length)} {grouping === "person" ? "colaboradores" : "equipes"}
            </span>
          </div>
          {tableError && (
            <div className="mb-3 bg-amber-50 text-amber-800 p-3 rounded-lg text-xs flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <div>
                <p className="font-semibold">Não foi possível carregar a tabela.</p>
                <p className="mt-0.5">{tableError}</p>
              </div>
            </div>
          )}
          <div className="card">
            <div className="p-5 border-b border-[#e2e8f0]">
              <div className="flex items-center justify-between flex-wrap gap-3">
                <div><h3 className="text-sm font-bold text-[#0f172a]">Produção comercial</h3></div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex rounded-lg border border-[#e2e8f0] overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setGrouping("person")}
                      className={cn(
                        "px-3 py-1.5 text-xs font-semibold transition-colors",
                        grouping === "person" ? "bg-[#eff6ff] text-[#2F6FED]" : "bg-white text-[#64748b] hover:bg-[#f8fafc]",
                      )}
                    >
                      Por colaborador
                    </button>
                    <button
                      type="button"
                      onClick={() => setGrouping("team")}
                      className={cn(
                        "px-3 py-1.5 text-xs font-semibold border-l border-[#e2e8f0] transition-colors",
                        grouping === "team" ? "bg-[#eff6ff] text-[#2F6FED]" : "bg-white text-[#64748b] hover:bg-[#f8fafc]",
                      )}
                    >
                      Por equipe
                    </button>
                  </div>
                  <input
                    type="search"
                    placeholder="Buscar colaborador / equipe"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    className="px-3 py-2 border border-[#e2e8f0] rounded-lg text-sm bg-white min-w-[220px]"
                  />
                  <button
                    type="button"
                    onClick={handleExportCsv}
                    disabled={filteredTable.length === 0}
                    className="inline-flex items-center gap-1.5 px-3 py-2 border border-[#e2e8f0] rounded-lg text-sm font-semibold text-[#475569] bg-white hover:bg-[#f1f5f9] disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Exportar CSV
                  </button>
                </div>
              </div>
            </div>
            <div className="overflow-x-auto max-h-[460px] overflow-y-auto">
              <table className="simple-table w-full">
                <thead className="sticky top-0 bg-white z-10">
                  <tr>
                    {[
                      { key: "name", label: grouping === "person" ? "Colaborador" : "Equipe" },
                      { key: "received", label: "Recebidos" },
                      { key: "contact", label: "Em contato" },
                      { key: "collection", label: "Coleta" },
                      { key: "signed", label: "Assinados" },
                      { key: "gained", label: viewMode === "safra" ? "Ganhos (safra)" : "Ganhos (produção)" },
                      { key: "protocolados", label: viewMode === "safra" ? "Protocolados (safra)" : "Protocolados (produção)" },
                      { key: "metaGanhosMensal", label: "Meta × Realizado" },
                    ].map((col) => (
                      <th
                        key={col.key}
                        onClick={() => {
                          if (sortKey === col.key) setSortDir((d) => (d === 1 ? -1 : 1));
                          else { setSortKey(col.key); setSortDir(-1); }
                        }}
                        className={cn(
                          "cursor-pointer hover:text-[#2F6FED]",
                          col.key !== "name" && "text-right",
                        )}
                      >
                        {col.label}
                        {sortKey === col.key && (sortDir === 1 ? " ↑" : " ↓")}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filteredTable.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="text-center py-8 text-[#64748b]">
                        Nenhum {grouping === "person" ? "colaborador" : "equipe"} encontrado para os filtros selecionados.
                      </td>
                    </tr>
                  ) : (
                    filteredTable.map((row) => {
                      const metaPct = row.metaGanhosMensal > 0
                        ? Math.min(100, (row.gained / row.metaGanhosMensal) * 100)
                        : 0;
                      const metaColor =
                        row.metaGanhosMensal === 0
                          ? "#cbd5e1"
                          : row.gained >= row.metaGanhosMensal
                            ? "#16A34A"
                            : row.gained >= row.metaGanhosMensal * 0.7
                              ? "#2F6FED"
                              : "#EA8C1D";
                      return (
                        <tr key={row.key}>
                          <td>
                            <div className="flex items-center gap-2">
                              <div className="w-8 h-8 rounded-full bg-[#e8effb] text-[#3c72bf] flex items-center justify-center text-[10px] font-bold flex-shrink-0">
                                {(row.name || "?").split(" ").map((s: string) => s[0]).slice(0, 2).join("").toUpperCase()}
                              </div>
                              <div className="min-w-0">
                                <div className="text-sm font-semibold text-[#0f172a] truncate">{row.name}</div>
                                <div className="text-[11px] text-[#94a3b8] truncate">{row.team}</div>
                              </div>
                            </div>
                          </td>
                          <td className="text-right tabular-nums">{formatInt(row.received)}</td>
                          <td className="text-right tabular-nums">{formatInt(row.worked)}</td>
                          <td className="text-right tabular-nums">{formatInt(row.contact)}</td>
                          <td className="text-right tabular-nums">{formatInt(row.collection)}</td>
                          <td className="text-right tabular-nums font-bold text-[#0f172a]">{formatInt(row.signed)}</td>
                          <td className="text-right tabular-nums">{formatInt(row.gained)}</td>
                          <td className="text-right tabular-nums">{formatInt(row.protocolados)}</td>
                          <td className="text-right">
                            {row.metaGanhosMensal > 0 ? (
                              <div className="inline-flex flex-col items-end gap-0.5 min-w-[90px]">
                                <div className="text-[11px] tabular-nums text-[#0f172a]">
                                  <span className="font-bold">{formatInt(row.gained)}</span>
                                  <span className="text-slate-400"> / </span>
                                  <span>{formatInt(row.metaGanhosMensal)}</span>
                                </div>
                                <div className="w-24 h-1.5 rounded-full bg-[#edf1f7] overflow-hidden">
                                  <div
                                    className="h-full rounded-full transition-all"
                                    style={{ width: `${metaPct}%`, background: metaColor }}
                                  />
                                </div>
                                <span className="text-[10px] tabular-nums" style={{ color: metaColor }}>
                                  {metaPct.toFixed(0)}%
                                  {row.gained >= row.metaGanhosMensal ? " · Atingido" : ""}
                                </span>
                              </div>
                            ) : (
                              <span className="text-[11px] text-slate-400">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* 5) EVOLUÇÃO DIÁRIA */}
        <div className="mb-6">
          <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
            <div><h2 className="text-lg font-bold text-[#0f172a]">Recebidos × Assinados por dia</h2></div>
          </div>
          <div className="card p-5">
            <div className="flex items-center justify-between flex-wrap gap-2 mb-4">
              {comparisonResult && (
                <div className="flex items-center gap-3 text-[10px] text-slate-500">
                  <span className="flex items-center gap-1">
                    <span className="inline-block w-3 h-2 rounded-sm bg-[#9bc1fb]/50" /> Recebidos (comp.)
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="inline-block w-3 h-2 rounded-sm bg-[#9bc1fb]" /> Recebidos (ref.)
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="inline-block w-3 h-2 rounded-sm bg-[#2866dd]/50" /> Assinados (comp.)
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="inline-block w-3 h-2 rounded-sm bg-[#2866dd]" /> Assinados (ref.)
                  </span>
                </div>
              )}
            </div>
            {seriesData.length === 0 ? (
              <div className="flex items-center justify-center h-[260px] text-[#94a3b8] text-sm">
                {loading ? (<><Loader2 className="w-4 h-4 animate-spin mr-2" />Aguardando período…</>) : "Nenhum dado diário disponível no período."}
              </div>
            ) : (
              <ResponsiveContainer width="100%" height={280}>
                <BarChart data={seriesData} barGap={comparisonResult ? 1 : 2}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                  <XAxis dataKey="dayOfMonth" tick={{ fontSize: 10, fill: "#64748b" }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fontSize: 10, fill: "#64748b" }} axisLine={false} tickLine={false} width={30} />
                  <Tooltip
                    labelFormatter={(v) => `Dia ${v}`}
                    formatter={(value: any, name: any) => {
                      const labels: Record<string, string> = {
                        received: viewMode === "producao" ? "Leads Recebidos" : "Recebidos",
                        signed: "Assinados",
                        gained: "Ganhos",
                        receivedComp: viewMode === "producao" ? "Leads Recebidos (comparação)" : "Recebidos (comparação)",
                        signedComp: "Assinados (comparação)",
                      };
                      return [formatInt(Number(value)), labels[name] || name];
                    }}
                    contentStyle={{ fontSize: 12, borderRadius: 8 }}
                  />
                  <Legend
                    wrapperStyle={{ fontSize: 11 }}
                    formatter={(value) => {
                      const labels: Record<string, string> = {
                        received: viewMode === "producao" ? "Leads Recebidos" : "Recebidos",
                        signed: "Assinados",
                        gained: "Ganhos",
                        receivedComp: "Recebidos (comparação)",
                        signedComp: "Assinados (comparação)",
                      };
                      return labels[value] || value;
                    }}
                  />
                  {comparisonResult && (
                    <Bar dataKey="receivedComp" name="receivedComp" fill="#9bc1fb" fillOpacity={0.35} radius={[4, 4, 0, 0]} />
                  )}
                  {comparisonResult && (
                    <Bar dataKey="signedComp" name="signedComp" fill="#2866dd" fillOpacity={0.35} radius={[4, 4, 0, 0]} />
                  )}
                  <Bar dataKey="received" name="received" fill="#9bc1fb" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="signed" name="signed" fill="#2866dd" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        {/* 6) EVOLUÇÃO DIÁRIA (AreaChart) */}
        <div className="mb-6">
          <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
            <div><h2 className="text-lg font-bold text-[#0f172a]">Evolução Diária</h2></div>
          </div>
          <div className="card p-5">
            <div className="flex items-center justify-between flex-wrap gap-2 mb-4"></div>
            {dailySeriesError && (
              <div className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[11px] text-red-700">
                Não foi possível carregar a série diária: {dailySeriesError}
              </div>
            )}
            {dailyChartData.length === 0 ? (
              <div className="flex items-center justify-center h-[320px] text-[#94a3b8] text-sm">
                {loading ? (<><Loader2 className="w-4 h-4 animate-spin mr-2" />Aguardando período…</>) : "Nenhum dado diário disponível no período."}
              </div>
            ) : (
              <ResponsiveContainer width="100%" height={320}>
                <AreaChart data={dailyChartData}>
                  <defs>
                    <linearGradient id="colorLeadsInte" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#16A34A" stopOpacity={0.2} />
                      <stop offset="95%" stopColor="#16A34A" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="colorAssinadosInte" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#2F6FED" stopOpacity={0.2} />
                      <stop offset="95%" stopColor="#2F6FED" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="colorGanhosInte" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#EA8C1D" stopOpacity={0.2} />
                      <stop offset="95%" stopColor="#EA8C1D" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="colorProtocoladosInte" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#8B5CF6" stopOpacity={0.2} />
                      <stop offset="95%" stopColor="#8B5CF6" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="colorPerdidosInte" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#DC2626" stopOpacity={0.2} />
                      <stop offset="95%" stopColor="#DC2626" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                  <XAxis dataKey="date" tick={{ fontSize: 10, fill: "#64748b" }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fontSize: 10, fill: "#64748b" }} axisLine={false} tickLine={false} width={30} />
                  <Tooltip content={<EvolucaoTooltip />} />
                  <Legend iconType="circle" wrapperStyle={{ fontSize: 11 }} />
                  <Area type="monotone" dataKey="leads" stroke="#16A34A" strokeWidth={2} fill="url(#colorLeadsInte)" name="Leads" />
                  <Area type="monotone" dataKey="assinados" stroke="#2F6FED" strokeWidth={2} fill="url(#colorAssinadosInte)" name="Assinados" />
                  <Area
                    type="monotone"
                    dataKey="ganhos"
                    stroke="#EA8C1D"
                    strokeWidth={2}
                    fill="url(#colorGanhosInte)"
                    name={viewMode === "safra" ? "Ganhos (safra)" : "Ganhos (produção)"}
                  />
                  <Area
                    type="monotone"
                    dataKey="protocolados"
                    stroke="#8B5CF6"
                    strokeWidth={2}
                    fill="url(#colorProtocoladosInte)"
                    name={viewMode === "safra" ? "Protocolados (safra)" : "Protocolados (produção)"}
                  />
                  <Area type="monotone" dataKey="perdidos" stroke="#DC2626" strokeWidth={2} fill="url(#colorPerdidosInte)" name="Perdidos" />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        {(loading || modeChangeInProgress) && (
          <div
            className="absolute inset-0 z-30 flex items-start justify-center bg-white pt-4"
            role="status"
            aria-live="polite"
            aria-busy="true"
          >
            <div className="flex flex-col items-center gap-3 rounded-2xl border border-[#e2e8f0] bg-white px-8 py-6 shadow-2xl">
              <Loader2 className="h-10 w-10 animate-spin text-[#2F6FED]" />
              <p className="text-sm font-semibold text-[#0f172a]">
                Carregando modo {viewMode === "safra" ? "Safra" : "Produção"}...
              </p>
              <p className="text-center text-xs text-[#64748b]">
                Aguarde enquanto atualizamos os gráficos, tabela e indicadores.
              </p>
            </div>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}