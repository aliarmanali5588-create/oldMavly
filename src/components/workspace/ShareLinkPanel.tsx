"use client";

import * as React from "react";
import { CheckIcon, ClockIcon, ExternalLinkIcon, LinkIcon, LoaderIcon, TriangleAlertIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/primitives";
import { cn } from "@/lib/utils";
import type { ShareLink } from "@/lib/vcaas-types";

/**
 * ═══ A REAL URL ON DAY ONE, WITHOUT A HOSTING PROVIDER ══════════════════════
 *
 * The product promise is "build it and publish it". Full hosting needs a provider,
 * a domain, DNS and TLS; a share link needs none of that. It is a signed, expiring
 * URL served by Mavly that renders the project's preview document, and it is the
 * honest minimum a user can send to a client today.
 *
 * ── WHAT THIS COMPONENT REFUSES TO DO ───────────────────────────────────────
 *
 * ⚠️ IT NEVER SAYS "LIVE". The backend labels the link `kind: "preview"` and this
 * UI repeats that word. A share link is not a deployment: it expires, it is served
 * from Mavly's own origin, and it is not the user's domain. Calling it live would
 * be the exact overstatement that makes a product untrustworthy the first time a
 * client notices the URL is not theirs.
 *
 * ⚠️ IT NEVER MINTS SILENTLY. The link is created on an explicit click, because
 * minting is a server write and an expiring URL should not appear in a user's
 * clipboard because a panel happened to render.
 */

export interface ShareLinkPanelProps {
    projectId: string;
    /** Called with the API path; the page owns the fetch and its error envelope. */
    onMint: () => Promise<ShareLink>;
    /** A project with no generated page cannot be shared yet. */
    disabled?: boolean;
    disabledReason?: string | null;
    className?: string;
}

type PanelState =
    | { kind: "idle" }
    | { kind: "minting" }
    | { kind: "ready"; link: ShareLink }
    | { kind: "error"; message: string };

export function ShareLinkPanel({
    projectId,
    onMint,
    disabled = false,
    disabledReason = null,
    className,
}: ShareLinkPanelProps) {
    const [state, setState] = React.useState<PanelState>({ kind: "idle" });

    /**
     * ⚠️ THE PROJECT MAY CHANGE UNDER THIS PANEL. A link minted for project A must
     * never be shown for project B, so the state is reset when the id changes.
     */
    React.useEffect(() => {
        setState({ kind: "idle" });
    }, [projectId]);

    const mint = React.useCallback(async () => {
        setState({ kind: "minting" });
        try {
            const link = await onMint();
            setState({ kind: "ready", link });
        } catch (error) {
            setState({
                kind: "error",
                message:
                    error instanceof Error && error.message
                        ? error.message
                        : "The share link could not be created.",
            });
        }
    }, [onMint]);

    const expiry = state.kind === "ready" ? formatExpiry(state.link.expiresAt) : null;

    return (
        <div className={cn("rounded-lg border border-border bg-surface p-4", className)}>
            <div className="flex items-start gap-3">
                <LinkIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-foreground">Share a preview link</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                        A private link to this site&apos;s preview, served by Mavly. Anyone with the
                        link can open it until it expires. This is not a deployment and does not use
                        your own domain.
                    </p>

                    {state.kind === "ready" ? (
                        <div className="mt-3 space-y-2">
                            <div className="flex items-center gap-2">
                                <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground">
                                    {state.link.url}
                                </code>
                                <CopyButton value={state.link.url} />
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    aria-label="Open the shared preview"
                                    onClick={() => window.open(state.link.url, "_blank", "noopener,noreferrer")}
                                >
                                    <ExternalLinkIcon className="size-4" aria-hidden />
                                </Button>
                            </div>
                            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                <ClockIcon className="size-3.5 shrink-0" aria-hidden />
                                {expiry}
                            </p>
                        </div>
                    ) : null}

                    {state.kind === "error" ? (
                        <p className="mt-3 flex items-start gap-1.5 text-xs text-destructive">
                            <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                            {state.message}
                        </p>
                    ) : null}

                    <div className="mt-3 flex items-center gap-2">
                        <Button
                            variant="outline"
                            size="sm"
                            disabled={disabled || state.kind === "minting"}
                            onClick={() => void mint()}
                        >
                            {state.kind === "minting" ? (
                                <LoaderIcon className="size-4 animate-spin" aria-hidden />
                            ) : state.kind === "ready" ? (
                                <CheckIcon className="size-4" aria-hidden />
                            ) : (
                                <LinkIcon className="size-4" aria-hidden />
                            )}
                            {state.kind === "ready" ? "Create a new link" : "Create share link"}
                        </Button>
                    </div>

                    {disabled && disabledReason ? (
                        <p className="mt-2 text-xs text-muted-foreground">{disabledReason}</p>
                    ) : null}
                </div>
            </div>
        </div>
    );
}

/**
 * The expiry, in words.
 *
 * ⚠️ AN UNPARSEABLE DATE SAYS SO. Rendering "Invalid Date" in a product UI is
 * worse than admitting the value is missing.
 */
function formatExpiry(iso: string): string {
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) return "This link has an unknown expiry.";
    const minutes = Math.round((at - Date.now()) / 60_000);
    if (minutes <= 0) return "This link has expired. Create a new one.";
    if (minutes < 60) return `Expires in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `Expires in ${hours} hour${hours === 1 ? "" : "s"}.`;
    const days = Math.round(hours / 24);
    return `Expires in ${days} day${days === 1 ? "" : "s"}.`;
}
