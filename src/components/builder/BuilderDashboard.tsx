"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { vcaasApi } from "@/lib/vcaas";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FigmaModal } from "@/components/workspace/FigmaModal";
import { GithubModal } from "@/components/workspace/GithubModal";
import { DashboardShell } from "@/components/dashboard/DashboardShell";
import { AnimatedPlaceholder } from "@/components/builder/AnimatedPlaceholder";
import {
  ANDROID_ANIMATED_PROMPTS,
  shouldAnimateAndroidPlaceholder,
  shouldAnimatePlaceholder,
  shouldSubmitPrompt,
} from "@/lib/animated-placeholder";
import { PROJECT_SLUG_MAX_LENGTH } from "@/lib/project-slug";
import { AttachmentPreviews } from "@/components/workspace/AttachmentPreview";
import { ATTACHMENT_ACCEPT, filesFromClipboard } from "@/lib/attachments";
import { splitBySize, MAX_UPLOAD_MB, TOO_LARGE_ADVICE } from "@/lib/upload";
import { t } from "@/i18n";
import { ThreeDModeButton } from "@/components/prompt/ThreeDModeButton";
import {
  Loader2,
  Send,
  Paperclip,
  ArrowRight,
  AlertCircle,
  Globe,
  Smartphone,
  LayoutGrid,
} from "lucide-react";
import { toast } from "sonner";
import { routeInitialMessage } from "@/lib/workspace/initial-route";
import { notifyDashboardRefresh } from "@/lib/dashboard/project-display";
import { DASHBOARD_STARTER_TEMPLATES } from "@/lib/dashboard/templates-data";
import type { ProjectType } from "@/lib/vcaas-types";
import type { ProfileSummary } from "@/lib/user-profile";

const PROJECT_TYPE_MODE_KEY = "mavly:dashboard-project-type";
const DRAFT_PROMPT_KEY = "vibebuild:draftPrompt";

export default function BuilderDashboard({ profile }: { profile: ProfileSummary }) {
  const router = useRouter();
  const headingName = profile.name?.replace(/[.,!?;:]+$/u, "").trim() || null;

  // First-prompt "Build" flow
  const [firstPrompt, setFirstPrompt] = useState("");
  const [promptMode, setPromptMode] = useState<ProjectType>("website");
  const [attachedFiles, setAttachedFiles] = useState<{ name: string; imageDescription: string; file: File }[]>([]);
  const [uploading] = useState(false);

  // Explicit 3D generation mode chip (websites only)
  const [threeDMode, setThreeDMode] = useState(false);
  const heroTextareaRef = useRef<HTMLTextAreaElement>(null);
  const [heroFocused, setHeroFocused] = useState(false);

  const draftRestored = useRef(false);
  const hadDraft = useRef(false);

  useEffect(() => {
    if (draftRestored.current) return;
    draftRestored.current = true;
    try {
      const draft = window.sessionStorage.getItem(DRAFT_PROMPT_KEY);
      if (draft) setFirstPrompt((current) => (current ? current : draft));
    } catch {
      /* private mode / blocked storage */
    }
  }, []);

  useEffect(() => {
    try {
      if (firstPrompt.trim()) {
        hadDraft.current = true;
        window.sessionStorage.setItem(DRAFT_PROMPT_KEY, firstPrompt);
      } else if (hadDraft.current) {
        hadDraft.current = false;
        window.sessionStorage.removeItem(DRAFT_PROMPT_KEY);
      }
    } catch {
      /* ignore */
    }
  }, [firstPrompt]);

  useEffect(() => {
    try {
      const stored = localStorage.getItem(PROJECT_TYPE_MODE_KEY);
      if (stored === "website") setPromptMode(stored);
    } catch {
      /* ignore */
    }
  }, []);

  const heroAnimated =
    promptMode === "website"
      ? shouldAnimatePlaceholder(firstPrompt, heroFocused)
      : shouldAnimateAndroidPlaceholder(firstPrompt);

  // Pending Figma/GitHub flows retained intact for future entry points
  const [, setFigmaToken] = useState<string | null>(null);
  const [figmaModalOpen, setFigmaModalOpen] = useState(false);

  const [githubProjectId, setGithubProjectId] = useState<string | null>(null);
  const [githubModalOpen, setGithubModalOpen] = useState(false);
  const [githubNameModalOpen, setGithubNameModalOpen] = useState(false);
  const [githubName, setGithubName] = useState("github-import");
  const [githubNameError, setGithubNameError] = useState<string | null>(null);
  const [githubNameCreating, setGithubNameCreating] = useState(false);
  const githubCreateRequestRef = useRef<{ fingerprint: string; requestId: string } | null>(null);

  const [buildError, setBuildError] = useState<string | null>(null);
  const [buildCreating, setBuildCreating] = useState(false);
  const buildCreatingRef = useRef(false);

  const chooseProjectType = (projectType: ProjectType) => {
    if (projectType === promptMode) return;
    setPromptMode(projectType);
    if (projectType === "android") setThreeDMode(false);
    try {
      localStorage.setItem(PROJECT_TYPE_MODE_KEY, projectType);
    } catch {
      /* ignore */
    }
  };

  const normalizeId = (raw: string) =>
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "")
      .replace(/^[^a-z]/, "a")
      .slice(0, PROJECT_SLUG_MAX_LENGTH);

  const confirmGithubProject = async () => {
    const id = normalizeId(githubName);
    if (id.length < 3) {
      setGithubNameError("Project name must be at least 3 characters (lowercase, hyphens allowed).");
      return;
    }
    setGithubNameCreating(true);
    setGithubNameError(null);

    const fingerprint = `${id}\n${promptMode}`;
    const requestId =
      githubCreateRequestRef.current?.fingerprint === fingerprint
        ? githubCreateRequestRef.current.requestId
        : crypto.randomUUID();
    githubCreateRequestRef.current = { fingerprint, requestId };

    let created: Awaited<ReturnType<typeof vcaasApi.projects.create>>;
    try {
      created = await vcaasApi.projects.create({
        projectId: id,
        description: "Imported from GitHub",
        projectType: promptMode,
        ...(promptMode === "android" ? { clientRequestId: requestId } : {}),
        engineVersion: "v2",
      });
    } catch (error) {
      setGithubNameError(error instanceof Error ? error.message : `Could not create "${id}".`);
      setGithubNameCreating(false);
      return;
    }
    if (!created.ok || !created.data) {
      setGithubNameError(created.error || `Could not create "${id}".`);
      setGithubNameCreating(false);
      return;
    }

    const actualId = created.data.projectId;
    if (actualId !== id) {
      toast.info(`"${id}" was taken — your project is "${actualId}".`);
    }
    setGithubProjectId(actualId);
    githubCreateRequestRef.current = null;
    setGithubNameModalOpen(false);
    setGithubNameCreating(false);
    setGithubModalOpen(true);
    notifyDashboardRefresh();
  };

  const clearDraftPrompt = useCallback(() => {
    try {
      window.sessionStorage.removeItem(DRAFT_PROMPT_KEY);
    } catch {
      /* ignore */
    }
  }, []);

  const submitBuild = async () => {
    if (buildCreatingRef.current) return;
    const prompt = firstPrompt.trim();
    if (!prompt) {
      setBuildError("Describe what you want to build before submitting.");
      return;
    }

    /**
     * All prompts create a durable conversation first and hand off inside the
     * dashboard conversation workspace, where server-side intent routing decides
     * whether to reply conversationally or launch a project build.
     */
    const initialRoute = routeInitialMessage(
      prompt,
      typeof navigator !== "undefined" ? navigator.language : "en",
    );
    let navigating = false;
    buildCreatingRef.current = true;
    setBuildCreating(true);
    setBuildError(null);
    const clientRequestId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

    try {
      const created = await fetch("/api/conversations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({
          title: prompt.replace(/\s+/gu, " ").trim().slice(0, 80),
          message: prompt,
          preferredLanguage: initialRoute.language,
          clientRequestId,
          preferredProjectType: promptMode,
        }),
      });
      const body = await created.json().catch(() => ({}));
      if (
        !created.ok ||
        body?.ok !== true ||
        !body?.data?.conversation?.id ||
        !body?.data?.message?.id
      ) {
        setBuildError(body?.error || "Could not save the conversation. Please try again.");
        return;
      }
      const conversationId = body.data.conversation.id as string;
      clearDraftPrompt();
      notifyDashboardRefresh();
      router.push(
        `/dashboard/conversation/${conversationId}${promptMode === "android" ? "?mode=android" : ""}`,
      );
      navigating = true;
      return;
    } catch {
      setBuildError("Mavly could not reach the server. Your message is still here; please retry.");
      return;
    } finally {
      if (!navigating) {
        buildCreatingRef.current = false;
        setBuildCreating(false);
      }
    }
  };

  const attachLocalFiles = useCallback((files: File[]) => {
    if (files.length === 0) return;
    const { allowed, tooLarge } = splitBySize(files);
    if (tooLarge.length === 1) {
      toast.error(
        t("prompt.attachments.tooLarge", { name: tooLarge[0].name, size: MAX_UPLOAD_MB }),
        { description: TOO_LARGE_ADVICE },
      );
    } else if (tooLarge.length > 1) {
      toast.error(
        t("prompt.attachments.tooLargeMany", { count: tooLarge.length, size: MAX_UPLOAD_MB }),
        { description: TOO_LARGE_ADVICE },
      );
    }
    if (allowed.length === 0) return;
    setAttachedFiles((prev) => [
      ...prev,
      ...allowed.map((file) => ({ name: file.name, imageDescription: file.name, file })),
    ]);
  }, []);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    attachLocalFiles(files);
    e.target.value = "";
  };

  const handleHeroPaste = useCallback(
    (event: React.ClipboardEvent) => {
      const pasted = filesFromClipboard(event.clipboardData);
      if (!pasted.length) return;
      event.preventDefault();
      attachLocalFiles(pasted);
    },
    [attachLocalFiles],
  );

  return (
    <DashboardShell profile={profile}>
      {/* Scenic Landscape Hero + Centered AI Prompt Composer */}
      <section className="relative w-full overflow-hidden border-b border-[var(--clay-line)]">
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0">
          <img
            src="/homebanner.avif"
            alt=""
            className="h-full w-full object-cover object-center"
          />
          {/* Light 20% wash preserves vivid sky and meadow while lifting foreground contrast */}
          <div className="absolute inset-0 bg-white/20" />
          <div className="absolute inset-x-0 bottom-0 h-20 bg-gradient-to-b from-transparent to-[#fffcfb]/90" />
        </div>

        <div className="relative z-10 mx-auto flex min-h-[calc(100dvh-11rem)] w-full max-w-3xl flex-col justify-center px-4 py-14 sm:px-6 sm:py-20">
          <div className="mb-6 text-center">
            <h1 className="break-words text-center text-[2rem] font-bold leading-[1.12] tracking-tight text-[#000812] [text-shadow:0_2px_18px_rgba(255,255,255,0.75)] sm:text-[2.6rem] lg:text-[3.25rem]">
              What do you want to build{headingName ? `, ${headingName}` : ""}?
            </h1>
            <p className="mx-auto mt-3 max-w-md text-sm font-medium text-[#0f172a]/85 [text-shadow:0_1px_10px_rgba(255,255,255,0.75)] sm:text-[15px]">
              Describe your app and AI will build it in minutes.
            </p>
          </div>

          {/* Intentionally hidden Websites / Android switcher preserved for parity */}
          <div hidden className="mb-3 px-4 sm:px-5">
            <div
              role="group"
              aria-label="Project type"
              className="inline-flex max-w-full gap-1 rounded-xl border border-[var(--clay-line)] bg-[var(--clay-sunken)] p-1 shadow-[var(--clay-well-2)]"
            >
              <button
                type="button"
                aria-pressed={promptMode === "website"}
                onClick={() => chooseProjectType("website")}
                disabled={buildCreating}
                className="inline-flex h-10 min-w-[100px] items-center justify-center gap-1.5 rounded-lg border px-3 text-sm font-medium"
              >
                <Globe className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="truncate">Websites</span>
              </button>
              <button
                type="button"
                aria-pressed={promptMode === "android"}
                onClick={() => chooseProjectType("android")}
                disabled={buildCreating}
                className="inline-flex h-10 min-w-[100px] items-center justify-center gap-1.5 rounded-lg border px-3 text-sm font-medium"
              >
                <Smartphone className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="truncate">Android Apps</span>
              </button>
            </div>
          </div>

          <div className="relative mx-auto w-full overflow-hidden rounded-2xl border border-white/80 bg-white/95 shadow-[0_24px_60px_-14px_rgba(0,8,18,0.22),0_4px_16px_-4px_rgba(0,8,18,0.08)] backdrop-blur-xl transition-[box-shadow,border-color] duration-200 focus-within:border-[#3385F9]/45 focus-within:shadow-[0_28px_72px_-14px_rgba(0,8,18,0.26),0_0_0_3px_rgba(51,133,249,0.14)] sm:rounded-3xl">
            <div className="relative">
              <textarea
                ref={heroTextareaRef}
                value={firstPrompt}
                onChange={(e) => {
                  setFirstPrompt(e.target.value);
                  if (buildError) setBuildError(null);
                }}
                disabled={buildCreating}
                onFocus={() => setHeroFocused(true)}
                onBlur={() => setHeroFocused(false)}
                style={heroAnimated ? { caretColor: "transparent" } : undefined}
                placeholder={
                  promptMode === "website"
                    ? "Describe what you want to build..."
                    : "Describe the Android app you want to build..."
                }
                className="block min-h-[140px] w-full resize-none bg-transparent p-5 pb-3 text-[15px] leading-relaxed text-[#000812] outline-none placeholder:text-slate-400 sm:min-h-[168px]"
                onKeyDown={(e) => {
                  if (shouldSubmitPrompt(e.key, e.shiftKey)) {
                    e.preventDefault();
                    void submitBuild();
                  }
                }}
                onPaste={handleHeroPaste}
              />
              <AnimatedPlaceholder
                key={promptMode}
                active={heroAnimated}
                prompts={promptMode === "android" ? ANDROID_ANIMATED_PROMPTS : undefined}
                respectReducedMotion={promptMode === "android"}
              />
            </div>

            <AttachmentPreviews
              className="px-5 pb-2"
              items={attachedFiles.map((f) => ({
                name: f.name,
                file: f.file,
                type: f.file.type,
                size: f.file.size,
              }))}
              onRemove={(index) =>
                setAttachedFiles((prev) => prev.filter((_, j) => j !== index))
              }
            />

            <div className="flex items-center justify-between border-t border-slate-200/80 bg-white/75 px-4 py-2.5">
              <div className="flex items-center gap-1">
                <label className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 clay-press">
                  <input
                    type="file"
                    multiple
                    className="hidden"
                    onChange={handleFileSelect}
                    accept={ATTACHMENT_ACCEPT}
                  />
                  {uploading ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Paperclip className="h-4 w-4" />
                  )}
                  <span className="hidden sm:inline">Attach</span>
                </label>
                {promptMode === "website" && (
                  <ThreeDModeButton
                    selected={threeDMode}
                    onToggle={() => setThreeDMode((current) => !current)}
                    disabled={buildCreating}
                  />
                )}
              </div>

              <button
                onClick={() => void submitBuild()}
                disabled={!firstPrompt.trim() || buildCreating}
                className="mavly-btn-primary h-8.5 px-4 text-xs font-semibold disabled:pointer-events-none disabled:opacity-40"
              >
                {buildCreating ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
                <span>{buildCreating ? "Creating..." : "Build"}</span>
              </button>
            </div>
          </div>

          {buildError && (
            <div
              role="alert"
              className="mt-3 flex items-start gap-2 rounded-xl border border-destructive/25 bg-destructive-subtle/95 p-3 text-sm text-destructive-subtle-foreground backdrop-blur-md"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{buildError} Your prompt is still here; you can correct it and retry.</span>
            </div>
          )}
        </div>
      </section>

      {/* Template Discovery Section below the Hero */}
      <section aria-labelledby="dashboard-templates-heading" className="mx-auto max-w-6xl px-4 py-10 sm:px-6 sm:py-12">
        <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#2563eb]">
              <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Templates</span>
            </div>
            <h2
              id="dashboard-templates-heading"
              className="mt-1 text-xl font-bold tracking-tight text-foreground sm:text-2xl"
            >
              Pick a template to start from
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Clean starting architectures tailored for products, portfolios, and storefronts.
            </p>
          </div>
          <Link
            href="/dashboard/templates"
            className="inline-flex items-center gap-1.5 self-start text-sm font-semibold text-[#2563eb] transition-colors hover:text-[#1d4ed8] sm:self-auto"
          >
            <span>Explore all templates</span>
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </div>

        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {DASHBOARD_STARTER_TEMPLATES.map((item) => (
            <Link
              key={item.id}
              href="/dashboard/templates"
              className="group overflow-hidden rounded-2xl border border-[var(--clay-line)] bg-card shadow-[var(--clay-elev-1)] transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5 hover:border-[var(--clay-line-strong)] hover:shadow-[var(--clay-elev-2)]"
            >
              <div className={`relative aspect-[16/10] w-full overflow-hidden p-4 ${item.tint}`}>
                <div className="flex h-full flex-col rounded-xl border border-black/[0.06] bg-white p-3.5 shadow-xs transition-transform duration-300 group-hover:scale-[1.015]">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-black/15" />
                      <span className="h-1.5 w-1.5 rounded-full bg-black/15" />
                      <span className="h-1.5 w-1.5 rounded-full bg-black/15" />
                    </div>
                    <span className={`h-2 w-8 rounded-full ${item.accent}`} />
                  </div>
                  <div className="mt-4 space-y-1.5">
                    <div className="h-2.5 w-2/3 rounded-full bg-black/80" />
                    <div className="h-1.5 w-1/2 rounded-full bg-black/15" />
                  </div>
                  <div className="mt-auto grid grid-cols-3 gap-2">
                    <div className="h-8 rounded-lg bg-[#F3F4F6]" />
                    <div className="h-8 rounded-lg bg-[#F3F4F6]" />
                    <div className="h-8 rounded-lg bg-[#F3F4F6]" />
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between border-t border-[var(--clay-line)] px-4 py-3.5">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-foreground">{item.title}</p>
                  <p className="truncate text-xs text-muted-foreground">{item.category}</p>
                </div>
                <ArrowRight
                  className="h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-[#2563eb]"
                  aria-hidden="true"
                />
              </div>
            </Link>
          ))}
        </div>
      </section>

      {/* Pending GitHub / Figma support modals preserved cleanly */}
      <Dialog
        open={githubNameModalOpen}
        onOpenChange={(open) => {
          setGithubNameModalOpen(open);
          if (!open) setGithubNameError(null);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-base">Import from GitHub</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 pt-1">
            <div className="space-y-1.5">
              <Label htmlFor="github-project-name" className="text-xs text-muted-foreground">
                Project name
              </Label>
              <Input
                id="github-project-name"
                value={githubName}
                onChange={(e) => {
                  setGithubName(e.target.value);
                  setGithubNameError(null);
                }}
                placeholder="my-app"
                onKeyDown={(e) => {
                  if (e.key === "Enter") void confirmGithubProject();
                }}
              />
              {githubNameError && (
                <p className="text-xs text-destructive">{githubNameError}</p>
              )}
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setGithubNameModalOpen(false)}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={confirmGithubProject}
                disabled={githubNameCreating}
              >
                {githubNameCreating && (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                )}
                Continue
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <FigmaModal
        open={figmaModalOpen}
        onOpenChange={setFigmaModalOpen}
        onStatusChange={() => {}}
        onPendingToken={(token) => setFigmaToken(token)}
      />

      {githubProjectId ? (
        <GithubModal
          open={githubModalOpen}
          onOpenChange={setGithubModalOpen}
          projectId={githubProjectId}
          onStatusChange={() => {}}
          onProjectChanged={() => {
            setGithubModalOpen(false);
            router.push(`/project/${githubProjectId}`);
          }}
        />
      ) : null}
    </DashboardShell>
  );
}
