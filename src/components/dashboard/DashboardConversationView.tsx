"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  ArrowUp,
  ExternalLink,
  Globe,
  Loader2,
  MessageSquarePlus,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { DashboardShell } from "@/components/dashboard/DashboardShell";
import { ChatThinking, type ChatLifecycleState } from "@/components/conversations/ChatThinking";
import { routeInitialMessage } from "@/lib/workspace/initial-route";
import { suggestProjectSlug } from "@/lib/project-slug";
import { shouldSubmitPrompt } from "@/lib/animated-placeholder";
import {
  formatConversationActivity,
  notifyDashboardRefresh,
} from "@/lib/dashboard/project-display";
import type { ProfileSummary } from "@/lib/user-profile";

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

const STARTER_SUGGESTIONS = [
  "Plan a SaaS landing page structure with pricing & onboarding",
  "Suggest typography and color direction for a luxury creative studio",
  "Build a modern portfolio website for a product designer",
] as const;

async function api<T>(
  url: string,
  init?: RequestInit,
): Promise<{ ok: boolean; data: T | null; error?: string }> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    cache: "no-store",
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok && body.ok === true, data: body.data ?? null, error: body.error };
}

function makeUuid(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function DashboardConversationView({
  profile,
  conversationId,
}: {
  profile: ProfileSummary;
  conversationId?: string;
}) {
  const router = useRouter();
  const [conversation, setConversation] = useState<ConversationRow | null>(null);
  const [messages, setMessages] = useState<ConversationMessageRow[]>([]);
  const [loadingThread, setLoadingThread] = useState(Boolean(conversationId));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);

  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const preferredProjectTypeRef = useRef<"website" | "android">(
    typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("mode") === "android"
      ? "android"
      : "website",
  );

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
  const resumedFirstMessageRef = useRef<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(async () => {
    if (!conversationId) {
      setLoadingThread(false);
      setConversation(null);
      setMessages([]);
      setLoadError(null);
      return;
    }

    const generation = ++loadGenerationRef.current;
    setLoadError(null);
    const result = await api<{
      conversation: ConversationRow;
      messages: ConversationMessageRow[];
    }>(`/api/conversations/${encodeURIComponent(conversationId)}`);

    if (generation !== loadGenerationRef.current) return;
    setLoadingThread(false);

    if (!result.ok || !result.data) {
      setLoadError(result.error ?? "Could not load this conversation.");
      return;
    }

    setConversation(result.data.conversation);
    setMessages(result.data.messages);
    if (result.data.conversation.projectId) {
      setProjectId(result.data.conversation.projectId);
    }
  }, [conversationId]);

  useEffect(() => {
    setLoadingThread(Boolean(conversationId));
    void load();
  }, [conversationId, load]);

  const promoteToProject = useCallback(
    async (
      id: string,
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
        return {
          ok: false,
          error: body?.error ?? "Could not start the build. Please try again.",
        };
      }
      try {
        await fetch(`/api/conversations/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          cache: "no-store",
          body: JSON.stringify({ projectId: body.data.projectId }),
        });
      } catch {
        /* Best-effort association; project is durable */
      }
      return { ok: true, projectId: body.data.projectId as string };
    },
    [],
  );

  const sendMessage = useCallback(
    async (explicitText?: string, explicitClientMessageId?: string) => {
      const text = (explicitText ?? prompt).trim();
      if (!text || sending) return;

      // Empty conversation mode: create durable conversation and navigate into thread
      if (!conversationId) {
        setSending(true);
        setError(null);
        const initialRoute = routeInitialMessage(
          text,
          typeof navigator !== "undefined" ? navigator.language : "en",
        );
        const clientRequestId = makeUuid();
        let navigating = false;
        try {
          const created = await api<{
            conversation: ConversationRow;
            message: ConversationMessageRow;
          }>("/api/conversations", {
            method: "POST",
            body: JSON.stringify({
              title: text.replace(/\s+/gu, " ").trim().slice(0, 80),
              message: text,
              preferredLanguage: initialRoute.language,
              clientRequestId,
              preferredProjectType: preferredProjectTypeRef.current,
            }),
          });
          if (!created.ok || !created.data?.conversation?.id) {
            setError(created.error ?? "Could not start this conversation. Please retry.");
            return;
          }
          setPrompt("");
          notifyDashboardRefresh();
          navigating = true;
          router.push(`/dashboard/conversation/${created.data.conversation.id}`);
          return;
        } finally {
          if (!navigating) setSending(false);
        }
      }

      const clientMessageId = explicitClientMessageId ?? makeUuid();
      setSending(true);
      setError(null);
      setPendingUser({
        clientMessageId,
        message: text,
        state: "queued",
        error: null,
      });
      setTurnState("queued");
      setStreamText("");
      setPrompt("");

      try {
        setPendingUser((curr) =>
          curr ? { ...curr, state: "persisting_user_message" } : curr,
        );
        setTurnState("persisting_user_message");

        const result = await api<{
          message?: ConversationMessageRow;
          action?: string | null;
          language?: { detectedCode?: string; conversationCode?: string } | null;
          generationRequired?: boolean;
          modelUnavailable?: boolean;
        }>(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
          method: "POST",
          body: JSON.stringify({
            message: text,
            clientMessageId,
            preferredProjectType: preferredProjectTypeRef.current,
          }),
        });

        if (!result.ok || !result.data) {
          setPendingUser((curr) =>
            curr
              ? { ...curr, state: "failed", error: result.error ?? "Could not send message." }
              : curr,
          );
          setTurnState("failed");
          setError(result.error ?? "Could not send the message.");
          return;
        }

        if (result.data.generationRequired) {
          setPendingUser((curr) =>
            curr ? { ...curr, state: "resolving_intent" } : curr,
          );
          setTurnState("resolving_intent");
          const launched = await promoteToProject(
            conversationId,
            text,
            clientMessageId,
            preferredProjectTypeRef.current,
          );
          if (!("projectId" in launched)) {
            setPendingUser((curr) =>
              curr
                ? {
                    ...curr,
                    state: "failed",
                    error: launched.error ?? "Could not start the build.",
                  }
                : curr,
            );
            setTurnState("failed");
            setError(launched.error || "Could not start the build. Your message is still here.");
            return;
          }
          notifyDashboardRefresh();
          router.push(`/project/${encodeURIComponent(launched.projectId)}`);
          return;
        }

        if (result.data.modelUnavailable) {
          setError(
            "Mavly could not reach its model just now, so this reply is a fallback and nothing was built. Retry in a moment.",
          );
        }

        setTurnState("persisting_assistant_message");
        resultLanguageRef.current = result.data.language?.conversationCode ?? null;
        setStreamText(result.data.message?.message ?? "");
        setPendingUser((curr) =>
          curr ? { ...curr, state: "completed" } : curr,
        );
        await load();
        notifyDashboardRefresh();
        setTurnState("completed");
      } finally {
        setSending(false);
        window.setTimeout(() => {
          setTurnState(null);
          setStreamText("");
          setPendingUser((curr) => (curr?.state === "completed" ? null : curr));
        }, 900);
      }
    },
    [conversationId, load, promoteToProject, prompt, router, sending],
  );

  // Resume durable first message seamlessly when navigated from Home composer
  useEffect(() => {
    if (!conversationId || !conversation || sending) return;
    if (resumedFirstMessageRef.current === conversationId) return;
    resumedFirstMessageRef.current = conversationId;
    const first = messages[0];
    if (!first || first.author !== "user") return;
    const id = first.clientMessageId;
    if (!id || messages.length > 1) return;
    void sendMessage(first.message, id);
  }, [conversation, conversationId, messages, sendMessage, sending]);

  const renderedMessages = useMemo(() => {
    const canonical = messages.filter(
      (message) => !pendingUser || message.clientMessageId !== pendingUser.clientMessageId,
    );
    if (!pendingUser) return canonical;
    const optimistic: ConversationMessageRow = {
      id: `pending-${pendingUser.clientMessageId}`,
      author: "user",
      message: pendingUser.message,
      messageType: "regular",
      detectedLanguage: null,
      action: null,
      createdAt: new Date().toISOString(),
      clientMessageId: pendingUser.clientMessageId,
    };
    return [...canonical, optimistic];
  }, [messages, pendingUser]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [renderedMessages.length, turnState]);

  const retry = useCallback(() => {
    if (!pendingUser || sending) return;
    void sendMessage(pendingUser.message, pendingUser.clientMessageId);
  }, [pendingUser, sending, sendMessage]);

  const headerLeft = (
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="truncate text-sm font-semibold tracking-tight text-[#000812]">
        {conversation?.title || (conversationId ? "Conversation" : "New conversation")}
      </span>
      {projectId && (
        <Link
          href={`/project/${encodeURIComponent(projectId)}`}
          className="hidden items-center gap-1 rounded-full bg-[#F0F7FF] px-2.5 py-0.5 text-[11px] font-semibold text-[#3385F9] transition-colors hover:bg-[#E0EEFF] sm:inline-flex"
        >
          <Globe className="h-3 w-3" aria-hidden="true" />
          <span>Open Project</span>
          <ExternalLink className="h-2.5 w-2.5" aria-hidden="true" />
        </Link>
      )}
    </div>
  );

  const headerActions = conversationId ? (
    <Link
      href="/dashboard/conversation"
      className="hidden h-8 items-center gap-1.5 rounded-full border border-black/[0.08] bg-white px-3 text-xs font-medium text-[#000812] transition-colors hover:bg-black/[0.04] sm:inline-flex"
    >
      <MessageSquarePlus className="h-3.5 w-3.5 text-black/60" aria-hidden="true" />
      <span>New chat</span>
    </Link>
  ) : null;

  return (
    <DashboardShell
      profile={profile}
      headerLeft={headerLeft}
      headerActions={headerActions}
      lockViewportHeight
    >
      <div className="flex min-h-0 flex-1 flex-col bg-[var(--surface-subtle)]">
        {error && (
          <div
            role="alert"
            className="mx-auto mt-3 flex w-full max-w-3xl items-center gap-2 rounded-xl border border-destructive/20 bg-destructive-subtle px-4 py-2.5 text-xs text-destructive-subtle-foreground"
          >
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {/* Scrollable Transcript or Empty Landing */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          {loadingThread ? (
            <div className="mx-auto flex h-full max-w-3xl items-center justify-center py-20">
              <div className="flex items-center gap-2.5 text-sm text-black/50">
                <Loader2 className="h-4 w-4 animate-spin text-[#3385F9]" />
                <span>Loading conversation…</span>
              </div>
            </div>
          ) : loadError ? (
            <div className="mx-auto mt-10 max-w-md rounded-2xl border border-black/[0.08] bg-white p-8 text-center shadow-xs">
              <AlertCircle className="mx-auto h-7 w-7 text-destructive" aria-hidden="true" />
              <h2 className="mt-3 text-base font-semibold text-[#000812]">
                Conversation unavailable
              </h2>
              <p className="mt-1.5 text-sm text-black/60">{loadError}</p>
              <div className="mt-5 flex justify-center gap-2.5">
                <Link
                  href="/dashboard"
                  className="inline-flex h-9 items-center rounded-full border border-black/[0.1] bg-white px-4 text-xs font-semibold text-[#000812] hover:bg-black/[0.03]"
                >
                  Back to Home
                </Link>
                <Link
                  href="/dashboard/conversation"
                  className="inline-flex h-9 items-center rounded-full bg-[#000812] px-4 text-xs font-semibold text-white hover:bg-[#3385F9]"
                >
                  New conversation
                </Link>
              </div>
            </div>
          ) : !conversationId ? (
            /* Empty State — Start New Conversation */
            <div className="mx-auto flex min-h-full max-w-2xl flex-col items-center justify-center py-8 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[#F0F7FF] text-[#3385F9] shadow-xs">
                <Sparkles className="h-5 w-5" aria-hidden="true" />
              </div>
              <h1 className="mt-5 text-2xl font-semibold tracking-[-0.03em] text-[#000812] sm:text-3xl">
                How can Mavly help today?
              </h1>
              <p className="mt-2 max-w-md text-sm leading-relaxed text-black/55">
                Brainstorm copy, explore design systems, clarify product requirements, or turn
                any conversation directly into a live website build.
              </p>

              <div className="mt-7 grid w-full gap-2.5 sm:grid-cols-3">
                {STARTER_SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    onClick={() => {
                      setPrompt(suggestion);
                      textareaRef.current?.focus();
                    }}
                    className="rounded-2xl border border-black/[0.07] bg-white p-3.5 text-left text-xs leading-relaxed font-medium text-black/75 shadow-xs transition-all duration-150 hover:-translate-y-0.5 hover:border-[#3385F9]/35 hover:text-[#000812] hover:shadow-md"
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            /* Persisted Conversation Thread */
            <div className="mx-auto flex max-w-3xl flex-col gap-6 pb-4">
              {renderedMessages.length === 0 ? (
                <div className="py-16 text-center text-sm text-black/45">
                  Send a message below to begin this conversation.
                </div>
              ) : (
                renderedMessages.map((msg) => {
                  const isUser = msg.author === "user";
                  const timeLabel = formatConversationActivity(msg.createdAt);

                  if (isUser) {
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[85%] rounded-2xl rounded-br-md bg-[#000812] px-4.5 py-3 text-[15px] leading-relaxed whitespace-pre-wrap text-white shadow-xs sm:max-w-[75%]">
                          {msg.message}
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div key={msg.id} className="flex items-start gap-3.5">
                      <div
                        aria-hidden="true"
                        className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[#3385F9]/20 bg-[#F0F7FF] text-[#3385F9]"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                      </div>
                      <div className="min-w-0 flex-1 space-y-1.5 pt-0.5">
                        {msg.messageType === "clarify" && (
                          <span className="inline-block rounded-full bg-[#F0F7FF] px-2 py-0.5 text-[10px] font-semibold tracking-wide text-[#3385F9] uppercase">
                            Clarifying details
                          </span>
                        )}
                        <div
                          className={`text-[15px] leading-[1.7] whitespace-pre-wrap break-words ${
                            msg.messageType === "error"
                              ? "rounded-xl border border-destructive/20 bg-destructive-subtle px-4 py-3 text-destructive-subtle-foreground"
                              : "text-[#000812]"
                          }`}
                        >
                          {msg.message}
                        </div>
                        {timeLabel && (
                          <p className="text-[11px] text-black/35">{timeLabel}</p>
                        )}
                      </div>
                    </div>
                  );
                })
              )}

              {turnState && (
                <div className="flex items-start gap-3.5">
                  <div
                    aria-hidden="true"
                    className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[#3385F9]/20 bg-[#F0F7FF] text-[#3385F9]"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                  </div>
                  <div className="min-w-0 flex-1 space-y-2 pt-0.5">
                    <ChatThinking
                      state={turnState}
                      language={
                        conversation?.preferredLanguage ?? resultLanguageRef.current
                      }
                      text={streamText}
                    />
                    {pendingUser?.state === "failed" && (
                      <button
                        type="button"
                        onClick={retry}
                        className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.1] bg-white px-3 py-1.5 text-xs font-medium text-[#000812] shadow-xs transition-colors hover:bg-black/[0.04]"
                      >
                        <RotateCcw className="h-3 w-3" aria-hidden="true" />
                        <span>Retry sending</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        {/* Sticky Floating Composer */}
        <div
          className="shrink-0 border-t border-black/[0.05] bg-[var(--surface-subtle)]/95 px-4 pt-3 backdrop-blur-md sm:px-6"
          style={{ paddingBottom: "calc(1rem + env(safe-area-inset-bottom))" }}
        >
          <div className="mx-auto max-w-3xl">
            <div className="overflow-hidden rounded-2xl border border-black/[0.09] bg-white shadow-[0_8px_28px_-12px_rgba(0,8,18,0.14)] transition-all duration-200 focus-within:border-black/25 focus-within:ring-2 focus-within:ring-black/[0.06]">
              <textarea
                ref={textareaRef}
                value={prompt}
                onChange={(e) => {
                  setPrompt(e.target.value);
                  if (error) setError(null);
                }}
                disabled={sending}
                rows={2}
                placeholder={
                  conversationId
                    ? "Reply to Mavly or describe what to build..."
                    : "Ask a question or describe the website you want to build..."
                }
                onKeyDown={(e) => {
                  if (shouldSubmitPrompt(e.key, e.shiftKey)) {
                    e.preventDefault();
                    void sendMessage();
                  }
                }}
                className="block max-h-44 min-h-[56px] w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-[14.5px] leading-relaxed text-[#000812] outline-none placeholder:text-black/35"
              />
              <div className="flex items-center justify-between px-3 pb-2.5">
                <span className="text-[11px] text-black/40">
                  Press Enter to send · Shift + Enter for new line
                </span>
                <button
                  type="button"
                  onClick={() => void sendMessage()}
                  disabled={!prompt.trim() || sending}
                  aria-label="Send message"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[#000812] text-white transition-colors duration-150 hover:bg-[#3385F9] disabled:pointer-events-none disabled:opacity-35"
                >
                  {sending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ArrowUp className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </DashboardShell>
  );
}
