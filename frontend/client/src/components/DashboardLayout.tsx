// src/components/DashboardLayout.tsx
import { useState, useEffect, useMemo, useRef, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import {
  LayoutDashboard,
  DollarSign,
  GitBranch,
  BarChart3,
  Trophy,
  Menu,
  X,
  ChevronRight,
  ChevronDown,
  Settings,
  LogOut,
  Calendar,
  Home,
  Eye,
  EyeOff,
  Bell,
  CircleHelp,
  Phone,
} from "lucide-react";
import { useAppStore } from "@/lib/dataStore";
import { logout } from "@/lib/auth";
import { cn } from "@/lib/utils";
import { API_BASE } from "@/lib/api";
import logoBranca from "./img/LogoBranca.png";
import {
  getUserPermissions,
  isAssessorRestrito,
  resolveAccessUser,
  getEffectiveAccessLevel,
  getFunctionalAccessLevel,
  LEVELS,
  RESTRICTED_ASSESSOR_ALLOWED_PATHS,
} from "@/lib/accessControl";

type NavChild = { path: string; label: string; icon: React.ComponentType<any> };
type NavItem =
  | { path: string; label: string; icon: React.ComponentType<any>; children?: undefined }
  | { label: string; icon: React.ComponentType<any>; children: NavChild[] };

const HIDE_PERIOD_FILTER_PATHS = ["/configuration", "/suporte"];

interface DashboardLayoutProps {
  children: React.ReactNode;
  title: string;
  subtitle?: string;
  showPeriodFilter?: boolean;
  headerActions?: ReactNode;
  allowCoordinatorValueToggleForOtherCollaborator?: boolean;
}

export default function DashboardLayout({
  children,
  title,
  subtitle,
  showPeriodFilter = true,
  headerActions,
  allowCoordinatorValueToggleForOtherCollaborator = false,
}: DashboardLayoutProps) {
  const [location] = useLocation();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  const [manualCloseChild, setManualCloseChild] = useState(false);
  const notificationAudioContextRef = useRef<AudioContext | null>(null);

  // Popout de notificações
  const [showNotifications, setShowNotifications] = useState(false);
  const notificationRef = useRef<HTMLDivElement>(null);

  // Obtém os estados da store
  const hideValues = useAppStore((state) => state.hideValues);
  const toggleHideValues = useAppStore((state) => state.toggleHideValues);
  const {
    period,
    customStartDate,
    customEndDate,
    setPeriod,
    setCustomDateRange,
    notifications,
    currentUser,
    setCurrentUser,
    loadCollaborators,
    collaborators,
  } = useAppStore();

  // ============================================================
  //  USUÁRIO DE ACESSO (enriquecido)
  // ============================================================
  const accessUser = useMemo(
    () => resolveAccessUser(currentUser, collaborators),
    [currentUser, collaborators],
  );

  const userLevel = useMemo(
    () => getEffectiveAccessLevel(accessUser),
    [accessUser],
  );
  const functionalLevel = useMemo(
    () => getFunctionalAccessLevel(accessUser),
    [accessUser],
  );

  const isSuperAdmin = userLevel === LEVELS.SUPER_ADMIN;
  const isJuridicoUser = userLevel === LEVELS.JURIDICO;
  const isAssessorPlusUser = userLevel === LEVELS.ASSESSOR_PLUS;

  const canSeeSuporte =
    userLevel >= LEVELS.SUPERVISAO || isJuridicoUser;

  const isAssessorRestritoUser = useMemo(
    () => isAssessorRestrito(accessUser),
    [accessUser],
  );

  const selectedCollaboratorEmail = useAppStore(
    (state) => (state as any).selectedCollaboratorEmail ?? null
  );

  const isViewingOtherCollaborator = !isSuperAdmin &&
    !!selectedCollaboratorEmail &&
    !!currentUser?.email &&
    selectedCollaboratorEmail !== currentUser.email;
  const canToggleValuesForOtherCollaborator =
    allowCoordinatorValueToggleForOtherCollaborator &&
    userLevel === LEVELS.COORDENADOR;
  const shouldForceHideValues =
    isViewingOtherCollaborator && !canToggleValuesForOtherCollaborator;

  useEffect(() => {
    if (shouldForceHideValues && !hideValues) {
      toggleHideValues();
    }
  }, [shouldForceHideValues, hideValues, toggleHideValues]);

  const markNotificationRead = useAppStore((state) => state.markNotificationRead);

  const permissions = useMemo(
    () => getUserPermissions(accessUser),
    [accessUser],
  );

  const unreadCount = useMemo(() => {
    if (!notifications) return 0;
    return notifications.filter((n: any) => {
      const isRead = n.read ?? n.isRead ?? false;
      return !isRead;
    }).length;
  }, [notifications]);

  useEffect(() => {
    const unlockNotificationAudio = () => {
      if (!notificationAudioContextRef.current) {
        notificationAudioContextRef.current = new AudioContext();
      }
      if (notificationAudioContextRef.current.state === "suspended") {
        void notificationAudioContextRef.current.resume();
      }
    };

    window.addEventListener("pointerdown", unlockNotificationAudio);
    window.addEventListener("keydown", unlockNotificationAudio);
    return () => {
      window.removeEventListener("pointerdown", unlockNotificationAudio);
      window.removeEventListener("keydown", unlockNotificationAudio);
    };
  }, []);

  const playNotificationTone = () => {
    const context = notificationAudioContextRef.current;
    if (!context || context.state !== "running") return;

    const now = context.currentTime;
    [880, 1108.73].forEach((frequency, index) => {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const start = now + index * 0.16;

      oscillator.type = "sine";
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.18, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.14);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(start);
      oscillator.stop(start + 0.15);
    });
  };

  // ================== SSE – NOTIFICAÇÕES EM TEMPO REAL ==================
  useEffect(() => {
    if (!currentUser) return;

    let eventSource: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;

    const connect = () => {
      if (stopped) return;

      eventSource = new EventSource(`${API_BASE}/notificacoes/stream`, {
        withCredentials: true,
      } as any);

      eventSource.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);

          if (data.destinatario && data.destinatario !== currentUser?.email) {
            return;
          }

          useAppStore.getState().addNotification({
            id: Date.now() + Math.floor(Math.random() * 1000),
            type: data.tipo || "info",
            title: data.titulo || "Notificação",
            message: data.mensagem || "",
            action: data.acao || "",
            time: data.data
              ? new Date(data.data).toLocaleString("pt-BR")
              : new Date().toLocaleString("pt-BR"),
            read: false,
          });

          const title = String(data.titulo || "").toLowerCase();
          const isSupportUpdate =
            title.includes("atualização da solicitação") ||
            title.includes("solicitação concluída") ||
            title.includes("chamado concluído");
          if (isSupportUpdate) {
            playNotificationTone();
          }
        } catch (err) {
          console.error("Erro ao processar notificação SSE:", err);
        }
      };

      eventSource.onerror = (err) => {
        console.error("Erro na conexão SSE:", err);
        eventSource?.close();
        eventSource = null;
        if (!stopped && !reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect();
          }, 5000);
        }
      };
    };

    connect();

    return () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (eventSource) eventSource.close();
    };
  }, [currentUser]);

  // ─────────────────────────────────────────────────────────────
  // Navegação lateral
  // ─────────────────────────────────────────────────────────────
  const navItems: NavItem[] = useMemo(() => {
    const items: NavItem[] = [];

    if (permissions.canAccessDashboard)
      items.push({ path: "/home", label: "Home", icon: Home });

    if (permissions.canAccessComissoes)
      items.push({ path: "/comissoes", label: "Comissões", icon: DollarSign });

    if (permissions.canAccessRanking)
      items.push({ path: "/ranking", label: "Ranking", icon: Trophy });

    const dashboardChildren: NavChild[] = [];
    if (functionalLevel >= LEVELS.COORDENADOR) {
      dashboardChildren.push({ path: "/inte_comerce", label: "Comercial", icon: BarChart3,});
    }
    if (permissions.canViewTeam && permissions.canAccessReports) {
      dashboardChildren.push({ path: "/funil", label: "Funil de Vendas", icon: GitBranch });
    }
    if (dashboardChildren.length > 0) {
      items.push({ label: "Dashboard", icon: LayoutDashboard, children: dashboardChildren });
    }

    if (permissions.canViewTeam && permissions.canAccessReports) {
      items.push({
        label: "Discadora",
        icon: Phone,
        children: [
          { path: "/Result_Discador", label: "Desempenho", icon: Phone },
          { path: "/tabulacoes", label: "Não Tabuladas", icon: Phone }
        ]
      });
    }

    if (canSeeSuporte) {
      items.push({ path: "/suporte", label: "Suporte", icon: CircleHelp });
    }

    if (permissions.canAccessConfiguration) {
      items.push({ path: "/configuration", label: "Configurações", icon: Settings });
    }

    if (isJuridicoUser || isAssessorPlusUser) {
      return items.filter(
        (item) => "path" in item && item.path === "/suporte"
      );
    }

    if (isAssessorRestritoUser) {
      return items.filter((item) => {
        if ("path" in item && item.path) {
          return RESTRICTED_ASSESSOR_ALLOWED_PATHS.includes(item.path);
        }
        return false;
      });
    }

    return items;
  }, [permissions, canSeeSuporte, isAssessorRestritoUser, isJuridicoUser, isAssessorPlusUser, functionalLevel]);

  const mobileNavItems = useMemo(() => {
    const flat: { path: string; label: string; icon: React.ComponentType<any> }[] = [];

    if (permissions.canAccessDashboard)
      flat.push({ path: "/home", label: "Home", icon: Home });

    if (permissions.canAccessComissoes)
      flat.push({ path: "/comissoes", label: "Comissões", icon: DollarSign });

    if (functionalLevel >= LEVELS.COORDENADOR) {
      flat.push({
        path: "/inte_comerce",
        label: "Inteligência Comercial",
        icon: BarChart3,
      });
    }

    if (permissions.canAccessReports) {
      flat.push({ path: "/funil", label: "Funil", icon: GitBranch });
      flat.push({ path: "/tabulacoes", label: "Não Tabuladas", icon: Phone });
      flat.push({ path: "/Result_Discador", label: "Discadora", icon: Phone });
    }

    if (permissions.canAccessRanking)
      flat.push({ path: "/ranking", label: "Ranking", icon: Trophy });

    if (canSeeSuporte)
      flat.push({ path: "/suporte", label: "Suporte", icon: CircleHelp });

    if (permissions.canAccessConfiguration)
      flat.push({ path: "/configuration", label: "Config.", icon: Settings });

    if (isJuridicoUser || isAssessorPlusUser) {
      return flat.filter((item) => item.path === "/suporte");
    }

    if (isAssessorRestritoUser) {
      return flat.filter((item) => RESTRICTED_ASSESSOR_ALLOWED_PATHS.includes(item.path));
    }

    return flat.slice(0, 5);
  }, [permissions, canSeeSuporte, isAssessorRestritoUser, isJuridicoUser, isAssessorPlusUser, functionalLevel]);

  // Efeitos
  useEffect(() => setManualCloseChild(false), [location]);

  useEffect(() => {
    const activeGroup = navItems.find(
      (item): item is Extract<NavItem, { children: NavChild[] }> =>
        item.children?.some((child) => child.path === location) ?? false
    );
    if (activeGroup && !manualCloseChild) {
      setExpandedGroup(activeGroup.label);
    } else if (!activeGroup) {
      setExpandedGroup(null);
    }
  }, [location, manualCloseChild, navItems]);

  useEffect(() => {
    if (currentUser && collaborators.length === 0) {
      loadCollaborators();
    }
  }, [currentUser, collaborators.length, loadCollaborators]);

  useEffect(() => setSidebarOpen(false), [location]);

  useEffect(() => {
    const handleResize = () => {
      if (window.innerWidth >= 1024) setSidebarOpen(false);
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (notificationRef.current && !notificationRef.current.contains(event.target as Node)) {
        setShowNotifications(false);
      }
    };
    if (showNotifications) {
      document.addEventListener("mousedown", handleClickOutside);
    } else {
      document.removeEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [showNotifications]);

  // Handlers
  const handleLogout = async () => {
    if (window.confirm("Tem certeza que deseja sair do sistema?")) {
      await logout();
      setCurrentUser(null);
      window.location.href = "/login";
    }
  };

  const handleMarkAsRead = (id: string | number) => {
    if (markNotificationRead) {
      markNotificationRead(id as number);
    } else {
      console.log(`[Notificação] Marcar como lida: ${id}`);
    }
  };

  const handleMarkAllAsRead = () => {
    if (notifications) {
      notifications.forEach((n: any) => {
        const isRead = n.read ?? n.isRead ?? false;
        if (!isRead) handleMarkAsRead(n.id);
      });
    }
  };

  const displayName = currentUser?.nome || "Carregando...";
  const displayRole = currentUser?.cargo || "Colaborador";
  const displayAvatar = currentUser?.avatar || displayName.charAt(0).toUpperCase();

  const shouldShowPeriodFilter = showPeriodFilter && !HIDE_PERIOD_FILTER_PATHS.includes(location);
  const isCustomPeriod = period === "Custom";

  return (
    <div className="min-h-screen bg-[#f8fafc] flex">
      {/* Sidebar */}
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-40 w-64 flex-col transition-transform duration-300",
          "lg:flex",
          "bg-white border-r border-[#e2e8f0]",
          sidebarOpen ? "translate-x-0" : "-translate-x-full lg:translate-x-0"
        )}
      >
        {/* Logo — oculto para perfis "suporte-only" (JURIDICO e ASSESSOR_PLUS). */}
        {!(isJuridicoUser || isAssessorPlusUser) ? (
          <div className="flex items-center gap-3 px-5 py-5 border-b border-[#e2e8f0]">
            <img src={logoBranca} alt="MADM Brasil" className="w-10 h-10 object-contain" />
            <div>
              <div className="text-[#0f172a] font-bold text-sm leading-tight">MADM Brasil</div>
              <div className="text-[#64748b] text-xs">Performance & Comissões</div>
            </div>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              className="lg:hidden text-[#64748b] hover:text-[#0f172a] ml-auto"
              aria-label="Fechar menu"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-end px-3 py-2 border-b border-[#e2e8f0] lg:hidden">
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              className="text-[#64748b] hover:text-[#0f172a]"
              aria-label="Fechar menu"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        )}

        {/* Perfil */}
        <div className="px-4 py-4 border-b border-[#e2e8f0]">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-full flex items-center justify-center text-xs font-bold flex-shrink-0 bg-[#2F6FED] text-white">
              {displayAvatar}
            </div>
            <div className="min-w-0">
              <div className="text-[#0f172a] text-sm font-semibold truncate">{displayName}</div>
              <div className="text-[#64748b] text-xs truncate">{displayRole}</div>
            </div>
          </div>
        </div>

        {/* Navegação */}
        <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
          {navItems.map((item) => {
            if (item.children) {
              const isActive = item.children.some((child) => location === child.path);
              const isExpanded = expandedGroup === item.label;

              return (
                <div key={item.label}>
                  <button
                    onClick={() => {
                      const currentExpanded = expandedGroup === item.label;
                      const childActive = item.children.some((c) => c.path === location);
                      if (currentExpanded && childActive) {
                        setManualCloseChild(true);
                      } else if (!currentExpanded && childActive) {
                        setManualCloseChild(false);
                      }
                      setExpandedGroup((prev) => (prev === item.label ? null : item.label));
                    }}
                    className={cn("sidebar-item w-full", isActive && "active")}
                  >
                    <item.icon className="w-4.5 h-4.5 flex-shrink-0" />
                    <span className="flex-1 text-left">{item.label}</span>
                    {isExpanded ? (
                      <ChevronDown className="w-3.5 h-3.5 opacity-60" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 opacity-60" />
                    )}
                  </button>
                  {isExpanded && (
                    <div className="ml-4 mt-1 space-y-1">
                      {item.children.map((child) => {
                        const Icon = child.icon;
                        const childActive = location === child.path;
                        return (
                          <Link
                            key={child.path}
                            href={child.path}
                            onClick={() => setSidebarOpen(false)}
                          >
                            <div className={cn("sidebar-item pl-9", childActive && "active")}>
                              <Icon className="w-4 h-4 flex-shrink-0" />
                              <span className="flex-1">{child.label}</span>
                              {childActive && (
                                <ChevronRight className="w-3.5 h-3.5 opacity-60" />
                              )}
                            </div>
                          </Link>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            }

            const Icon = item.icon;
            const isActive = location === item.path;
            return (
              <Link
                key={item.path}
                href={item.path}
                onClick={() => setSidebarOpen(false)}
              >
                <div className={cn("sidebar-item", isActive && "active")}>
                  <Icon className="w-4.5 h-4.5 flex-shrink-0" />
                  <span className="flex-1">{item.label}</span>
                  {isActive && <ChevronRight className="w-3.5 h-3.5 opacity-60" />}
                </div>
              </Link>
            );
          })}
        </nav>

        {/* Logout */}
        <div className="px-4 py-4 border-t border-[#e2e8f0]">
          <button
            onClick={handleLogout}
            className="sidebar-item w-full text-[#DC2626] hover:bg-red-50"
          >
            <LogOut className="w-4.5 h-4.5" />
            <span>Sair</span>
          </button>
          <div className="text-[#94a3b8] text-xs text-center mt-2">MADM Brasil v1.7</div>
        </div>
      </aside>

      {/* Overlay mobile */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/50 lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Conteúdo principal */}
      <div className="flex-1 flex flex-col lg:ml-64">
        {/* Topbar */}
        <header className="sticky top-0 z-20 bg-white border-b border-[#e2e8f0] px-4 lg:px-8 py-3 flex items-center gap-4">
          <button
            aria-label="Abrir menu"
            type="button"
            className="lg:hidden p-2 rounded-lg hover:bg-[#f1f5f9] transition-colors"
            onClick={() => setSidebarOpen(true)}
          >
            <Menu className="w-5 h-5 text-[#334155]" />
          </button>

          {/* Título + subtítulo */}
          <div className="flex-1 min-w-0">
            <h1 className="text-lg font-bold text-[#0f172a] leading-tight truncate">{title}</h1>
            {subtitle && <p className="text-sm text-[#64748b] truncate">{subtitle}</p>}
          </div>

          {/* headerActions — ao lado do título, antes do período/olho/notificações */}
          {headerActions && (
            <div className="flex items-center gap-2 shrink-0">
              {headerActions}
            </div>
          )}

          <div className="flex items-center gap-3">
            {shouldShowPeriodFilter && (
              <div className="hidden sm:flex items-center gap-2 bg-[#f1f5f9] rounded-lg p-1">
                {(["Hoje", "Semana", "Mês"] as const).map((p) => (
                  <button
                    key={p}
                    onClick={() => setPeriod(p)}
                    className={cn(
                      "px-3 py-1.5 rounded-md text-xs font-semibold transition-all",
                      period === p
                        ? "bg-white text-[#2F6FED] shadow-sm"
                        : "text-[#64748b] hover:text-[#0f172a]"
                    )}
                  >
                    {p}
                  </button>
                ))}
                <div className="w-px h-6 bg-[#cbd5e1] mx-1" />
                <div className="flex items-center gap-1">
                  <div className="relative">
                    <Calendar
                      className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-[#94a3b8]"
                      aria-hidden="true"
                    />
                    <input
                      type="date"
                      value={customStartDate}
                      onChange={(e) => setCustomDateRange(e.target.value, customEndDate)}
                      className="pl-7 pr-2 py-1.5 text-xs rounded-md border border-[#e2e8f0] bg-white focus:outline-none focus:ring-1 focus:ring-[#2F6FED]"
                      title="Data inicial"
                      aria-label="Data inicial"
                    />
                  </div>
                  <span className="text-[#94a3b8] text-xs" aria-hidden="true">—</span>
                  <div className="relative">
                    <Calendar
                      className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-[#94a3b8]"
                      aria-hidden="true"
                    />
                    <input
                      type="date"
                      value={customEndDate}
                      onChange={(e) => setCustomDateRange(customStartDate, e.target.value)}
                      className="pl-7 pr-2 py-1.5 text-xs rounded-md border border-[#e2e8f0] bg-white focus:outline-none focus:ring-1 focus:ring-[#2F6FED]"
                      title="Data final"
                      aria-label="Data final"
                    />
                  </div>
                </div>
                {isCustomPeriod && (
                  <span className="ml-1 text-[10px] font-medium text-[#2F6FED] bg-[#eff6ff] px-2 py-0.5 rounded-full">
                    Personalizado
                  </span>
                )}
              </div>
            )}

            <button
              onClick={toggleHideValues}
              disabled={shouldForceHideValues}
              className={cn(
                "hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#e2e8f0] bg-white text-[#475569] transition-colors",
                shouldForceHideValues
                  ? "opacity-50 cursor-not-allowed"
                  : "hover:bg-[#f1f5f9]",
              )}
              title={shouldForceHideValues
                ? "Você não pode alterar a visibilidade ao visualizar outro colaborador"
                : (hideValues ? "Mostrar valores" : "Ocultar valores")}
            >
              {hideValues ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>

            {/* NOTIFICAÇÕES */}
            <div className="relative" ref={notificationRef}>
              <button
                onClick={() => setShowNotifications((prev) => !prev)}
                className="relative p-2 rounded-lg hover:bg-[#f1f5f9] transition-colors"
                aria-label="Notificações"
              >
                <Bell className="w-5 h-5 text-[#334155]" />
                {unreadCount > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-[#DC2626] text-[10px] font-bold text-white">
                    {unreadCount > 9 ? "9+" : unreadCount}
                  </span>
                )}
              </button>

              {showNotifications && (
                <div className="absolute right-0 mt-2 w-80 sm:w-96 bg-white rounded-lg shadow-lg border border-[#e2e8f0] overflow-hidden z-50">
                  <div className="flex items-center justify-between px-4 py-3 border-b border-[#e2e8f0]">
                    <h3 className="text-sm font-semibold text-[#0f172a]">Notificações</h3>
                    {unreadCount > 0 && (
                      <button
                        onClick={handleMarkAllAsRead}
                        className="text-xs text-[#2F6FED] hover:underline"
                      >
                        Marcar todas como lidas
                      </button>
                    )}
                  </div>
                  <div className="max-h-72 overflow-y-auto divide-y divide-[#f1f5f9]">
                    {notifications && notifications.length > 0 ? (
                      notifications.map((notif: any) => {
                        const isRead = notif.read ?? notif.isRead ?? false;
                        const message = notif.message ?? notif.text ?? notif.content ?? "Notificação";
                        let dateLabel = "Data indisponível";
                        if (notif.createdAt) {
                          dateLabel = new Date(notif.createdAt).toLocaleDateString("pt-BR", {
                            day: "2-digit",
                            month: "short",
                            hour: "2-digit",
                            minute: "2-digit",
                          });
                        } else if (notif.date) {
                          dateLabel = new Date(notif.date).toLocaleDateString("pt-BR", {
                            day: "2-digit",
                            month: "short",
                            hour: "2-digit",
                            minute: "2-digit",
                          });
                        } else if (notif.time) {
                          dateLabel = notif.time;
                        }

                        return (
                          <div
                            key={notif.id}
                            className={cn(
                              "px-4 py-3 hover:bg-[#f8fafc] transition-colors cursor-default",
                              !isRead && "bg-[#eff6ff]"
                            )}
                            onClick={() => handleMarkAsRead(notif.id)}
                          >
                            <div className="flex items-start gap-2">
                              <div
                                className={cn(
                                  "w-2 h-2 mt-1.5 rounded-full flex-shrink-0",
                                  isRead ? "bg-[#cbd5e1]" : "bg-[#2F6FED]"
                                )}
                              />
                              <div className="flex-1 min-w-0">
                                <p className="text-sm text-[#0f172a] break-words">{message}</p>
                                <span className="text-xs text-[#94a3b8]">{dateLabel}</span>
                              </div>
                            </div>
                          </div>
                        );
                      })
                    ) : (
                      <div className="px-4 py-8 text-center text-sm text-[#94a3b8]">
                        Nenhuma notificação
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Avatar */}
            <div className="w-8 h-8 rounded-full bg-[#2F6FED] text-white flex items-center justify-center text-xs font-bold flex-shrink-0">
              {displayAvatar}
            </div>
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-8 pb-24 lg:pb-8">{children}</main>
      </div>

      {/* Navegação mobile inferior */}
      <nav className="mobile-nav lg:hidden">
        <div className="flex items-center justify-around px-2 py-2">
          {mobileNavItems.map((item) => {
            const Icon = item.icon;
            const isActive = location === item.path;
            return (
              <Link key={item.path} href={item.path}>
                <div className="flex flex-col items-center gap-0.5 px-3 py-1.5 cursor-pointer">
                  <Icon
                    className={cn(
                      "w-5 h-5 transition-colors",
                      isActive ? "text-[#2F6FED]" : "text-[#94a3b8]"
                    )}
                  />
                  <span
                    className={cn(
                      "text-[10px] font-medium transition-colors",
                      isActive ? "text-[#2F6FED]" : "text-[#94a3b8]"
                    )}
                  >
                    {item.label}
                  </span>
                  {isActive && <div className="w-1 h-1 rounded-full bg-[#2F6FED]" />}
                </div>
              </Link>
            );
          })}
        </div>
      </nav>
    </div>
  );
}