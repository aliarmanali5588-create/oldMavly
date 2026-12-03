"use client";

import { useRef, useEffect, useState, useCallback } from "react";
import { Badge } from "@/components/ui/badge";
import {
  Square, Loader2, Bot, AlertCircle,
  Key, FileDiff, ChevronDown, ChevronRight, ChevronUp, Paperclip, X, Check,
  Plus, Eye, EyeOff, CheckCircle, ArrowRight, PencilIcon, RotateCcw,
} from "lucide-react";
import { vcaasApi } from "@/lib/vcaas";
import { DiffViewer } from "@/components/workspace/DiffViewer";
import { GithubPromptButton } from "@/components/prompt/GithubPromptButton";
import { RunOptionsMenu } from "@/components/workspace/RunOptionsMenu";
import { AttachmentPreviews } from "@/components/workspace/AttachmentPreview";
import {
  ATTACHMENT_ACCEPT,
  MAX_ATTACHMENT_COUNT,
  filesFromClipboard,
} from "@/lib/attachments";
import { FigmaPromptButton } from "@/components/prompt/FigmaPromptButton";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ConfirmDialog } from "@/components/primitives";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { ThinkingStream, GenerationReceipt } from "@/components/workspace/generation/ThinkingStream";
import { buildFileStream } from "@/components/workspace/generation/file-stream";
import { useFinishedRun } from "@/components/workspace/generation/useFinishedRun";
import { RestoreCodeAction } from "@/components/workspace/RestoreCodeAction";
import type { RunProgressView } from "@/lib/run-progress";
import { useRunClock } from "@/components/workspace/use-run-clock";
import { uploadFilesToProjectDetailed, splitBySize, MAX_UPLOAD_MB, TOO_LARGE_ADVICE } from "@/lib/upload";
import { toast } from "sonner";
import type { ConversationMessage, VcaasSecret, AgentInputFile } from "@/lib/vcaas-types";

interface ChatPanelProps {
  messages: ConversationMessage[];
  isBuilding: boolean;
  prompt: string;
  setPrompt: (v: string) => void;
  /** Optional idempotency metadata; model choice is server-owned. */
  onSend: (files?: AgentInputFile[]) => void;
  onRetryPrompt?: (text: string, files?: AgentInputFile[]) => void;
  onStop: () => void | Promise<void>;
  /** True from the Stop click until the backend confirms the terminal state. */
  stopping?: boolean;
  /** The durable terminal stage from the server, used for the settled label. */
  runStage?: string | null;
  /** Observation failures only; never a claim that generation stopped. */
  reconnecting?: boolean;
  sending: boolean;
  projectId: string;
  projectSecrets?: VcaasSecret[];
  /** When the in-flight run started, per `agent/status.startedAt` — the reload-proof run clock. */
  runStartedAt?: number | null;
  /** Legacy layout flag retained for non-model workspace behavior. */
  v2?: boolean;
  /**
   * Optional in-chat activity row for conversation-only turns. It is rendered
   * after the message list, never in the preview panel, and is supplied only
   * by the conversation workspace. Generation runs keep their ThinkingStream.
   */
  activitySlot?: React.ReactNode;
  /**
   * Live Agent Activity for the active generation turn. Rendered INSIDE the
   * message scroll region, after the thinking stream, so a growing event list
   * can never push the composer down. GenerationCanvas in the preview stays the
   * authoritative visual; this is the inspectable event history only.
   */
  runActivitySlot?: React.ReactNode;
  /** Rendered INSIDE the file/generation panel, below its file list. */
  filePanelActivitySlot?: React.ReactNode;
  /** New engine: the live run timeline, polled by the page (`useRunProgress`). */
  runProgress?: RunProgressView | null;
  /** "Clear agent context": the next prompt starts a fresh agent session. */
  onClearContext?: () => void | Promise<void>;

  /**
   * ⭐ THE ATTACHMENTS ARE THE PAGE'S, NOT THIS PANEL'S. Both composers (mobile and
   * desktop) are mounted at once, so a list kept here would exist twice and drift;
   * and only the page can persist it across a reload. See the workspace page.
   */
  attachedFiles: AgentInputFile[];
  setAttachedFiles: React.Dispatch<React.SetStateAction<AgentInputFile[]>>;

  /**
   * ═══⭐ THE TOOL TRAY — GitHub, Figma and the visual editor live IN THE COMPOSER ═══
   *
   * Mirrors totalum-platform's `PromptComposer`: the row under the textarea is
   * `attach · Figma · GitHub · edit visually`, and the header keeps only the tabs and
   * Publish. Everything below is optional so the panel still renders on a surface that
   * has none of it (the mobile chat, for instance, has no visual editor).
   */
  /** Opens the Figma modal (connect / manage). */
  onOpenFigma?: () => void;
  /** Tints the Figma button green and switches its popover to "add a design link". */
  figmaConnected?: boolean;
  /** Disconnect from the popover, without the modal. Must REJECT on failure. */
  onDisconnectFigma?: () => void | Promise<void>;
  /** Opens the GitHub modal (connect / manage / .env). Absent ⇒ no GitHub button. */
  onOpenGithub?: () => void;
  /** The button fetches its own status; this reports it up for the header. */
  onGithubStatusChange?: (connected: boolean) => void;
  /** "Pull from GitHub" from the popover — the workspace owns the operation. */
  onGithubPull?: () => void;
  githubPulling?: boolean;
  /** Absent ⇒ no pencil. The visual editor is a desktop surface. */
  visualEditAvailable?: boolean;
  visualEditActive?: boolean;
  visualEditBusy?: boolean;
  onToggleVisualEdit?: () => void;

  /**
   * ⭐ AFTER A RESTORE. The "Restore Code" action changes the project's source
   * on the server; the workspace owns re-reading the project, the conversation
   * and the preview afterwards, so the panel only reports that it happened.
   */
  onRestored?: () => void;
}

interface MessageGroup {
  type: "single" | "build-group";
  messages: ConversationMessage[];
  startMsg?: ConversationMessage;
  finishMsg?: ConversationMessage;
  buildMsgs?: ConversationMessage[];
}

function groupMessages(messages: ConversationMessage[]): MessageGroup[] {
  const groups: MessageGroup[] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (msg.author === "agent" && (msg.messageType === "starting" || msg.messageType === "building")) {
      const buildGroup: ConversationMessage[] = [];
      let startMsg: ConversationMessage | undefined;
      let finishMsg: ConversationMessage | undefined;
      const buildMsgs: ConversationMessage[] = [];
      while (i < messages.length) {
        const current = messages[i];
        if (current.author === "user" && buildGroup.length > 0) break;
        buildGroup.push(current);
        if (current.messageType === "starting") startMsg = current;
        else if (current.messageType === "finished" || current.messageType === "error" || current.messageType === "limit-reached") { finishMsg = current; i++; break; }
        else if (current.messageType === "building") buildMsgs.push(current);
        i++;
      }
      groups.push({ type: "build-group", messages: buildGroup, startMsg, finishMsg, buildMsgs });
    } else {
      groups.push({ type: "single", messages: [msg] });
      i++;
    }
  }
  return groups;
}

function renderInline(text: string, keyPrefix: string = "0"): React.ReactNode[] {
  // Split by: bold, links, inline code
  const tokens = text.split(/(\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)|`[^`]+`)/g);
  return tokens.map((token, ti) => {
    const key = `${keyPrefix}-${ti}`;
    // Bold
    if (token.startsWith("**") && token.endsWith("**")) {
      return <strong key={key} className="font-semibold">{token.slice(2, -2)}</strong>;
    }
    // Link [text](url)
    const linkMatch = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (linkMatch) {
      return <a key={key} href={linkMatch[2]} target="_blank" rel="noopener noreferrer" className="text-foreground underline underline-offset-2 hover:opacity-80 transition-opacity">{linkMatch[1]}</a>;
    }
    // Inline code
    if (token.startsWith("`") && token.endsWith("`")) {
      return <code key={key} className="bg-[var(--clay-sunken)] px-1 py-0.5 rounded text-xs font-mono shadow-[var(--clay-well-1)]">{token.slice(1, -1)}</code>;
    }
    return <span key={key}>{token}</span>;
  });
}

function FormattedText({ text }: { text: string }) {
  const parts = text.split(/(```[\s\S]*?```)/g);
  return (
    <div className="text-[15px] text-foreground leading-relaxed space-y-1">
      {parts.map((part, i) => {
        if (part.startsWith("```") && part.endsWith("```")) {
          const code = part.slice(3, -3).replace(/^\w+\n/, "");
          return <pre key={i} className="bg-[var(--brand-dark-navy)] text-white/80 rounded-lg p-3 text-xs font-mono overflow-x-auto my-2 shadow-[var(--clay-elev-ink-1)]">{code}</pre>;
        }
        return part.split("\n").map((line, li) => {
          const lineKey = `${i}-${li}`;
          if (line.startsWith("# ")) return <h3 key={lineKey} className="font-semibold text-base mt-2">{renderInline(line.slice(2), lineKey)}</h3>;
          if (line.startsWith("## ")) return <h4 key={lineKey} className="font-semibold text-[15px] mt-1.5">{renderInline(line.slice(3), lineKey)}</h4>;
          if (line.startsWith("### ")) return <h5 key={lineKey} className="font-semibold text-sm mt-1">{renderInline(line.slice(4), lineKey)}</h5>;
          if (line.startsWith("- ") || line.startsWith("* ")) return <div key={lineKey} className="flex gap-1.5"><span className="text-muted-foreground shrink-0">•</span><span>{renderInline(line.slice(2), lineKey)}</span></div>;
          const numberedMatch = line.match(/^(\d+)\.\s+(.*)$/);
          if (numberedMatch) return <div key={lineKey} className="flex gap-1.5"><span className="text-muted-foreground shrink-0 min-w-[1.2em] text-right">{numberedMatch[1]}.</span><span>{renderInline(numberedMatch[2], lineKey)}</span></div>;
          if (line.trim() === "") return <div key={lineKey} className="h-1" />;
          return <p key={lineKey}>{renderInline(line, lineKey)}</p>;
        });
      })}
    </div>
  );
}

// --- User Message (with large-text preview + "See all") ---
// When a user pastes/uploads a very large block of text, we don't want the chat
// bubble to become a giant wall. Instead we show a generous preview (not too
// short) and a toggle to expand/collapse the full content on demand.
const USER_MSG_PREVIEW_CHARS = 550; // length of the preview shown when collapsed
const USER_MSG_TRUNCATE_AT = 700;   // only truncate messages longer than this

/**
 * ⭐ WHAT WAS SENT WITH A PAST PROMPT — the same chips as the composer, read-only.
 * An image shows itself, anything else shows its kind plate; the whole chip opens the
 * file in a new tab. See `AttachmentPreview.tsx`.
 */
function UserAttachments({ files }: { files: AgentInputFile[] }) {
  if (!files || files.length === 0) return null;
  return (
    <AttachmentPreviews
      className="mt-2"
      compact
      items={files.map((f) => ({ name: f.name, url: f.url }))}
    />
  );
}

function UserMessage({ text, files }: { text: string; files?: AgentInputFile[] }) {
  const [expanded, setExpanded] = useState(false);
  const isLong = text.length > USER_MSG_TRUNCATE_AT;

  // Cut at a whitespace boundary near the limit so we don't slice a word in half.
  const preview = (() => {
    if (!isLong) return text;
    let cut = text.slice(0, USER_MSG_PREVIEW_CHARS);
    const lastBreak = Math.max(cut.lastIndexOf(" "), cut.lastIndexOf("\n"));
    if (lastBreak > USER_MSG_PREVIEW_CHARS * 0.6) cut = cut.slice(0, lastBreak);
    return cut.trimEnd();
  })();

  return (
    <div className="flex justify-end">
      <div className="max-w-[88%] rounded-2xl rounded-br-sm bg-[#000812] px-4 py-2.5 text-white shadow-xs">
        {text.trim() && (
          <p className="text-[14.5px] leading-relaxed whitespace-pre-wrap break-words text-white">
            {isLong && !expanded ? (
              <>
                {preview}
                <span className="text-white/60">…</span>
              </>
            ) : (
              text
            )}
          </p>
        )}
        {files && files.length > 0 && <UserAttachments files={files} />}
        {isLong && (
          <button
            onClick={() => setExpanded((v) => !v)}
            className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-white/75 transition-colors hover:text-white"
          >
            {expanded ? (
              <>
                <ChevronDown className="w-3 h-3 rotate-180" /> {"Show less"}
              </>
            ) : (
              <>
                <ChevronDown className="w-3 h-3" /> {"See all"}
                <span className="text-white/60">· {text.length.toLocaleString()} {"characters"}</span>
              </>
            )}
          </button>
        )}
      </div>
    </div>
  );
}

// --- Interactive Secret Keys Form ---
interface SecretEntry {
  secretName: string;
  description: string;
  entries: { value: string; environment: "both" | "development" | "production"; showValue: boolean }[];
}

function SecretKeysForm({ secretKeysNeeded, projectId, onTellAi, projectSecrets }: {
  secretKeysNeeded: Record<string, { isProvided: boolean; description: string }>;
  projectId: string;
  onTellAi: (count: number) => void;
  projectSecrets?: VcaasSecret[];
}) {

  // Merge isProvided with current project secrets — if a secret exists in projectSecrets, treat it as provided
  const existingSecretNames = new Set((projectSecrets || []).map((s) => s.secretName));
  const mergedEntries = Object.entries(secretKeysNeeded).map(([key, val]) => {
    const isActuallyProvided = val.isProvided || existingSecretNames.has(key);
    return [key, { ...val, isProvided: isActuallyProvided }] as [string, { isProvided: boolean; description: string }];
  });

  const unprovided = mergedEntries.filter(([, v]) => !v.isProvided);
  const provided = mergedEntries.filter(([, v]) => v.isProvided);

  const [secrets, setSecrets] = useState<SecretEntry[]>(() =>
    unprovided.map(([key, val]) => ({
      secretName: key,
      description: val.description,
      entries: [{ value: "", environment: "both", showValue: false }],
    }))
  );
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  // No unprovided secrets → nothing to render (all set)
  if (unprovided.length === 0 && provided.length > 0) {
    return (
      <div className="mt-3 p-3 rounded-xl border border-success/25 bg-success-subtle">
        <div className="flex items-center gap-2 mb-2">
          <CheckCircle className="w-4 h-4 text-success" />
          <span className="text-xs font-semibold text-success">{"Required secrets"}</span>
        </div>
        {provided.map(([key]) => (
          <div key={key} className="flex items-center gap-2 text-xs mt-1.5">
            <code className="bg-success-subtle px-1.5 py-0.5 rounded font-mono text-[10px] text-success-subtle-foreground">{key}</code>
            <Badge className="text-[9px] h-3.5 border-0 bg-success-subtle text-success">{"Already set"}</Badge>
          </div>
        ))}
      </div>
    );
  }

  if (unprovided.length === 0) return null;

  const updateEntry = (si: number, ei: number, field: string, val: string | boolean) => {
    setSecrets(prev => prev.map((s, i) => i !== si ? s : {
      ...s, entries: s.entries.map((e, j) => j !== ei ? e : { ...e, [field]: val })
    }));
  };

  const addEntry = (si: number) => {
    setSecrets(prev => prev.map((s, i) => {
      if (i !== si || s.entries.length >= 2) return s;
      // Pick a different environment than the first
      const firstEnv = s.entries[0].environment;
      let newEnv: "development" | "production" = "production";
      if (firstEnv === "production") newEnv = "development";
      else if (firstEnv === "both") newEnv = "production";
      return { ...s, entries: [...s.entries, { value: "", environment: newEnv, showValue: false }] };
    }));
  };

  const removeEntry = (si: number, ei: number) => {
    setSecrets(prev => prev.map((s, i) => {
      if (i !== si || s.entries.length <= 1) return s;
      return { ...s, entries: s.entries.filter((_, j) => j !== ei) };
    }));
  };

  const allFilled = secrets.every(s => s.entries.every(e => e.value.trim().length > 0));

  const handleSubmit = async () => {
    if (!allFilled) return;
    setSubmitting(true);
    let successCount = 0;
    for (const secret of secrets) {
      for (const entry of secret.entries) {
        const res = await vcaasApi.secrets.create(projectId, {
          secretName: secret.secretName,
          secretValue: entry.value.trim(),
          environment: entry.environment,
        });
        if (res.ok) successCount++;
      }
    }
    setSubmitting(false);
    setSubmitted(true);
  };

  const envLabel = (env: string) => {
    if (env === "development") return "Dev";
    if (env === "production") return "Prod";
    return "Dev + Prod";
  };

  if (submitted) {
    const totalKeys = secrets.length;
    return (
      <div className="mt-3 p-3 rounded-xl border border-success/25 bg-success-subtle">
        <div className="flex items-center gap-2 mb-2">
          <CheckCircle className="w-4 h-4 text-success" />
          <span className="text-xs font-semibold text-success">{"Secret keys saved!"}</span>
        </div>
        {secrets.map((s) => (
          <div key={s.secretName} className="flex items-center gap-2 text-xs mt-1">
            <code className="bg-success-subtle px-1.5 py-0.5 rounded font-mono text-[10px] text-success-subtle-foreground">{s.secretName}</code>
            <span className="text-success text-[10px]">{s.entries.map(e => envLabel(e.environment)).join(", ")}</span>
          </div>
        ))}
        <button
          onClick={() => onTellAi(totalKeys)}
          className="mt-3 w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold shadow-[var(--clay-elev-ink-1)] active:shadow-[var(--clay-press-ink)] transition-[box-shadow] duration-200"
        >
          <ArrowRight className="w-3.5 h-3.5" />
          {"Tell AI secrets are ready"}
        </button>
      </div>
    );
  }

  return (
    <div className="mt-3 rounded-xl border border-warning/25 dark:border-warning/40 bg-warning-subtle overflow-hidden">
      <div className="flex items-center gap-2 px-3 pt-3 pb-1">
        <Key className="w-4 h-4 text-warning" />
        <span className="text-xs font-semibold text-warning-subtle-foreground">{"Required secrets"}</span>
        <Badge className="text-[9px] h-3.5 border-0 bg-warning-subtle text-warning-subtle-foreground ml-auto">{unprovided.length} {"Missing".toLowerCase()}</Badge>
      </div>

      {/* Already provided keys */}
      {provided.length > 0 && (
        <div className="px-3 pt-1">
          {provided.map(([key]) => (
            <div key={key} className="flex items-center gap-2 text-xs mt-1">
              <code className="bg-success-subtle px-1.5 py-0.5 rounded font-mono text-[10px] text-success-subtle-foreground">{key}</code>
              <Badge className="text-[9px] h-3.5 border-0 bg-success-subtle text-success">{"Already set"}</Badge>
            </div>
          ))}
        </div>
      )}

      {/* Secret inputs */}
      <div className="p-3 space-y-3">
        {secrets.map((secret, si) => (
          <div key={secret.secretName} className="bg-card rounded-xl border border-[var(--clay-line)] p-3 shadow-[var(--clay-elev-1)]">
            <div className="mb-2">
              <code className="text-xs font-mono font-semibold text-foreground ">{secret.secretName}</code>
              <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">{secret.description}</p>
            </div>

            {secret.entries.map((entry, ei) => (
              <div key={ei} className="mt-2">
                {secret.entries.length > 1 && (
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-[10px] text-muted-foreground font-medium">Environment {ei + 1}</span>
                    <button onClick={() => removeEntry(si, ei)} className="text-[10px] text-destructive hover:text-destructive/70 transition-colors">
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                )}
                <div className="flex gap-2">
                  <div className="flex-1 relative">
                    <input
                      type={entry.showValue ? "text" : "password"}
                      value={entry.value}
                      onChange={(e) => updateEntry(si, ei, "value", e.target.value)}
                      placeholder={"Enter value..."}
                      className="h-8 w-full rounded-lg border border-black/[0.1] bg-white px-2.5 pr-8 font-mono text-xs text-[#000812] outline-none transition-[border-color,box-shadow] focus-visible:border-black/30 focus-visible:ring-2 focus-visible:ring-black/[0.06]"
                    />
                    <button
                      onClick={() => updateEntry(si, ei, "showValue", !entry.showValue)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                    >
                      {entry.showValue ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                    </button>
                  </div>
                  <select
                    value={entry.environment}
                    onChange={(e) => updateEntry(si, ei, "environment", e.target.value)}
                    className="h-8 min-w-[90px] rounded-lg border border-black/[0.1] bg-white px-2 text-[11px] text-[#000812] outline-none transition-[border-color,box-shadow] focus-visible:border-black/30 focus-visible:ring-2 focus-visible:ring-black/[0.06]"
                  >
                    <option value="both">Dev + Prod</option>
                    <option value="development">Dev only</option>
                    <option value="production">Prod only</option>
                  </select>
                </div>
              </div>
            ))}

            {secret.entries.length < 2 && (
              <button
                onClick={() => addEntry(si)}
                className="flex items-center gap-1 mt-2 text-[10px] text-warning hover:text-warning-subtle-foreground transition-colors"
              >
                <Plus className="w-3 h-3" />
                {"Add another environment"}
              </button>
            )}
          </div>
        ))}
      </div>

      <div className="px-3 pb-3">
        <button
          onClick={handleSubmit}
          disabled={!allFilled || submitting}
          className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-warning hover:bg-warning/90 disabled:bg-[var(--clay-sunken-deep)] dark:disabled:bg-[var(--clay-sunken-deep)] text-white text-xs font-medium transition-colors disabled:cursor-not-allowed"
        >
          {submitting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Key className="w-3.5 h-3.5" />}
          {submitting ? "Saving..." : "Save Secret Keys"}
        </button>
      </div>
    </div>
  );
}

// --- Build Group ---
function BuildGroup({ group, projectId, onTellAi, projectSecrets, onRestored }: { group: MessageGroup; projectId: string; onTellAi: (count: number) => void; projectSecrets?: VcaasSecret[]; onRestored?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const hasBuildMsgs = (group.buildMsgs?.length || 0) > 0;
  const isComplete = !!group.finishMsg;

  return (
    <div className="space-y-1.5">
      {hasBuildMsgs && (
        <button
          onClick={() => setExpanded(!expanded)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-black/[0.06] bg-[#FAFAFB] px-2.5 py-1 text-xs font-medium text-black/60 transition-colors hover:bg-black/[0.04] hover:text-[#000812]"
        >
          {expanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          {isComplete ? `${group.buildMsgs!.length} ${"build steps"}` : `${"Building..."} (${group.buildMsgs!.length})`}
          {!isComplete && <Loader2 className="w-3 h-3 animate-spin text-[#3385F9]" />}
        </button>
      )}
      {expanded && group.buildMsgs?.map((msg, idx) => (
        <div key={idx} className="border-l-2 border-black/10 py-0.5 pl-3.5 text-xs text-black/55">{msg.message}</div>
      ))}

      {/* Live current build step */}
      {!isComplete && hasBuildMsgs && !expanded && (
        <div className="flex items-start gap-1.5 py-0.5 pl-3 text-xs text-black/60">
          <Loader2 className="mt-0.5 h-3 w-3 shrink-0 animate-spin text-[#3385F9]" />
          <span className="min-w-0 break-words">{group.buildMsgs![group.buildMsgs!.length - 1].message}</span>
        </div>
      )}

      {/* Finish message */}
      {group.finishMsg && (
        <div className="py-1">
          {group.finishMsg.messageType === "error" ? (
            <div className="flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-destructive mt-0.5 shrink-0" />
              <FormattedText text={group.finishMsg.message} />
            </div>
          ) : (
            <div>
              <FormattedText text={group.finishMsg.message} />
              <div className="mt-2.5 inline-flex items-center gap-1.5 rounded-full bg-success-subtle px-2.5 py-0.5 text-xs font-medium text-success">
                <Check className="w-3.5 h-3.5" />
                <span>{"Completed"}</span>
              </div>
            </div>
          )}
          {/* Interactive Secret Keys Form */}
          {group.finishMsg.secretKeysNeeded && Object.keys(group.finishMsg.secretKeysNeeded).length > 0 && (
            <SecretKeysForm
              secretKeysNeeded={group.finishMsg.secretKeysNeeded}
              projectId={projectId}
              onTellAi={onTellAi}
              projectSecrets={projectSecrets}
            />
          )}
          {group.finishMsg.gitDiffUrl && (
            <>
              <button
                type="button"
                onClick={() => setDiffOpen(true)}
                className="inline-flex items-center gap-1 mt-2 text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                <FileDiff className="w-2.5 h-2.5" /> {"View changes"}
              </button>
              {/*
                ⭐ BOTH ROUTES, NOT THE URL ALONE — see `DiffSource` in `DiffViewer.tsx`.
                The stored patch gets deleted and the sandbox goes to sleep, so the viewer
                falls back to rebuilding the diff from the version's commit when it has to.
              */}
              <DiffViewer
                open={diffOpen}
                onOpenChange={setDiffOpen}
                source={diffOpen ? { projectId, url: group.finishMsg.gitDiffUrl, versionId: group.finishMsg.versionId } : null}
              />
            </>
          )}
          {/*
            ⭐ THE RESTORE ACTION, ON THE EXECUTION THAT CREATED IT. The snapshot id
            is persisted with the message, so this button is the same button after a
            reload — and a run that changed no files carries no id, so it has no
            button.
          */}
          {group.finishMsg.restoreSnapshotId ? (
            <RestoreCodeAction
              className="mt-2"
              projectId={projectId}
              snapshotId={group.finishMsg.restoreSnapshotId}
              onRestored={onRestored}
            />
          ) : null}
        </div>
      )}
      {!isComplete && !hasBuildMsgs && group.startMsg && (
        <div className="flex items-center gap-2 text-[15px] text-muted-foreground py-1"><Loader2 className="w-4 h-4 animate-spin" /><span>{group.startMsg.message}</span></div>
      )}
    </div>
  );
}

export function ChatPanel({
  messages, isBuilding, prompt, setPrompt, onSend, onRetryPrompt, onStop, stopping = false, runStage = null, reconnecting = false, sending, projectId, projectSecrets,
  runStartedAt = null, v2 = false, runProgress = null, onClearContext,
  attachedFiles, setAttachedFiles,
  onOpenFigma, figmaConnected = false, onDisconnectFigma,
  onOpenGithub, onGithubStatusChange, onGithubPull, githubPulling = false,
  visualEditAvailable = false, visualEditActive = false, visualEditBusy = false, onToggleVisualEdit,
  onRestored,
  activitySlot,
  runActivitySlot,
  filePanelActivitySlot,
}: ChatPanelProps) {
  const t = useT();
  /**
   * The platform's run clock, copied: prefers the server's `startedAt`, keeps a local
   * stamp per project, so the bar resumes at the right time after a reload.
   */
  const { elapsedMs } = useRunClock({ projectId, isRunning: isBuilding, startedAtFromStream: runStartedAt });
  /**
   * ⭐ The run this session watched finish, for the chat's receipt. Only a run that
   * was live while the panel was open produces one — see `useFinishedRun`.
   */
  const finishedRun = useFinishedRun({ projectId, progress: runProgress, isRunning: isBuilding, elapsedMs });
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [uploading, setUploading] = useState(false);
  /**
   * ⚠️ STOPPING IS CONFIRMED, BECAUSE IT IS NOT A PAUSE. The button sits exactly where
   * Send sits, a millimetre from the key people press by reflex, and the run it kills
   * has already been paid for and cannot be resumed — only started again.
   */
  const [confirmingStop, setConfirmingStop] = useState(false);

  // --- Load-on-demand for long conversations ---
  // Rather than rendering every message group (which gets heavy on long chats),
  // we only render the most recent window and let the user load older ones.
  const INITIAL_VISIBLE_GROUPS = 12;
  const LOAD_STEP = 12;
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_GROUPS);

  useEffect(() => { if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight; }, [messages, isBuilding]);
  useEffect(() => { if (textareaRef.current) { textareaRef.current.style.height = "auto"; textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 200) + "px"; } }, [prompt]);

  const hasPendingUpload = attachedFiles.some((file) => file.status === "uploading");
  const handleKeyDown = (e: React.KeyboardEvent) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleSend(); } };
  const handleSend = () => {
    if (uploading || hasPendingUpload || (!prompt.trim() && attachedFiles.length === 0)) return;
    onSend(attachedFiles.length > 0 ? attachedFiles : undefined);
    setAttachedFiles([]);
  };

  const handleTellAiSecretsReady = useCallback((count: number) => {
    const msg = `I have already filled and saved ${count} secret key${count > 1 ? "s" : ""}. Please continue.`;
    setPrompt(msg);
    // Auto-send after a tiny delay so the prompt is set
    setTimeout(() => { onSend(); }, 100);
  }, [setPrompt, onSend]);

  /**
   * ⭐ A FIGMA LINK LANDS IN THE BOX, NOT IN A SEND. The popover hands us either the
   * bare url (when the user has already written something) or a full instruction (when
   * the box is empty) — see `FigmaPromptButton.add()`. Either way it is appended, the
   * user's own words are never rewritten, and the caret goes to the end.
   */
  const appendToPrompt = useCallback((text: string) => {
    const current = prompt;
    const separator = current.length === 0 || /\s$/.test(current) ? "" : " ";
    setPrompt(current + separator + text);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) { el.focus(); const len = el.value.length; el.setSelectionRange(len, len); }
    });
  }, [prompt, setPrompt]);

  /**
   * One path for the picker and the paste, so both behave identically.
   *
   * ⚠️ A FILE THAT DID NOT UPLOAD IS SAID OUT LOUD. Selecting several photos used to
   * attach only the ones that happened to be small: everything over the upload size
   * limit was refused, dropped, and never mentioned, so the chips silently disagreed
   * with what the user picked. Each failure now names its file and its reason.
   */
  const uploadAndAttach = useCallback(async (files: File[]) => {
    if (files.length === 0) return;

    const room = Math.max(0, MAX_ATTACHMENT_COUNT - attachedFiles.length);
    if (room === 0) {
      toast.error(`You can attach up to ${MAX_ATTACHMENT_COUNT} files.`);
      return;
    }
    const selected = files.slice(0, room);
    if (files.length > room) {
      toast.error(`Only ${MAX_ATTACHMENT_COUNT} files can be attached at once.`);
    }

    /**
     * ⭐ TOO BIG IS ANSWERED BEFORE THE UPLOAD, NOT AFTER. The API refuses these anyway,
     * so sending them means seconds of pointless upload before the same answer — and on
     * a phone connection a 20 MB file is a long wait for a refusal.
     */
    const { allowed, tooLarge } = splitBySize(selected);
    if (tooLarge.length === 1) {
      toast.error(t("prompt.attachments.tooLarge", { name: tooLarge[0].name, size: MAX_UPLOAD_MB }), { description: TOO_LARGE_ADVICE });
    } else if (tooLarge.length > 1) {
      toast.error(t("prompt.attachments.tooLargeMany", { count: tooLarge.length, size: MAX_UPLOAD_MB }), { description: TOO_LARGE_ADVICE });
    }
    if (allowed.length === 0) return;

    // Pending chips show progress per file; the send button stays disabled until
    // every one has a server-issued id.
    const pending = allowed.map((file) => ({
      localId: crypto.randomUUID(),
      name: file.name,
      url: "",
      imageDescription: file.name,
      status: "uploading" as const,
    }));
    setAttachedFiles((prev) => [...prev, ...pending]);
    setUploading(true);

    try {
      await uploadFilesToProjectDetailed(projectId, allowed, {
        onResult: (source, result, index) => {
          /**
           * Each upload replaces its OWN chip. The index comes from the same
           * `allowed` array that built `pending`, so two files with the same name
           * cannot both resolve to the first chip and leave a spinner forever.
           */
          const target = pending[index]?.localId;
          if (!target) return;
          setAttachedFiles((prev) => {
            if ("file" in result) {
              return prev.map((file) =>
                file.localId === target ? { ...result.file, localId: target } : file,
              );
            }
            return prev.filter((file) => file.localId !== target);
          });
          if ("file" in result && result.file.status === "error") {
            toast.warning(`${source.name}: ${result.file.error ?? "No readable content was found."}`);
          } else if ("error" in result) {
            toast.error(`${source.name}: ${result.error}`);
          }
        },
      });
    } finally {
      setUploading(false);
    }
  }, [attachedFiles.length, projectId, setAttachedFiles, t]);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    await uploadAndAttach(files);
  };

  /**
   * ⭐ ⌘/Ctrl+V ATTACHES WHAT IS ON THE CLIPBOARD. A screenshot, or a file copied in the
   * file manager, is uploaded and attached instead of being lost.
   *
   * ⚠️ ONLY WHEN THE CLIPBOARD IS NOT REALLY TEXT. `filesFromClipboard` (the platform's,
   * copied) reads BOTH `files` and `items`, and refuses when a meaningful `text/plain`
   * is present — otherwise a Word or Excel paste, which carries its own image payload,
   * would attach a picture of what the user meant to type.
   */
  const handlePaste = useCallback((event: React.ClipboardEvent) => {
    if (isBuilding) return;
    const pasted = filesFromClipboard(event.clipboardData);
    if (!pasted.length) return;
    event.preventDefault();
    void uploadAndAttach(pasted);
  }, [isBuilding, uploadAndAttach]);

  const messageGroups = groupMessages(messages);
  const hiddenCount = Math.max(0, messageGroups.length - visibleCount);
  // Keep original indices as keys so React reuses nodes correctly across loads.
  const visibleGroups = messageGroups
    .map((group, gi) => ({ group, gi }))
    .slice(hiddenCount);

  const handleLoadEarlier = () => {
    const el = scrollRef.current;
    const prevHeight = el ? el.scrollHeight : 0;
    setVisibleCount((c) => c + LOAD_STEP);
    // Preserve the scroll position so the viewport doesn't jump after older
    // groups are prepended.
    requestAnimationFrame(() => {
      if (el) el.scrollTop += el.scrollHeight - prevHeight;
    });
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-white">
      <div ref={scrollRef} className="flex-1 min-h-0 space-y-5 overflow-y-auto px-4 py-5">
        {messages.length === 0 && !isBuilding && (
          <div className="flex h-full flex-col items-center justify-center px-4 text-center">
            <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl border border-[#3385F9]/20 bg-[#F0F7FF] text-[#3385F9]">
              <Bot className="h-5 w-5" />
            </div>
            <p className="mb-1 text-[15px] font-semibold text-[#000812]">{"What do you want to build?"}</p>
            <p className="text-sm text-black/50">{"Describe your idea or request an edit below"}</p>
          </div>
        )}

        {hiddenCount > 0 && (
          <div className="flex justify-center pb-1">
            <button
              onClick={handleLoadEarlier}
              className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.08] bg-[#FAFAFB] px-3 py-1.5 text-xs font-medium text-black/65 transition-colors hover:bg-black/[0.04] hover:text-[#000812]"
            >
              <ChevronUp className="w-3.5 h-3.5" />
              {"Load earlier messages"}
              <span className="text-black/45">· {hiddenCount}</span>
            </button>
          </div>
        )}

        {visibleGroups.map(({ group, gi }) => {
          if (group.type === "build-group") return <BuildGroup key={gi} group={group} projectId={projectId} onTellAi={handleTellAiSecretsReady} projectSecrets={projectSecrets} onRestored={onRestored} />;
          const msg = group.messages[0];
          if (msg.author === "user") {
            return <UserMessage key={gi} text={msg.message} files={msg.inputFiles} />;
          }
          if (msg.messageType === "error") {
            const previousUser = messageGroups
              .slice(0, gi)
              .flatMap((previous) => previous.messages)
              .reverse()
              .find((previous) => previous.author === "user");
            const retryFiles = previousUser?.inputFiles ?? previousUser?.files;
            return (
              <div key={gi} role="alert" className="rounded-xl border border-destructive/25 bg-destructive/5 p-3">
                <div className="flex items-start gap-2 text-sm text-foreground">
                  <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
                  <div className="min-w-0"><FormattedText text={msg.message} /></div>
                </div>
                {previousUser && onRetryPrompt && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-3"
                    disabled={isBuilding || sending}
                    onClick={() => onRetryPrompt(previousUser.message, retryFiles)}
                  >
                    <RotateCcw className="mr-1.5 size-3.5" aria-hidden />
                    Try again
                  </Button>
                )}
              </div>
            );
          }
          // Agent message - NO background
          return (
            <div key={gi} className="max-w-full">
              <FormattedText text={msg.message} />
              {/*
                ⭐ THE RESTORE ACTION ON A STANDALONE EXECUTION MESSAGE. A run that
                starts from an empty conversation writes one "finished" message with
                no build group around it, and the action has to be there too.
              */}
              {msg.restoreSnapshotId ? (
                <RestoreCodeAction
                  className="mt-2"
                  projectId={projectId}
                  snapshotId={msg.restoreSnapshotId}
                  onRestored={onRestored}
                />
              ) : null}
            </div>
          );
        })}

        {(isBuilding || stopping) && (
          <div className="py-2">
            {stopping && (
              <div role="status" className="pb-2 text-xs text-muted-foreground">
                {t("workspace.chat.stopPending")}
              </div>
            )}
            {reconnecting && !stopping && (
              <div role="status" className="pb-2 text-xs text-muted-foreground">
                Reconnecting… generation continues on the server.
              </div>
            )}
            {runStage === "cancelled" && !isBuilding && !stopping && (
              <div role="status" className="pb-2 text-xs text-muted-foreground">
                {t("workspace.chat.stopped")} · completed files were kept.
              </div>
            )}
            {/*
              ⭐ THE LIVE STREAM, NOT A CHECKLIST. Every word and every pill is folded
              from the engine's own `agent/progress` projection — see `ThinkingStream`.
              The old static box advanced on a timer and could claim work the engine had
              not done; this one cannot say anything the backend has not reported.
            */}
            <ThinkingStream
              progress={runProgress}
              isRunning={isBuilding}
              elapsedMs={elapsedMs}
              activitySlot={filePanelActivitySlot}
            />
          </div>
        )}

        {/*
          ⭐ THE RECEIPT. Once the run is over the stream collapses into one line —
          "Worked for 18s • 6 files updated" — which reopens the same pills. It is
          shown only for a run this session watched finish, so a conversation loaded
          from history does not sprout a duration it never measured.
        */}
        {activitySlot}

        {!isBuilding && finishedRun && (
          <GenerationReceipt
            entries={buildFileStream(finishedRun.run.steps, finishedRun.run.files)}
            elapsedMs={finishedRun.elapsedMs}
            failed={finishedRun.run.stage === "failed" || finishedRun.run.stage === "cancelled" || finishedRun.run.stage === "incomplete"}
            className="px-1"
          />
        )}
      </div>

      {/*
        The run-options surface explains the fixed model policy; it does not
        select or serialize a model.
      */}
      {/* ⭐ The attachments, with a real preview for images and a kind plate otherwise. */}
      <AttachmentPreviews
        className="px-3 pb-1"
        compact
        items={attachedFiles.map((f) => ({
          name: f.name,
          url: f.url,
          type: f.mime,
          size: f.size,
          status: f.status,
          error: f.error,
        }))}
        onRemove={(index) => setAttachedFiles((prev) => prev.filter((_, j) => j !== index))}
      />

      {/*
        ⭐ THE COMPOSER REUSES THE HOME PAGE HERO COMPOSER'S DESIGN EXACTLY —
        the `mavly-glass-frame rounded-[30px]` shell, the white `rounded-[22px]`
        inner card with Home's border/hover/focus treatment, Home's textarea
        typography, and Home's circular bordered toolbar buttons and blue build
        button (same oblo icon assets). Only the controls' handlers differ; the
        tool tray, attachments, stop and send behaviour are unchanged.
      */}
      <div className="shrink-0 border-t border-black/[0.05] bg-white px-3 pt-2.5 pb-3">
        <div className="mavly-glass-frame rounded-[30px] p-2 transition-all duration-200">
          <div
            className={`relative rounded-[22px] border bg-white text-left transition-[border-color,box-shadow] duration-200 ${
              "border-black/[0.07] hover:border-black/[0.14] focus-within:border-black/[0.1] focus-within:shadow-[0_0_0_3px_rgba(0,8,18,0.07)]"
            }`}
          >
          <textarea
            data-chat-input
            ref={textareaRef}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={isBuilding ? "Agent is working..." : "Ask anything or describe a change..."}
            className="block min-h-[108px] w-full resize-none border-0 bg-transparent px-5 pb-2 pt-5 text-left text-[15px] leading-relaxed text-[#000812] outline-none placeholder:text-muted-foreground disabled:opacity-60 sm:min-h-[120px] sm:text-base"
            disabled={isBuilding}
            rows={3}
          />
          <div className="flex items-center justify-between gap-3 border-t border-black/[0.05] px-3 py-2.5">
            {/*
              ⭐ THE TOOL TRAY, in the platform's order: attach · Figma · GitHub · edit
              visually. Home composer's circular bordered button treatment, same
              footprint for every button so a connection changing state — a tint, a
              spinner — never reflows the row.
            */}
            <div className="flex min-w-0 items-center gap-1.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <label className="inline-flex size-10 cursor-pointer items-center justify-center rounded-full border border-black/[0.07] bg-black/[0.035] text-foreground/75 shadow-sm transition-[background-color,border-color,box-shadow,transform] duration-150 outline-none hover:border-black/[0.12] hover:bg-black/[0.06] hover:shadow-md focus-visible:ring-2 focus-visible:ring-[var(--brand-blue)]/40 active:scale-95 active:bg-black/[0.08] disabled:pointer-events-none disabled:opacity-40 sm:size-9">
                    <input type="file" multiple className="hidden" onChange={handleFileUpload} accept={ATTACHMENT_ACCEPT} disabled={isBuilding || uploading || hasPendingUpload} />
                    {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Paperclip className="w-4 h-4" />}
                    <span className="sr-only">{t("prompt.attachments.attach")}</span>
                  </label>
                </TooltipTrigger>
                <TooltipContent>{t("prompt.attachments.attach")}</TooltipContent>
              </Tooltip>
              {onOpenFigma && (
                <FigmaPromptButton
                  onAdd={appendToPrompt}
                  hasText={prompt.trim().length > 0}
                  disabled={isBuilding}
                  onConnect={onOpenFigma}
                  connected={figmaConnected}
                  onDisconnect={onDisconnectFigma}
                />
              )}
              {onOpenGithub && (
                <GithubPromptButton
                  projectId={projectId}
                  onOpenModal={onOpenGithub}
                  onStatusChange={onGithubStatusChange}
                  onPull={onGithubPull}
                  pulling={githubPulling}
                  disabled={isBuilding}
                />
              )}
              {/* Fixed model-policy notice and run-level workspace actions. */}
              <RunOptionsMenu disabled={isBuilding} onClearContext={onClearContext} clearContextDisabled={isBuilding} />
              {visualEditAvailable && onToggleVisualEdit && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      disabled={visualEditBusy}
                      aria-pressed={visualEditActive}
                      onClick={onToggleVisualEdit}
                      className={cn(
                        "inline-flex size-10 shrink-0 items-center justify-center rounded-full border transition-[background-color,border-color,box-shadow,transform] duration-150 outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-blue)]/40 active:scale-95 disabled:pointer-events-none disabled:opacity-40 sm:size-9",
                        visualEditActive
                          ? "border-[var(--brand-blue)]/30 bg-[var(--brand-blue)]/10 text-[var(--brand-blue)] ring-1 ring-[var(--brand-blue)]/25"
                          : "border-black/[0.07] bg-black/[0.035] text-foreground/75 shadow-sm hover:border-black/[0.12] hover:bg-black/[0.06] hover:text-foreground hover:shadow-md active:bg-black/[0.08]",
                      )}
                    >
                      <PencilIcon className="size-4" />
                      <span className="sr-only">{t(visualEditActive ? "workspace.visualEditor.close" : "workspace.visualEditor.open")}</span>
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{t(visualEditActive ? "workspace.visualEditor.close" : "workspace.visualEditor.open")}</TooltipContent>
                </Tooltip>
              )}
            </div>
            {isBuilding || stopping ? (
              <button
                onClick={() => { if (!stopping) setConfirmingStop(true); }}
                disabled={stopping}
                aria-label={stopping ? t("workspace.chat.stopPending") : t("workspace.chat.stop")}
                title={stopping ? t("workspace.chat.stopPending") : t("workspace.chat.stop")}
                className="inline-flex size-10 shrink-0 items-center justify-center rounded-full border border-red-500/25 bg-red-500/10 text-red-600 ring-1 ring-red-500/25 transition-[background-color,border-color,box-shadow,transform] duration-150 outline-none hover:bg-red-500/15 focus-visible:ring-2 focus-visible:ring-red-500/40 active:scale-95 disabled:pointer-events-none disabled:opacity-60 sm:size-9"
              >
                {stopping ? <Loader2 className="w-4 h-4 animate-spin" /> : <Square className="w-3.5 h-3.5" />}
              </button>
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    onClick={handleSend}
                    disabled={uploading || hasPendingUpload || (!prompt.trim() && attachedFiles.length === 0) || sending}
                    aria-label={t("workspace.chat.send")}
                    className="inline-flex size-10 shrink-0 items-center justify-center rounded-full border border-[var(--brand-blue)] bg-[var(--brand-blue)] text-white shadow-[0_4px_14px_rgba(51,133,249,0.34)] transition-[background-color,border-color,box-shadow,transform] duration-150 outline-none hover:border-[var(--brand-blue-hover)] hover:bg-[var(--brand-blue-hover)] hover:shadow-[0_6px_18px_rgba(51,133,249,0.4)] focus-visible:ring-2 focus-visible:ring-[var(--brand-blue)] focus-visible:ring-offset-2 active:scale-[0.97] disabled:cursor-not-allowed disabled:bg-[var(--brand-blue)] disabled:opacity-40 disabled:shadow-none sm:size-9"
                  >
                    {sending ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      /* Home composer's exact supplied asset, tinted white for the blue button. */
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        src="/assets/icons/oblo2.svg"
                        alt=""
                        aria-hidden="true"
                        width={18}
                        height={18}
                        className="h-[18px] w-[18px] brightness-0 invert"
                      />
                    )}
                  </button>
                </TooltipTrigger>
                <TooltipContent>Send</TooltipContent>
              </Tooltip>
            )}
          </div>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmingStop}
        onOpenChange={setConfirmingStop}
        tone="danger"
        title={t("workspace.chat.stopConfirmTitle")}
        description={t("workspace.chat.stopConfirmBody")}
        confirmLabel={stopping ? t("workspace.chat.stopPending") : t("workspace.chat.stopConfirmAction")}
        confirmDisabled={stopping}
        /* "Cancel" next to "Stop" is two words for the same thing. */
        cancelLabel={t("workspace.chat.stopConfirmKeep")}
        /*
          ⚠️ NO TYPED PHRASE. Deleting a project asks you to type its name because it
          destroys work irreversibly; this loses the rest of one run, and someone whose
          build has gone off the rails needs to be able to stop it in two clicks.
        */
        onConfirm={onStop}
      />
    </div>
  );
}
