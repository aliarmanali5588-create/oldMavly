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
import { useParams } from "next/navigation";
import { ArrowLeft, Eye, MessageSquare } from "lucide-react";
import Image from "next/image";
import { ChatPanel } from "@/components/workspace/ChatPanel";
import { ConversationAmbient } from "@/components/conversations/ConversationAmbient";
import { useT } from "@/i18n";
import type { AgentInputFile } from "@/lib/vcaas-types";
import type { ConversationMessage } from "@/lib/vcaas-types";
import { workspacePresentation } from "@/lib/workspace/presentation";

interface ConversationRow {
  id: string;
  title: string;
  preferredLanguage: string | null;
}

interface ConversationMessageRow {
  id: string;
  author: "user" | "agent";
  message: string;
  messageType: "regular" | "clarify" | "error";
  detectedLanguage: string | null;
  action: string | null;
  createdAt: string;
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
  } as ConversationMessage;
}

export default function ConversationWorkspacePage() {
  const params = useParams();
  const conversationId = params.conversationId as string;
  const t = useT();
  const [conversation, setConversation] = useState<ConversationRow | null>(null);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attachedFiles, setAttachedFiles] = useState<AgentInputFile[]>([]);
  const [mobileTab, setMobileTab] = useState<"chat" | "panel">("chat");
  const scrollRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    const result = await api<{
      conversation: ConversationRow;
      messages: ConversationMessageRow[];
    }>(`/api/conversations/${conversationId}`);
    if (!result.ok || !result.data) {
      setError(result.error ?? "Could not load this conversation.");
      return;
    }
    setConversation(result.data.conversation);
    setMessages(result.data.messages.map(toWorkspaceMessage));
  }, [conversationId, t]);

  const initialSentRef = useRef(false);
  useEffect(() => {
    void load();
  }, [load]);

  const send = useCallback(async (explicitText?: string) => {
    const text = (explicitText ?? prompt).trim();
    if (!text || sending) return;
    setSending(true);
    setError(null);
    setPrompt("");
    setAttachedFiles([]);
    setMessages((prev) => [...prev, {
      id: `local-${Date.now()}`,
      author: "user",
      message: text,
      messageType: "regular",
      createdAt: new Date().toISOString(),
    } as ConversationMessage]);
    const result = await api<{ message: ConversationMessageRow }>(
      `/api/conversations/${conversationId}/messages`,
      { method: "POST", body: JSON.stringify({ message: text }) },
    );
    if (!result.ok || !result.data) {
      setMessages((prev) => prev.slice(0, -1));
      setPrompt(text);
      setError(result.error ?? "Could not send the message.");
    } else {
      await load();
    }
    setSending(false);
  }, [load, prompt, sending, t, conversationId]);

  /**
   * The dashboard stashed the first message before navigating here. Consume it
   * once, after the conversation is loaded, so the user sees their own words in
   * ChatPanel and receives a reply without ever pressing send twice.
   */
  useEffect(() => {
    if (initialSentRef.current || !conversation || sending) return;
    let pending: string | null = null;
    try {
      pending = sessionStorage.getItem(`mavly:pendingConversationMessage:${conversationId}`);
      sessionStorage.removeItem(`mavly:pendingConversationMessage:${conversationId}`);
    } catch { /* optional */ }
    if (!pending) return;
    initialSentRef.current = true;
    setPrompt(pending);
    queueMicrotask(() => void send(pending));
  }, [conversation, conversationId]);


  const state = workspacePresentation({
    projectId: null,
    isBuilding: false,
    isInitialBuild: false,
    hasPreview: false,
    hasError: Boolean(error),
  });

  const chatPanel = (
    <ChatPanel
      messages={messages}
      isBuilding={false}
      prompt={prompt}
      setPrompt={setPrompt}
      onSend={() => void send()}
      onStop={() => {}}
      sending={sending}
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
        <span className="hidden text-xs text-muted-foreground sm:inline">{"No project or generation is started here"}</span>
      </header>

      {error && (
        <div ref={scrollRef} role="alert" className="shrink-0 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {/* Desktop: ChatPanel left, ambient right. Same workspace proportions. */}
      <div className="hidden min-h-0 flex-1 sm:flex">
        <div className="flex w-[min(42vw,520px)] min-w-[280px] shrink-0 flex-col border-r border-[var(--clay-line)]">
          {chatPanel}
        </div>
        <div className="relative min-w-0 flex-1" data-workspace-state={state}>
          <ConversationAmbient />
        </div>
      </div>

      {/* Mobile: one panel at a time, same switch as the project workspace. */}
      <div className="flex min-h-0 flex-1 flex-col sm:hidden">
        <div className="min-h-0 flex-1">
          {mobileTab === "chat" ? chatPanel : (
            <div className="relative h-full" data-workspace-state={state}>
              <ConversationAmbient />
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
