"use client";

import * as React from "react";
import {
  ChartColumnIcon,
  Code2Icon,
  CreditCardIcon,
  DatabaseIcon,
  ExternalLinkIcon,
  GithubIcon,
  GlobeIcon,
  LayoutGridIcon,
  SettingsIcon,
} from "lucide-react";
import { CopyButton, EmptyState, InlineModals, Modal, StatusPill } from "@/components/primitives";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { getPublishedHost, isV2Project } from "@/lib/project-status";
import type { DeploymentStatus, VcaasProject } from "@/lib/vcaas-types";
import type { ServerWake } from "./use-server-wake";
import { CodePanel } from "./CodePanel";
import { GithubModal } from "./GithubModal";
import { SecretsModal } from "./SecretsModal";
import { SqlDatabasePanel } from "./database-v2/SqlDatabasePanel";
import { BackendCenter } from "./v2/BackendCenter";
import { PaymentsModal } from "./v2/PaymentsModal";
import { ProjectActivityModal } from "./v2/ProjectActivityModal";
import { ProjectDomainPanel } from "./v2/ProjectDomainPanel";
import { ProjectMemoryPanel } from "./v2/ProjectMemoryPanel";
import { ProjectPaymentsIntegration } from "./v2/ProjectPaymentsIntegration";
import { ProjectWorkflowPanel } from "./v2/ProjectWorkflowPanel";
import { SiteAnalyticsModal } from "./v2/SiteAnalyticsModal";
import { UsageLimitsModal } from "./v2/UsageLimitsModal";
import { V2ProjectSettings } from "./v2/V2ProjectSettings";
import { Card, Segmented } from "./v2/page-bits";

export type DashboardSectionId =
  | "analytics"
  | "database"
  | "domains"
  | "payments"
  | "settings"
  | "code"
  | "github";

export const DASHBOARD_SECTIONS: readonly {
  id: DashboardSectionId;
  label: string;
  icon: typeof ChartColumnIcon;
}[] = [
  { id: "analytics", label: "Analytics", icon: ChartColumnIcon },
  { id: "database", label: "Database", icon: DatabaseIcon },
  { id: "domains", label: "Domains", icon: GlobeIcon },
  { id: "payments", label: "Payments", icon: CreditCardIcon },
  { id: "settings", label: "Site Settings", icon: SettingsIcon },
  { id: "code", label: "Code", icon: Code2Icon },
  { id: "github", label: "GitHub", icon: GithubIcon },
] as const;

const noop = () => {};

type AnalyticsTab = "runs" | "traffic";
type DatabaseTab = "providers" | "explorer";
type PaymentsTab = "razorpay" | "stripe";
type SettingsGroup = "general" | "secrets" | "usage" | "memory" | "workflow";

export interface WorkspaceDashboardProps {
  project: VcaasProject;
  deploymentStatus: DeploymentStatus | null;
  section: DashboardSectionId;
  onSelectSection: (section: DashboardSectionId) => void;
  onProjectChanged: () => void;
  sourceRevision: number;
  darkMode: boolean;
  onAskAiEdit: (path: string) => void;
  wake: ServerWake;
  githubConnected: boolean;
  onGithubStatusChange: (connected: boolean) => void;
  onGithubProjectChanged: () => void;
  completionSoundsEnabled: boolean;
  completionSoundError: string | null;
  onEnableCompletionSounds: () => void | Promise<void>;
  onDisableCompletionSounds: () => void;
}

export function WorkspaceDashboard({
  project,
  deploymentStatus,
  section,
  onSelectSection,
  onProjectChanged,
  sourceRevision,
  darkMode,
  onAskAiEdit,
  wake,
  githubConnected,
  onGithubStatusChange,
  onGithubProjectChanged,
  completionSoundsEnabled,
  completionSoundError,
  onEnableCompletionSounds,
  onDisableCompletionSounds,
}: WorkspaceDashboardProps) {
  const t = useT();
  const projectId = project.projectId;
  const v2 = isV2Project(project);
  const isPublished =
    deploymentStatus?.status === "success" ||
    (deploymentStatus === null && project.deployment?.status === "success");
  const liveHost = getPublishedHost(project, projectId);

  const [analyticsTab, setAnalyticsTab] = React.useState<AnalyticsTab>("runs");
  const [databaseTab, setDatabaseTab] = React.useState<DatabaseTab>("providers");
  const [paymentsTab, setPaymentsTab] = React.useState<PaymentsTab>("razorpay");
  const [settingsGroup, setSettingsGroup] = React.useState<SettingsGroup>("general");

  const navRef = React.useRef<HTMLElement>(null);
  React.useEffect(() => {
    navRef.current
      ?.querySelector("[aria-current=page]")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [section]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-white md:flex-row">
      {/* Vertical Project Navigation (Desktop) + Horizontal Strip (Mobile) */}
      <nav
        ref={navRef}
        aria-label="Project dashboard sections"
        className="flex shrink-0 gap-1 overflow-x-auto border-b border-black/[0.06] bg-white px-3 py-2 md:w-56 md:flex-col md:overflow-x-visible md:overflow-y-auto md:border-r md:border-b-0 md:px-3 md:py-4 lg:w-60"
      >
        <p className="hidden px-2.5 pb-1.5 text-[11px] font-medium tracking-wide text-black/40 uppercase md:block">
          Project
        </p>
        {DASHBOARD_SECTIONS.map((item) => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => onSelectSection(item.id)}
              className={cn(
                "flex shrink-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13.5px] whitespace-nowrap transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-black/15",
                active
                  ? "bg-muted font-semibold text-[var(--ink)]"
                  : "font-medium text-black/60 hover:bg-black/[0.03] hover:text-[var(--ink)]",
              )}
            >
              <Icon
                className={cn(
                  "h-4 w-4 shrink-0 transition-colors",
                  active ? "text-[var(--ink)]" : "text-black/45",
                )}
                aria-hidden="true"
              />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Main Content Area */}
      {section === "code" ? (
        <div className="min-h-0 min-w-0 flex-1 overflow-hidden bg-white">
          <CodePanel
            key={`${projectId}:${sourceRevision}`}
            projectId={projectId}
            sourceRevision={sourceRevision}
            darkMode={darkMode}
            onAskAiEdit={onAskAiEdit}
            wake={wake}
          />
        </div>
      ) : (
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-white">
          <div className="relative min-h-full w-full">
            {/*
              ⭐ THE DASHBOARD BACKDROP REUSES HOME'S HERO BANNER EXACTLY — the same
              `/homebanner.avif` asset and the same treatment (white diffusion +
              `backdrop-blur-[2px]` + the dark `var(--ink)` gradient from HeroSection).
              The layer is sized to the VIEWPORT (h-dvh), not the scroll height, so it
              moves 1:1 with the scrolling content instead of stretching or staying
              fixed. No `background-attachment: fixed`, no separate scroll container.
            */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 z-0 h-dvh overflow-hidden"
            >
              <img
                src="/homebanner.avif"
                alt=""
                className="h-full w-full object-cover object-center"
              />
              <div className="absolute inset-0 bg-white/20 backdrop-blur-[2px]" />
              <div className="absolute inset-0 bg-gradient-to-b from-[var(--ink)]/35 via-[var(--ink)]/15 to-[var(--ink)]/42" />
              {/* Soft fade so the banner ends naturally instead of a hard cut. */}
              <div className="absolute inset-x-0 bottom-0 h-24 bg-gradient-to-b from-transparent to-white" />
            </div>

            <div className="relative z-10 mx-auto w-full max-w-4xl px-4 py-6 sm:px-8 sm:py-8">
              {/* A. Analytics */}
              {section === "analytics" && (
                !v2 ? (
                  <EmptyState
                    variant="panel"
                    icon={<LayoutGridIcon />}
                    title={t("more.legacyTitle")}
                    description={t("more.legacyBody")}
                  />
                ) : (
                  <div className="space-y-6">
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-black/[0.07] bg-white/95 px-5 py-4 shadow-[0_2px_10px_-4px_rgba(0,8,18,0.05)] backdrop-blur-sm">
                      <div>
                        <h1 className="text-lg font-semibold tracking-tight text-[var(--ink)]">
                          Analytics
                        </h1>
                        <p className="text-xs text-black/55">
                          Generation run history and published site metrics from Mavly telemetry.
                        </p>
                      </div>
                      <Segmented<AnalyticsTab>
                        label="Analytics source"
                        value={analyticsTab}
                        onChange={setAnalyticsTab}
                        options={[
                          { value: "runs", label: "Generation activity" },
                          { value: "traffic", label: "Site traffic" },
                        ]}
                      />
                    </div>

                    <InlineModals>
                      {analyticsTab === "runs" ? (
                        <ProjectActivityModal open onOpenChange={noop} projectId={projectId} />
                      ) : (
                        <SiteAnalyticsModal
                          open
                          onOpenChange={noop}
                          projectId={projectId}
                          published={isPublished}
                        />
                      )}
                    </InlineModals>
                  </div>
                )
              )}

              {/* B. Database */}
              {section === "database" && (
                !v2 ? (
                  <EmptyState
                    variant="panel"
                    icon={<LayoutGridIcon />}
                    title={t("more.legacyTitle")}
                    description={t("more.legacyBody")}
                  />
                ) : (
                  <div className="space-y-6">
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-black/[0.07] bg-white/95 px-5 py-4 shadow-[0_2px_10px_-4px_rgba(0,8,18,0.05)] backdrop-blur-sm">
                      <div>
                        <h1 className="text-lg font-semibold tracking-tight text-[var(--ink)]">
                          Database
                        </h1>
                        <p className="text-xs text-black/55">
                          Connected database providers, live tables, schemas, and query tools.
                        </p>
                      </div>
                      <Segmented<DatabaseTab>
                        label="Database view"
                        value={databaseTab}
                        onChange={setDatabaseTab}
                        options={[
                          { value: "providers", label: "Connections" },
                          { value: "explorer", label: "Tables & SQL" },
                        ]}
                      />
                    </div>

                    {databaseTab === "providers" ? (
                      <BackendCenter
                        project={project}
                        onOpenGithub={() => onSelectSection("github")}
                        githubConnected={githubConnected}
                      />
                    ) : (
                      <div className="min-h-[540px] overflow-hidden rounded-2xl border border-black/[0.07] bg-white/95 shadow-[0_2px_10px_-4px_rgba(0,8,18,0.05)] backdrop-blur-sm">
                        <SqlDatabasePanel project={project} />
                      </div>
                    )}
                  </div>
                )
              )}

              {/* C. Domains */}
              {section === "domains" && (
                <div className="space-y-6">
                  <Card
                    title="Live Mavly address"
                    description="Every project gets a managed Mavly subdomain upon publishing."
                    aside={
                      <StatusPill tone={isPublished ? "success" : "neutral"} size="sm" dot>
                        {isPublished ? "Live" : "Not published"}
                      </StatusPill>
                    }
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-black/[0.06] bg-[#FAFAFB] px-3.5 py-2.5">
                      <code className="min-w-0 flex-1 truncate font-mono text-xs text-[var(--ink)]">
                        https://{liveHost}
                      </code>
                      <div className="flex items-center gap-1.5">
                        <CopyButton value={`https://${liveHost}`} size="sm" />
                        {isPublished && (
                          <a
                            href={`https://${liveHost}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex h-7 items-center gap-1 rounded-lg border border-black/[0.08] bg-white px-2.5 text-xs font-medium text-[var(--ink)] hover:bg-black/[0.03]"
                          >
                            <span>Visit</span>
                            <ExternalLinkIcon className="h-3 w-3" aria-hidden="true" />
                          </a>
                        )}
                      </div>
                    </div>
                  </Card>

                  <InlineModals>
                    <ProjectDomainPanel
                      open
                      onOpenChange={noop}
                      project={project}
                      onChanged={onProjectChanged}
                    />
                  </InlineModals>
                </div>
              )}

              {/* D. Payments */}
              {section === "payments" && (
                !v2 ? (
                  <EmptyState
                    variant="panel"
                    icon={<LayoutGridIcon />}
                    title={t("more.legacyTitle")}
                    description={t("more.legacyBody")}
                  />
                ) : (
                  <div className="space-y-6">
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-black/[0.07] bg-white/95 px-5 py-4 shadow-[0_2px_10px_-4px_rgba(0,8,18,0.05)] backdrop-blur-sm">
                      <div>
                        <h1 className="text-lg font-semibold tracking-tight text-[var(--ink)]">
                          Payments
                        </h1>
                        <p className="text-xs text-black/55">
                          Configure customer payment gateways, webhook events, and transaction logs.
                        </p>
                      </div>
                      <Segmented<PaymentsTab>
                        label="Payment provider"
                        value={paymentsTab}
                        onChange={setPaymentsTab}
                        options={[
                          { value: "razorpay", label: "Razorpay" },
                          { value: "stripe", label: "Stripe Connect" },
                        ]}
                      />
                    </div>

                    <InlineModals>
                      {paymentsTab === "razorpay" ? (
                        <ProjectPaymentsIntegration
                          open
                          onOpenChange={noop}
                          projectId={projectId}
                        />
                      ) : (
                        <PaymentsModal open onOpenChange={noop} projectId={projectId} />
                      )}
                    </InlineModals>
                  </div>
                )
              )}

              {/* E. Site Settings */}
              {section === "settings" && (
                !v2 ? (
                  <EmptyState
                    variant="panel"
                    icon={<LayoutGridIcon />}
                    title={t("more.legacyTitle")}
                    description={t("more.legacyBody")}
                  />
                ) : (
                  <div className="space-y-6">
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-black/[0.07] bg-white/95 px-5 py-4 shadow-[0_2px_10px_-4px_rgba(0,8,18,0.05)] backdrop-blur-sm">
                      <div>
                        <h1 className="text-lg font-semibold tracking-tight text-[var(--ink)]">
                          Site Settings
                        </h1>
                        <p className="text-xs text-black/55">
                          Metadata, environment secrets, usage caps, agent memory, and approvals.
                        </p>
                      </div>
                      <div
                        role="group"
                        aria-label="Site settings categories"
                        className="flex flex-wrap gap-1 rounded-xl border border-black/[0.06] bg-muted p-0.5"
                      >
                        {(
                          [
                            { id: "general", label: "General" },
                            { id: "secrets", label: "Secrets" },
                            { id: "usage", label: "Usage & Limits" },
                            { id: "memory", label: "Memory" },
                            { id: "workflow", label: "Approvals" },
                          ] as const
                        ).map((tab) => (
                          <button
                            key={tab.id}
                            type="button"
                            aria-pressed={settingsGroup === tab.id}
                            onClick={() => setSettingsGroup(tab.id)}
                            className={cn(
                              "rounded-lg px-2.5 py-1 text-xs font-medium transition-all duration-150",
                              settingsGroup === tab.id
                                ? "bg-white font-semibold text-[var(--ink)] shadow-xs"
                                : "text-black/55 hover:text-[var(--ink)]",
                            )}
                          >
                            {tab.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <InlineModals>
                      {settingsGroup === "general" ? (
                        <Modal
                          open
                          onOpenChange={noop}
                          size="lg"
                          title={t("workspace.projectSettings.title")}
                          description={t("more.settingsDescription")}
                        >
                          <div className="rounded-2xl border border-black/[0.07] bg-white/95 p-5 shadow-[0_2px_10px_-4px_rgba(0,8,18,0.05)] sm:p-6">
                            <V2ProjectSettings project={project} onChanged={onProjectChanged} />
                          </div>
                        </Modal>
                      ) : settingsGroup === "secrets" ? (
                        <SecretsModal
                          open
                          onOpenChange={noop}
                          projectId={projectId}
                          secrets={project.secrets ?? []}
                          onChanged={onProjectChanged}
                        />
                      ) : settingsGroup === "usage" ? (
                        <UsageLimitsModal open onOpenChange={noop} projectId={projectId} />
                      ) : settingsGroup === "memory" ? (
                        <ProjectMemoryPanel open onOpenChange={noop} projectId={projectId} />
                      ) : (
                        <ProjectWorkflowPanel
                          open
                          onOpenChange={noop}
                          projectId={projectId}
                          completionSoundsEnabled={completionSoundsEnabled}
                          completionSoundError={completionSoundError}
                          onEnableCompletionSounds={onEnableCompletionSounds}
                          onDisableCompletionSounds={onDisableCompletionSounds}
                        />
                      )}
                    </InlineModals>
                  </div>
                )
              )}

              {/* G. GitHub */}
              {section === "github" && (
                <InlineModals>
                  <GithubModal
                    open
                    onOpenChange={noop}
                    projectId={projectId}
                    onStatusChange={onGithubStatusChange}
                    onProjectChanged={onGithubProjectChanged}
                  />
                </InlineModals>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
