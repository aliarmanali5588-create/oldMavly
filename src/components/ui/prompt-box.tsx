"use client"

import * as React from "react"
import { Loader2, Mic, Plus, Square } from "lucide-react"

import { cn } from "@/lib/utils"
import { Button } from "./button"
import { IconButton, SendButton } from "./icon-button"

export interface PromptBoxProps {
  /** Visual variant: only tool list, width and min-height differ. */
  variant?: "home" | "workspace" | "dashboard"
  value: string
  onValueChange: (value: string) => void
  /** Submit on Enter / send click. Shift+Enter inserts a newline. */
  onSubmit: () => void
  canSubmit: boolean
  loading?: boolean
  disabled?: boolean
  error?: boolean
  placeholder: string
  ariaLabel?: string
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>
  minRows?: number
  /** Custom nodes rendered in the left tool tray (Figma, GitHub, 3D chip…). */
  leftTools?: React.ReactNode
  /** Custom nodes rendered on the right before the send/stop button. */
  rightTools?: React.ReactNode
  /** Absolutely-positioned overlay (add menu) rendered inside the card. */
  overlay?: React.ReactNode
  /** The Add (＋) trigger. Provide the handler; the menu comes via `overlay`. */
  onAdd?: () => void
  addOpen?: boolean
  /** Extra classes for the Add trigger (e.g. size overrides). */
  addTriggerClassName?: string
  /** Speech-to-text. */
  mic?: { show: boolean; listening?: boolean; onToggle?: () => void }
  /** While building, a Stop button replaces the send button. */
  stop?: { onRequest: () => void; pending?: boolean }
  /** True while a run is in flight: textarea/tools disabled, stop button active. */
  building?: boolean
  /** Extra row under the bar (credits hint, shortcut hint…). */
  footerSlot?: React.ReactNode
  /** Compact toolbar (36px controls) — dashboard/mobile density. */
  compact?: boolean
  textareaId?: string
  textareaProps?: React.ComponentProps<"textarea">
  maxWidthClassName?: string
}

const MIN_HEIGHT: Record<NonNullable<PromptBoxProps["variant"]>, string> = {
  home: "min-h-[108px] sm:min-h-[120px]",
  workspace: "min-h-[108px] sm:min-h-[120px]",
  dashboard: "min-h-[96px]",
}

/**
 * THE chat input. One component, one shell (glass 28), one card (20),
 * one toolbar. Used by the home hero, the workspace ChatPanel and the
 * dashboard conversation composer. Same DOM and classes in all variants;
 * only the tool list, width and min-height differ.
 */
export function PromptBox({
  variant = "home",
  value,
  onValueChange,
  onSubmit,
  canSubmit,
  loading = false,
  disabled = false,
  error = false,
  placeholder,
  ariaLabel,
  textareaRef,
  minRows = 3,
  leftTools,
  rightTools,
  overlay,
  onAdd,
  addOpen = false,
  addTriggerClassName,
  mic,
  stop,
  building = false,
  footerSlot,
  compact = false,
  textareaId,
  textareaProps,
  maxWidthClassName,
}: PromptBoxProps) {
  const localRef = React.useRef<HTMLTextAreaElement>(null)
  const ref = textareaRef ?? localRef

  // Autosize: min from the variant, max 320px.
  React.useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`
  }, [value, ref])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (canSubmit && !loading && !disabled) onSubmit()
    }
  }

  const busy = loading || disabled
  const locked = busy || building

  return (
    <div className={cn("ui-prompt w-full", maxWidthClassName)}>
      <div className={cn("ui-prompt__card", error && "ui-prompt__error")}>
        <div className="relative">
          <textarea
            {...(textareaId ? { id: textareaId } : {})}
            {...textareaProps}
            ref={ref}
            data-chat-input
            value={value}
            onChange={(event) => onValueChange(event.target.value)}
            onKeyDown={handleKeyDown}
            disabled={locked}
            rows={minRows}
            placeholder={placeholder}
            aria-label={ariaLabel ?? placeholder}
            className={cn(
              "block w-full resize-none bg-transparent px-6 pb-2 pt-5 text-left text-[15px] leading-relaxed text-[var(--ink)] outline-none placeholder:text-[#A9A4A2] disabled:opacity-60 sm:text-base",
              MIN_HEIGHT[variant]
            )}
          />
          {overlay}
        </div>

        <div className="ui-prompt__bar">
          <div className="flex min-w-0 items-center gap-1.5">
            {onAdd ? (
              <IconButton
                aria-label="Add to prompt"
                icon={Plus}
                tooltip="Add"
                variant="secondary"
                size={compact ? "icon-sm" : "icon"}
                onClick={onAdd}
                aria-haspopup="menu"
                aria-expanded={addOpen}
                data-add-trigger="true"
                disabled={locked}
                className={addTriggerClassName}
              />
            ) : null}
            {leftTools}
          </div>

          <span className="sp" />

          <div className="flex shrink-0 items-center gap-1.5">
            {rightTools}
            {mic?.show ? (
              <IconButton
                aria-label={mic.listening ? "Stop dictation" : "Speech to text"}
                tooltip={mic.listening ? "Stop listening" : "Speech to text"}
                icon={Mic}
                variant={mic.listening ? "soft" : "secondary"}
                size={compact ? "icon-sm" : "icon"}
                onClick={mic.onToggle}
                aria-pressed={Boolean(mic.listening)}
                disabled={locked}
                className={mic.listening ? "text-[var(--accent)]" : undefined}
              />
            ) : null}
            {stop ? (
              <Button
                aria-label={stop.pending ? "Stopping" : "Stop"}
                variant="secondary"
                size={compact ? "icon-sm" : "icon"}
                className="ui-icon border-[var(--err)]/25 bg-[var(--err)]/10 text-[var(--err)]"
                onClick={stop.onRequest}
                disabled={stop.pending}
              >
                {stop.pending ? <Loader2 className="size-5 animate-spin" /> : <Square className="size-4" strokeWidth={1.75} />}
              </Button>
            ) : (
              <SendButton
                aria-label={variant === "home" ? "Build website" : "Send"}
                onClick={onSubmit}
                disabled={!canSubmit || locked}
                loading={loading}
                className={compact ? "!h-9 !w-9" : "!h-10 !w-10"}
              />
            )}
          </div>
        </div>

        {footerSlot}
      </div>
    </div>
  )
}
