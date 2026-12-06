"use client";

import * as React from "react";
import {
  ChartColumn,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  CreditCard,
  Database,
  Eye,
  Figma,
  FolderOpen,
  Github,
  Globe,
  Plus,
  RefreshCw,
  Server,
  Settings,
  Sparkles,
} from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import type { DashboardSectionId } from "./WorkspaceDashboard";

export interface MobileWorkspaceMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectName: string;
  workspaceMode: "preview" | "dashboard";
  dashboardSection: DashboardSectionId;
  onSelectPreview: () => void;
  onSelectDashboardSection: (section: DashboardSectionId) => void;
  onOpenVersions: () => void;
  onDuplicate: () => void;
  onRestartServer: () => void;
  onRefreshPreview: () => void;
  onOpenGithub: () => void;
  onOpenFigma: () => void;
  onNavigate: (href: string) => void;
  githubConnected: boolean;
  figmaConnected: boolean;
}

type RowProps = {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  detail?: string;
  active?: boolean;
  onClick: () => void;
  connected?: boolean;
};

function MenuRow({ icon: Icon, label, detail, active, onClick, connected }: RowProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors duration-150 ${
        active
          ? "bg-muted font-semibold text-[var(--ink)]"
          : "text-[var(--ink)] hover:bg-black/[0.04]"
      }`}
    >
      <span className="relative flex shrink-0 items-center">
        <Icon className={`h-[17px] w-[17px] ${active ? "text-[var(--ink)]" : "text-black/50"}`} />
        {connected && (
          <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-success ring-2 ring-white" />
        )}
      </span>
      <span className="min-w-0 flex-1 truncate text-sm">{label}</span>
      {detail && <span className="shrink-0 text-[11px] text-black/45">{detail}</span>}
      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-black/35" />
    </button>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="px-2">
      <p className="px-3 pt-3 pb-1.5 text-[10px] font-semibold tracking-widest text-black/40 uppercase">
        {title}
      </p>
      <div className="space-y-0.5">{children}</div>
    </div>
  );
}

const MOBILE_DASHBOARD_ROWS: {
  id: DashboardSectionId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { id: "analytics", label: "Analytics", icon: ChartColumn },
  { id: "database", label: "Database", icon: Database },
  { id: "domains", label: "Domains", icon: Globe },
  { id: "payments", label: "Payments", icon: CreditCard },
  { id: "settings", label: "Site Settings", icon: Settings },
  { id: "code", label: "Code", icon: Code2 },
  { id: "github", label: "GitHub", icon: Github },
];

export function MobileWorkspaceMenu({
  open,
  onOpenChange,
  projectName,
  workspaceMode,
  dashboardSection,
  onSelectPreview,
  onSelectDashboardSection,
  onOpenVersions,
  onDuplicate,
  onRestartServer,
  onRefreshPreview,
  onOpenGithub,
  onOpenFigma,
  onNavigate,
  githubConnected,
  figmaConnected,
}: MobileWorkspaceMenuProps) {
  const run = (action: () => void) => () => {
    onOpenChange(false);
    action();
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        className="flex max-h-[84dvh] flex-col gap-0 rounded-t-3xl border-t border-black/[0.08] bg-white p-0"
      >
        <SheetHeader className="shrink-0 border-b border-black/[0.06] px-5 pt-3 pr-12 pb-3">
          <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-black/15" />
          <SheetTitle className="text-left text-base font-semibold tracking-tight text-[var(--ink)]">
            Workspace
          </SheetTitle>
          <SheetDescription className="truncate text-left text-xs text-black/55">
            {projectName}
          </SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
          <Group title="Mode">
            <MenuRow
              icon={Eye}
              label="Preview"
              active={workspaceMode === "preview"}
              onClick={run(onSelectPreview)}
            />
          </Group>

          <Group title="Dashboard">
            {MOBILE_DASHBOARD_ROWS.map((row) => (
              <MenuRow
                key={row.id}
                icon={row.icon}
                label={row.label}
                detail={row.id === "github" && githubConnected ? "Connected" : undefined}
                connected={row.id === "github" ? githubConnected : undefined}
                active={workspaceMode === "dashboard" && dashboardSection === row.id}
                onClick={run(() => onSelectSectionOrGithub(row.id))}
              />
            ))}
          </Group>

          <div className="mx-5 my-2 border-t border-black/[0.06]" />

          <Group title="Preview">
            <MenuRow
              icon={RefreshCw}
              label="Refresh preview"
              onClick={run(onRefreshPreview)}
            />
          </Group>

          <div className="mx-5 my-2 border-t border-black/[0.06]" />

          <Group title="Project">
            <MenuRow icon={Clock} label="Build history" onClick={run(onOpenVersions)} />
            <MenuRow icon={Copy} label="Duplicate project" onClick={run(onDuplicate)} />
            <MenuRow
              icon={Github}
              label="GitHub Sync Dialog"
              detail={githubConnected ? "Connected" : undefined}
              connected={githubConnected}
              onClick={run(onOpenGithub)}
            />
            <MenuRow
              icon={Figma}
              label="Figma"
              detail={figmaConnected ? "Connected" : undefined}
              connected={figmaConnected}
              onClick={run(onOpenFigma)}
            />
          </Group>

          <div className="mx-5 my-2 border-t border-black/[0.06]" />

          <Group title="Account">
            <MenuRow
              icon={FolderOpen}
              label="All Websites"
              onClick={run(() => onNavigate("/dashboard/projects"))}
            />
            <MenuRow
              icon={Plus}
              label="New website"
              onClick={run(() => onNavigate("/dashboard"))}
            />
            <MenuRow
              icon={Sparkles}
              label="Upgrade plan"
              onClick={run(() => onNavigate("/upgrade"))}
            />
            <MenuRow
              icon={Sparkles}
              label="Top up credits"
              onClick={run(() => onNavigate("/credit-topup"))}
            />
          </Group>

          <div className="mx-5 my-2 border-t border-black/[0.06]" />

          <Group title="Server">
            <MenuRow
              icon={Server}
              label="Restart agent server"
              onClick={run(onRestartServer)}
            />
          </Group>
        </div>

        <div
          aria-hidden
          className="shrink-0"
          style={{ height: "env(safe-area-inset-bottom)" }}
        />
      </SheetContent>
    </Sheet>
  );

  function onSelectSectionOrGithub(id: DashboardSectionId) {
    onSelectDashboardSection(id);
  }
}
