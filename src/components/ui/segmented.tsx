"use client"

import * as React from "react"

import { cn } from "@/lib/utils"

export interface SegmentedOption {
  value: string
  label: React.ReactNode
}

export interface SegmentedProps {
  options: SegmentedOption[]
  value: string
  onChange: (value: string) => void
  "aria-label"?: string
  className?: string
  id?: string
}

/**
 * Segmented control with a SLIDING white thumb (Preview | Dashboard,
 * Monthly | Yearly, view switchers). Keyboard: arrow keys move between
 * options, role="tablist" semantics.
 */
export function Segmented({ options, value, onChange, className, id, ...rest }: SegmentedProps) {
  const listRef = React.useRef<HTMLDivElement>(null)
  const [thumb, setThumb] = React.useState({ x: 0, w: 0 })

  const measure = React.useCallback(() => {
    const list = listRef.current
    if (!list) return
    const active = list.querySelector<HTMLElement>('[data-seg-active="true"]')
    if (!active) return
    setThumb({ x: active.offsetLeft, w: active.offsetWidth })
  }, [])

  React.useEffect(() => {
    measure()
  }, [measure, value, options])

  React.useEffect(() => {
    const list = listRef.current
    if (!list || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(measure)
    ro.observe(list)
    options.forEach((_, i) => {
      const el = list.querySelector<HTMLElement>(`[data-seg-index="${i}"]`)
      if (el) ro.observe(el)
    })
    return () => ro.disconnect()
  }, [measure, options])

  const handleKeyDown = (event: React.KeyboardEvent) => {
    const currentIndex = options.findIndex((o) => o.value === value)
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      const next = options[(currentIndex + 1) % options.length]
      onChange(next.value)
      event.preventDefault()
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      const prev = options[(currentIndex - 1 + options.length) % options.length]
      onChange(prev.value)
      event.preventDefault()
    }
  }

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={rest["aria-label"]}
      id={id}
      onKeyDown={handleKeyDown}
      className={cn("ui-seg", className)}
    >
      <span className="ui-seg__thumb" style={{ transform: `translateX(${thumb.x - 4}px)`, width: thumb.w }} aria-hidden="true" />
      {options.map((option, index) => (
        <button
          key={option.value}
          type="button"
          role="tab"
          data-seg-index={index}
          data-seg-active={option.value === value ? "true" : "false"}
          aria-selected={option.value === value}
          tabIndex={option.value === value ? 0 : -1}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
