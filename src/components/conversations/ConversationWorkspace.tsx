"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Send, Loader2, MessageSquare, Plus, ArrowLeft } from "lucide-react";

interface Message {
  id: string;
  author: "user" | "agent";
  message: string;
  messageType: "regular" | "clarify" | "error";
  detectedLanguage: string | null;
  action: string | null;
  createdAt: string;
}

interface Conversation {
  id: string;
  title: string;
  preferredLanguage: string | null;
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

export default function ConversationWorkspace() {
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (id: string) => {
    const result = await api<{ messages: Message[] }>(`/api/conversations/${id}`, { cache: "no-store" });
    if (result.ok && result.data) setMessages(result.data.messages);
    else setError(result.error ?? "Could not load this conversation.");
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const id = params.get("id");
    if (id) {
      setConversationId(id);
      void load(id);
    }
  }, [load]);

  const create = async () => {
    setError(null);
    const result = await api<{ conversation: Conversation }>("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ title: "New conversation" }),
    });
    if (!result.ok || !result.data) {
      setError(result.error ?? "Could not start a conversation.");
      return;
    }
    const id = result.data.conversation.id;
    setConversationId(id);
    setMessages([]);
    window.history.replaceState(null, "", `/chat?id=${id}`);
  };

  const send = async () => {
    const text = prompt.trim();
    if (!text || !conversationId || sending) return;
    setSending(true);
    setError(null);
    setPrompt("");
    setMessages((prev) => [...prev, {
      id: `local-${Date.now()}`, author: "user", message: text,
      messageType: "regular", detectedLanguage: null, action: null,
      createdAt: new Date().toISOString(),
    }]);
    const result = await api<{ message: Message }>(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: text }),
    });
    if (!result.ok || !result.data) {
      setMessages((prev) => prev.slice(0, -1));
      setPrompt(text);
      setError(result.error ?? "Could not send the message.");
    } else {
      await load(conversationId);
    }
    setSending(false);
  };

  return (
    <main className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="flex items-center gap-3 border-b px-4 py-3">
        <Button asChild variant="ghost" size="icon" aria-label="Back to dashboard">
          <Link href="/dashboard"><ArrowLeft className="h-4 w-4" /></Link>
        </Button>
        <MessageSquare className="h-5 w-5" />
        <h1 className="text-lg font-semibold">Conversation</h1>
        <span className="text-xs text-muted-foreground">No project or generation is started here</span>
        <Button className="ml-auto" variant="outline" size="sm" onClick={create}>
          <Plus className="mr-2 h-4 w-4" /> New
        </Button>
      </header>

      <section className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-4 px-4 py-6">
        {error && <p className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
        <div className="flex-1 space-y-3 overflow-y-auto">
          {messages.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {conversationId ? "Say hello or ask anything." : "Start a new conversation to chat with Mavly."}
            </p>
          )}
          {messages.map((message) => (
            <div key={message.id} className={`flex ${message.author === "user" ? "justify-end" : "justify-start"}`}>
              <div className={`max-w-[80%] whitespace-pre-wrap rounded-2xl px-4 py-2 text-sm ${message.author === "user" ? "bg-primary text-primary-foreground" : "bg-muted"}`}>
                {message.message}
              </div>
            </div>
          ))}
        </div>

        <div className="flex items-end gap-2 border-t pt-4">
          <textarea
            aria-label="Message"
            className="min-h-11 flex-1 resize-none rounded-md border bg-background p-3 text-sm"
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void send();
              }
            }}
            placeholder={conversationId ? "Write a message…" : "Create a conversation first"}
            disabled={!conversationId || sending}
          />
          <Button onClick={send} disabled={!conversationId || sending || !prompt.trim()} aria-label="Send message">
            {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          </Button>
        </div>
      </section>
    </main>
  );
}
