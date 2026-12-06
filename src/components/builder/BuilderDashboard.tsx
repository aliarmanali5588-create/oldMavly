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
import { TemplateStarterCard } from "@/components/dashboard/TemplateStarterCard";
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
     * All prompts create a durable conversation first and open inside the
     * dashboard conversation workspace, where server-side intent routing
     * chooses conversational chat vs project generation.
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
      {/* Home workspace container: no overflow-hidden so full-viewport sticky backdrop spans seamlessly */}
      <div className="relative min-h-full w-full">
        {/*
          Full-viewport landscape backdrop covering the entire main workspace starting
          immediately beneath the fixed top header, independent of hero section height.
        */}
        <div
          aria-hidden="true"
          className="pointer-events-none sticky top-0 z-0 -mb-[calc(100dvh-3.5rem)] h-[calc(100dvh-3.5rem)] w-full"
        >
          <img
            src="/homebanner.avif"
            alt=""
            className="h-full w-full object-cover object-[center_45%] sm:object-center"
          />
          {/* Subtle ~20% white wash keeps sky, clouds, hills & meadow vivid and recognizable */}
          <div className="absolute inset-0 bg-white/20" />
        </div>

        {/* Full-screen centered Hero & Floating AI Composer */}
        <section className="relative z-10 mx-auto flex min-h-[calc(100dvh-3.5rem)] w-full max-w-3xl flex-col justify-center px-4 py-12 sm:px-6 sm:py-16">
          <div className="mb-7 text-center">
            <h1 className="break-words text-center text-[2.1rem] font-semibold leading-[1.1] tracking-[-0.035em] text-[var(--ink)] [text-shadow:0_2px_26px_rgba(255,255,255,0.92),0_1px_8px_rgba(255,255,255,0.75)] sm:text-[2.75rem] lg:text-[3.35rem]">
              What do you want to build{headingName ? `, ${headingName}` : ""}?
            </h1>
            <p className="mx-auto mt-3.5 max-w-md text-[15px] font-medium text-[var(--ink)]/80 [text-shadow:0_1px_16px_rgba(255,255,255,0.9)] sm:text-base">
              Describe your app and AI will design, build, and launch it in minutes.
            </p>
          </div>

          {/* Intentionally hidden Websites / Android switcher preserved for future entry */}
          <div hidden className="mb-3 px-4 sm:px-5">
            <div
              role="group"
              aria-label="Project type"
              className="inline-flex max-w-full gap-1 rounded-xl border border-black/[0.08] bg-white/80 p-1"
            >
              <button
                type="button"
                aria-pressed={promptMode === "website"}
                onClick={() => chooseProjectType("website")}
                disabled={buildCreating}
                className="inline-flex h-10 min-w-[100px] items-center justify-center gap-1.5 rounded-lg px-3 text-sm font-medium"
              >
                <Globe className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="truncate">Websites</span>
              </button>
              <button
                type="button"
                aria-pressed={promptMode === "android"}
                onClick={() => chooseProjectType("android")}
                disabled={buildCreating}
                className="inline-flex h-10 min-w-[100px] items-center justify-center gap-1.5 rounded-lg px-3 text-sm font-medium"
              >
                <Smartphone className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="truncate">Android Apps</span>
              </button>
            </div>
          </div>

          {/* Layered floating AI composer surface */}
          <div className="group/composer relative mx-auto w-full rounded-[28px] bg-white/50 p-1.5 shadow-[0_28px_72px_-16px_rgba(0,8,18,0.22),0_4px_20px_-6px_rgba(0,8,18,0.08)] ring-1 ring-white/85 backdrop-blur-md transition-all duration-200 focus-within:bg-white/65 focus-within:ring-[var(--accent-ring)] focus-within:shadow-[0_32px_80px_-14px_rgba(0,8,18,0.26),0_0_0_4px_rgba(0,0,0,0.08)]">
            <div className="overflow-hidden rounded-[22px] border border-black/[0.06] bg-white">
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
                  className="block min-h-[144px] w-full resize-none bg-transparent px-5 pt-5 pb-3 text-[15.5px] leading-relaxed text-[var(--ink)] outline-none placeholder:text-black/35 sm:min-h-[168px]"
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
                className="px-5 pb-2.5"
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

              <div className="flex items-center justify-between border-t border-black/[0.05] bg-[#FAFAFB]/90 px-4 py-3">
                <div className="flex items-center gap-1.5">
                  <label className="flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium text-black/60 transition-colors hover:bg-black/[0.05] hover:text-[var(--ink)] active:scale-[0.98]">
                    <input
                      type="file"
                      multiple
                      className="hidden"
                      onChange={handleFileSelect}
                      accept={ATTACHMENT_ACCEPT}
                    />
                    {uploading ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Paperclip className="h-3.5 w-3.5" />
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
                  className="inline-flex h-9 items-center justify-center gap-1.5 rounded-full bg-[var(--ink)] px-4.5 text-xs font-semibold text-white shadow-sm transition-all duration-150 hover:bg-[var(--primary-mid)] active:scale-[0.98] disabled:pointer-events-none disabled:opacity-35"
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
          </div>

          {buildError && (
            <div
              role="alert"
              className="mt-3 flex items-start gap-2 rounded-2xl border border-destructive/25 bg-white/95 p-3.5 text-sm text-destructive-subtle-foreground shadow-sm backdrop-blur-md"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{buildError} Your prompt is still here; you can correct it and retry.</span>
            </div>
          )}
        </section>

        {/* Template Discovery Band resting over the continuous Home backdrop */}
        <section
          aria-labelledby="dashboard-templates-heading"
          className="relative z-10 border-t border-white/60 bg-white/86 backdrop-blur-2xl"
        >
          <div className="mx-auto max-w-6xl px-4 py-12 sm:px-6 sm:py-14">
            <div className="mb-7 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wider text-[var(--ink)] uppercase">
                  <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Templates</span>
                </div>
                <h2
                  id="dashboard-templates-heading"
                  className="mt-1.5 text-2xl font-semibold tracking-[-0.025em] text-[var(--ink)]"
                >
                  Pick a template to start from
                </h2>
                <p className="mt-1 text-sm text-black/55">
                  Refined visual architectures tailored for SaaS products, studios, and storefronts.
                </p>
              </div>
              <Link
                href="/dashboard/templates"
                className="inline-flex items-center gap-1.5 self-start text-sm font-semibold text-[var(--ink)] transition-colors hover:text-[var(--ink)] sm:self-auto"
              >
                <span>Explore all templates</span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            </div>

            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
              {DASHBOARD_STARTER_TEMPLATES.map((item) => (
                <TemplateStarterCard key={item.id} item={item} />
              ))}
            </div>
          </div>
        </section>
      </div>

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
