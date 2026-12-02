"use client";

/**
 * ═══ CONVERSATION-ONLY WORKSPACE SESSION ════════════════════════════════════
 *
 * This is NOT a second chat product. It is the same Builder Workspace shell —
 * ChatPanel on the left, a right panel on the right — with a conversation-only
 * presentation state. There is no project, no generation job, no credit
 * reservation and no GenerationCanvas. The right panel shows the isolated
 * ConversationAmbient instead.
 *
 * The conversation APIs are the existing ones from the intelligence layer;
 * their messages route is explicitly non-generating.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  ArrowLeft, Eye, MessageSquare, PanelRightClose, PanelLeftClose, Code2,
  Clock, Monitor, Smartphone, RefreshCw, ExternalLink, Rocket, MoreVertical,
} from "lucide-react";
import Image from "next/image";
import { ChatPanel } from "@/components/workspace/ChatPanel";
import { ConversationAmbient } from "@/components/conversations/ConversationAmbient";
import type { AgentInputFile } from "@/lib/vcaas-types";
import type { ConversationMessage } from "@/lib/vcaas-types";
import { workspacePresentation } from "@/lib/workspace/presentation";
import { suggestProjectSlug } from "@/lib/project-slug";
import type { AgentActivity } from "@/lib/workspace/activity";
import { ConversationActivity } from "@/components/conversations/ConversationActivity";
import { ChatThinking, type ChatLifecycleState } from "@/components/conversations/ChatThinking";

interface ConversationRow {
  id: string;
  title: string;
  preferredLanguage: string | null;
  projectId?: string | null;
}

interface ConversationMessageRow {
  id: string;
  author: "user" | "agent";
  message: string;
  messageType: "regular" | "clarify" | "error";
  detectedLanguage: string | null;
  action: string | null;
  createdAt: string;
  clientMessageId?: string | null;
}

async function api<T>(url: string, init?: RequestInit): Promise<{ ok: boolean; data: T | null; error?: string }> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    cache: "no-store",
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok && body.ok === true, data: body.data ?? null, error: body.error };
}

function toWorkspaceMessage(row: ConversationMessageRow): ConversationMessage {
  return {
    id: row.id,
    author: row.author,
    message: row.message,
    messageType: row.messageType === "clarify" ? "regular" : row.messageType,
    createdAt: row.createdAt,
    clientMessageId: row.clientMessageId ?? undefined,
  } as ConversationMessage;
}

const toolbarButtonClass = "h-7 w-7 grid place-items-center rounded-lg border border-[var(--clay-line)] bg-card text-muted-foreground shadow-[var(--clay-elev-1)] hover:text-foreground active:shadow-[var(--clay-well-1)] disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--clay-line)]";

export default function ConversationWorkspacePage() {
  const params = useParams();
  const router = useRouter();
  const conversationId = params.conversationId as string;
  const [conversation, setConversation] = useState<ConversationRow | null>(null);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attachedFiles, setAttachedFiles] = useState<AgentInputFile[]>([]);
  const [mobileTab, setMobileTab] = useState<"chat" | "panel">("chat");
  const preferredProjectTypeRef = useRef<"website" | "android">(
    typeof window !== "undefined" && new URLSearchParams(window.location.search).get("mode") === "android"
      ? "android"
      : "website",
  );
  const [projectId, setProjectId] = useState<string | null>(null);
  const [activity, setActivity] = useState<AgentActivity | null>(null);
  const [expanded, setExpanded] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  /**
   * Ephemeral, local-only turn state. The database remains the source of truth
   * for persisted messages; these fields only describe work still in flight.
   * A pending user message is keyed by its clientMessageId so reconciliation
   * replaces that exact bubble instead of appending a duplicate.
   */
  const [pendingUser, setPendingUser] = useState<{
    clientMessageId: string;
    message: string;
    state: ChatLifecycleState;
    error: string | null;
  } | null>(null);
  const [turnState, setTurnState] = useState<ChatLifecycleState | null>(null);
  const [streamText, setStreamText] = useState("");
  const loadGenerationRef = useRef(0);
  const resultLanguageRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    const generation = ++loadGenerationRef.current;
    const result = await api<{
      conversation: ConversationRow;
      messages: ConversationMessageRow[];
    }>(`/api/conversations/${conversationId}`);
    // A superseded fetch must never overwrite newer local optimistic state.
    if (generation !== loadGenerationRef.current) return;
    if (!result.ok || !result.data) {
      setError(result.error ?? "Could not load this conversation.");
      return;
    }
    setConversation(result.data.conversation);
    setMessages(result.data.messages.map(toWorkspaceMessage));
    if (result.data.conversation.projectId) setProjectId(result.data.conversation.projectId);
  }, [conversationId]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * Promote a conversation to a real project using the EXISTING launch endpoint.
   * The conversation id is the idempotency key: a retry cannot create a second
   * project or charge a second run. No generation code is duplicated here.
   */
  const promoteToProject = useCallback(async (
    text: string,
    clientMessageId: string,
    target: "website" | "android",
  ): Promise<{ ok: true; projectId: string } | { ok: false; error: string }> => {
    const requested = suggestProjectSlug(text, "mavly-app");
    const res = await fetch("/api/vcaas/projects/launch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({
        projectId: requested,
        prompt: text,
        description: text.slice(0, 200),
        label: requested,
        projectType: target,
        clientRequestId: clientMessageId,
        engineVersion: "v2",
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body?.ok !== true || !body?.data?.projectId) {
      return { ok: false, error: body?.error ?? "Could not start the build. Please try again." };
    }
    try {
      await fetch(`/api/conversations/${conversationId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ projectId: body.data.projectId }),
      });
    } catch { /* association is best-effort; the project itself is durable */ }
    return { ok: true, projectId: body.data.projectId as string };
  }, [conversationId]);

  const send = useCallback(async (explicitText?: string, explicitClientMessageId?: string) => {
    const text = (explicitText ?? prompt).trim();
    if (!text || sending) return;
    const clientMessageId = explicitClientMessageId ?? (typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
    setSending(true);
    setError(null);
    // The user bubble is inserted BEFORE any network work. It stays visible
    // through persistence, intent, model response and assistant persistence.
    setPendingUser({ clientMessageId, message: text, state: "queued", error: null });
    setTurnState("queued");
    setStreamText("");
    setActivity({ stage: "UNDERSTANDING_REQUEST", language: conversation?.preferredLanguage });
    setPrompt("");
    setAttachedFiles([]);
    try {
      setPendingUser((current) => current ? { ...current, state: "persisting_user_message" } : current);
      setTurnState("persisting_user_message");
      const result = await api<{
        message?: ConversationMessageRow;
        action?: string | null;
        language?: { detectedCode?: string; conversationCode?: string } | null;
        generationRequired?: boolean;
        /** The intent model could not be reached; the reply is a fallback, not a decision. */
        modelUnavailable?: boolean;
        activity?: AgentActivity | null;
      }>(
        `/api/conversations/${conversationId}/messages`,
        { method: "POST", body: JSON.stringify({ message: text, clientMessageId, preferredProjectType: preferredProjectTypeRef.current }) },
      );
      if (!result.ok || !result.data) {
        // Keep the bubble visible and mark it unsaved; the same id retries safely.
        setPendingUser((current) => current ? { ...current, state: "failed", error: result.error ?? "Could not send the message." } : current);
        setTurnState("failed");
        setError(result.error ?? "Could not send the message.");
        setActivity({ stage: "FAILED", language: conversation?.preferredLanguage });
        return;
      }
      if (result.data.generationRequired) {
        setPendingUser((current) => current ? { ...current, state: "resolving_intent" } : current);
        setTurnState("resolving_intent");
        setActivity(result.data.activity ?? { stage: "DEFINING_SCOPE", language: result.data.language?.conversationCode });
        const launched = await promoteToProject(text, clientMessageId, preferredProjectTypeRef.current);
        if (!("projectId" in launched)) {
          setPendingUser((current) => current ? { ...current, state: "failed", error: launched.error ?? "Could not start the build." } : current);
          setTurnState("failed");
          setError(launched.error || "Could not start the build. Your message is still here.");
          setActivity({ stage: "RECOVERY_REQUIRED", language: result.data.language?.conversationCode });
          return;
        }
        // A real project now exists: hand off to the existing project workspace,
        // which owns the live run progress, preview and full toolbar.
        router.push(`/project/${encodeURIComponent(launched.projectId)}`);
        return;
      }
      // The single model call has completed; the reply is now durable. There is
      // no browser token stream in this route, so we never fake one: the real
      // reply is revealed only after the server confirms the saved row.
      /**
       * ═══ AN OUTAGE MUST NOT READ AS A DECISION ═════════════════════════════
       *
       * The server answers conversationally when the intent model is unreachable,
       * because refusing to build is safer than guessing. But a friendly reply
       * with no mention of the outage is indistinguishable from Mavly choosing
       * not to build, so the user retypes the same prompt and gets the same
       * reply. This says what happened and what to do about it.
       */
      if (result.data.modelUnavailable) {
        setError(
          "Mavly could not reach its model just now, so this reply is a fallback and nothing was built. Retry in a moment.",
        );
      }
      setTurnState("persisting_assistant_message");
      resultLanguageRef.current = result.data.language?.conversationCode ?? null;
      setStreamText(result.data.message?.message ?? "");
      setPendingUser((current) => current ? { ...current, state: "completed" } : current);
      setActivity(result.data.activity ?? { stage: "COMPLETED", language: result.data.language?.conversationCode });
      await load();
      setTurnState("completed");
    } finally {
      setSending(false);
      window.setTimeout(() => {
        setTurnState(null);
        setStreamText("");
        setPendingUser((current) => current?.state === "completed" ? null : current);
        setActivity(null);
      }, 900);
    }
  }, [load, prompt, sending, conversationId, conversation?.preferredLanguage, promoteToProject, router]);

  /**
   * The first message is durable before navigation. The workspace resumes it
   * through the SAME messages route using its stable client id, so intent and
   * reply are produced once. No browser storage is authoritative here.
   */
  const resumedFirstMessage = useRef(false);
  useEffect(() => {
    if (!conversation || sending || resumedFirstMessage.current) return;
    resumedFirstMessage.current = true;
    const first = messages[0] as (ConversationMessage & { clientMessageId?: string | null }) | undefined;
    if (!first || first.author !== "user") return;
    const id = first.clientMessageId;
    if (!id || messages.length > 1) return;
    void send(first.message, id);
  }, [conversation, messages, send, sending]);

  /**
   * Render canonical messages plus the in-flight user turn. Reconciliation is
   * by clientMessageId: once the canonical row arrives, the local bubble is
   * dropped instead of producing a duplicate.
   */
  type RenderedMessage = ConversationMessage & { clientMessageId?: string | null };
  const renderedMessages: RenderedMessage[] = (() => {
    const canonical = (messages as RenderedMessage[]).filter((message) =>
      !pendingUser || message.clientMessageId !== pendingUser.clientMessageId,
    );
    if (!pendingUser) return canonical;
    const optimistic = {
      id: `pending-${pendingUser.clientMessageId}`,
      author: "user" as const,
      message: pendingUser.message,
      messageType: "regular" as const,
      createdAt: new Date().toISOString(),
      clientMessageId: pendingUser.clientMessageId,
    } as RenderedMessage;
    return [...canonical, optimistic];
  })();

  const retry = useCallback(() => {
    if (!pendingUser || sending) return;
    void send(pendingUser.message, pendingUser.clientMessageId);
  }, [pendingUser, sending, send]);

  const state = workspacePresentation({
    projectId: null,
    isBuilding: false,
    isInitialBuild: false,
    hasPreview: false,
    hasError: Boolean(error),
    isAnalyzing: Boolean(activity),
  });

  const chatPanel = (
    <ChatPanel
      messages={renderedMessages}
      isBuilding={false}
      prompt={prompt}
      setPrompt={setPrompt}
      onSend={() => void send()}
      onRetryPrompt={(text) => { void send(text); }}
      onStop={() => {}}
      sending={sending}
      activitySlot={turnState ? (
        <div className="space-y-2">
          <ChatThinking
            state={turnState}
            language={conversation?.preferredLanguage ?? resultLanguageRef.current}
            text={streamText}
          />
          {pendingUser?.state === "failed" && (
            <button
              type="button"
              onClick={retry}
              className="rounded-lg border border-[var(--clay-line)] bg-[var(--clay-sunken)] px-3 py-1.5 text-xs font-medium text-foreground hover:bg-card"
            >
              Retry sending
            </button>
          )}
        </div>
      ) : null}
      projectId={conversationId}
      attachedFiles={attachedFiles}
      setAttachedFiles={setAttachedFiles}
      v2
    />
  );

  return (
    <div className="h-[100dvh] flex flex-col overflow-hidden bg-[var(--clay-base)] text-foreground">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--clay-line)] bg-card px-3">
        <Link href="/dashboard" aria-label={"Back to dashboard"} className="rounded-lg p-1 hover:bg-[var(--clay-sunken)]">
          <ArrowLeft className="size-4" />
        </Link>
        <Image src="/applogo/applogo.png" alt="Mavly" width={20} height={20} className="size-5 rounded object-contain" priority referrerPolicy="no-referrer" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{conversation?.title ?? "New conversation"}</span>
        <span className="hidden text-xs text-muted-foreground lg:inline">{projectId ? `Project ${projectId}` : "Conversation"}</span>
        {/* The full workspace toolbar stays visible; project-only controls are disabled with a reason. */}
        <div className="hidden items-center gap-1.5 lg:flex">
          <button disabled title="History opens for a project" aria-label="History" className={toolbarButtonClass}><Clock className="size-3.5" /></button>
          <button disabled title="Code opens for a project" aria-label="Code" className={toolbarButtonClass}><Code2 className="size-3.5" /></button>
          <button disabled title="More opens for a project" aria-label="More" className={toolbarButtonClass}><MoreVertical className="size-3.5" /></button>
          <button disabled title="Publish requires a project" aria-label="Publish" className={toolbarButtonClass}><Rocket className="size-3.5" /></button>
          <span className="mx-1 h-5 w-px bg-[var(--clay-line)]" />
          <button disabled title="Preview requires a project" aria-label="Preview" className={toolbarButtonClass}><Eye className="size-3.5" /></button>
          <button disabled title="Device selection requires a project" aria-label="Device selection" className={toolbarButtonClass}><Monitor className="size-3.5" /></button>
          <button disabled title="Preview path requires a project" aria-label="Preview path" className={toolbarButtonClass}><Smartphone className="size-3.5" /></button>
          <button disabled title="Refresh requires a preview" aria-label="Refresh preview" className={toolbarButtonClass}><RefreshCw className="size-3.5" /></button>
          <button disabled title="Open preview requires a project" aria-label="Open preview" className={toolbarButtonClass}><ExternalLink className="size-3.5" /></button>
          <button disabled title="Collapse chat requires a project" aria-label="Collapse chat" className={toolbarButtonClass}><PanelLeftClose className="size-3.5" /></button>
        </div>
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          aria-label={expanded ? "Restore split workspace layout" : "Expand chat workspace"}
          aria-pressed={expanded}
          title={expanded ? "Restore split layout" : "Expand chat workspace"}
          className={toolbarButtonClass}
        >
          <PanelRightClose className="size-3.5" />
        </button>
      </header>

      {error && (
        <div ref={scrollRef} role="alert" className="shrink-0 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {/* Desktop: ChatPanel left, ambient right. Same workspace proportions. */}
      <div className="hidden min-h-0 flex-1 sm:flex">
        <div className={`flex flex-col border-r border-[var(--clay-line)] transition-[width] duration-200 ${expanded ? "w-full" : "w-[min(42vw,520px)] min-w-[280px] shrink-0"}`}>
          {chatPanel}
        </div>
        <div
          className={`preview-slide-panel relative min-w-0 ${expanded ? "hidden" : "flex-1"}`}
          data-workspace-state={state}
        >
          <ConversationAmbient />
          {activity && <ConversationActivity stage={activity.stage} language={activity.language} />}
        </div>
      </div>

      {/* Mobile: one panel at a time, same switch as the project workspace. */}
      <div className="flex min-h-0 flex-1 flex-col sm:hidden">
        <div className="min-h-0 flex-1">
          {mobileTab === "chat" ? chatPanel : (
            <div className="relative h-full" data-workspace-state={state}>
              <ConversationAmbient />
              {activity && <ConversationActivity stage={activity.stage} language={activity.language} />}
            </div>
          )}
        </div>
        <div className="shrink-0 px-4 pt-2" style={{ paddingBottom: "calc(0.5rem + env(safe-area-inset-bottom))" }}>
          <div className="mx-auto flex w-full max-w-xs rounded-full border border-[var(--clay-line)] bg-[var(--clay-sunken)] p-1">
            <button type="button" onClick={() => setMobileTab("panel")} aria-pressed={mobileTab === "panel"} className={`flex flex-1 items-center justify-center gap-1.5 rounded-full py-2 text-sm font-semibold ${mobileTab === "panel" ? "bg-card shadow-[var(--clay-elev-1)]" : "text-muted-foreground"}`}>
              <Eye className="size-4" /> {"Preview"}
            </button>
            <button type="button" onClick={() => setMobileTab("chat")} aria-pressed={mobileTab === "chat"} className={`flex flex-1 items-center justify-center gap-1.5 rounded-full py-2 text-sm font-semibold ${mobileTab === "chat" ? "bg-card shadow-[var(--clay-elev-1)]" : "text-muted-foreground"}`}>
              <MessageSquare className="size-4" /> {"Chat"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
