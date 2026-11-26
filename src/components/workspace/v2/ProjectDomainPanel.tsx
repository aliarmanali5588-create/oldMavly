"use client";

import * as React from "react";
import {
    CheckCircle2Icon,
    ExternalLinkIcon,
    GlobeIcon,
    InfoIcon,
    LoaderIcon,
    RefreshCwIcon,
    TriangleAlertIcon,
} from "lucide-react";

import { ConfirmDialog, CopyButton, Modal, StatusPill } from "@/components/primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/i18n";
import { toast } from "@/lib/toast";
import {
    CUSTOMER_DOMAINS_PER_PROJECT,
    hostnameRejectionMessage,
    normalizeCustomerHostname,
} from "@/lib/hosting/customer-hosting/hostnames";
import type { CustomerDomainView } from "@/lib/hosting/customer-hosting/customer-domains";
import type { VcaasProject } from "@/lib/vcaas-types";

/**
 * ═══ CUSTOM DOMAINS — REAL BACKEND STATE ════════════════════════════════════
 *
 * Every row here is a hostname Mavly attached to THIS project's own Railway
 * service. Nothing is inferred:
 *
 *   · `ownership` is the customer's Mavly TXT proof, checked server-side;
 *   · `dnsValid` / `certificateIssued` are Railway's own answers;
 *   · `readiness === "live"` additionally required Mavly's HTTPS probe.
 *
 * ⚠️ MAVLY CANNOT EDIT THE CUSTOMER'S ZONE. The records below are instructions for
 * the customer's DNS provider; this panel never claims Mavly created them.
 *
 * ⚠️ APEX DOMAINS. A CNAME is illegal at a zone apex. The panel says so and
 * offers `www` as the served hostname; connecting the apex itself needs the
 * provider's ALIAS/flattening support.
 */

const POLL_INTERVAL_MS = 20_000;

interface DomainsResponse {
    ok: boolean;
    error: string | null;
    code: string;
    data: { domains: CustomerDomainView[]; limit?: number } | null;
}

function readinessTone(readiness: string): "success" | "warning" | "danger" | "neutral" {
    if (readiness === "live") return "success";
    if (readiness === "failed") return "danger";
    if (readiness === "pending") return "neutral";
    return "warning";
}

function readinessLabel(readiness: string): string {
    switch (readiness) {
        case "live":
            return "Live";
        case "failed":
            return "Failed";
        case "verified":
            return "Waiting for DNS / certificate";
        case "removing":
            return "Removing";
        default:
            return "Ownership not verified";
    }
}

export function ProjectDomainPanel({
    project,
    open = true,
    onChanged = () => {},
    onOpenChange = () => {},
}: {
    project: VcaasProject;
    onChanged?: () => void;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
}) {
    const t = useT();
    const projectId = project.projectId;
    const liveHost = project.productionProjectUrl?.trim() ?? "";
    const deployment = project.deployment;

    const [domains, setDomains] = React.useState<CustomerDomainView[]>([]);
    const [limit, setLimit] = React.useState(CUSTOMER_DOMAINS_PER_PROJECT);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [hostname, setHostname] = React.useState("");
    const [busy, setBusy] = React.useState<string | null>(null);
    const [removing, setRemoving] = React.useState<string | null>(null);

    const mounted = React.useRef(true);
    React.useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    const load = React.useCallback(async () => {
        setLoading(true);
        try {
            const response = await fetch(
                `/api/customer-domains?projectId=${encodeURIComponent(projectId)}`,
                { cache: "no-store", redirect: "error" },
            );
            const payload = (await response.json().catch(() => null)) as DomainsResponse | null;
            if (!mounted.current) return;
            if (!response.ok || !payload?.ok || !payload.data) {
                setError(payload?.error ?? "Could not load custom domains.");
                return;
            }
            setError(null);
            setDomains(payload.data.domains);
            if (payload.data.limit) setLimit(payload.data.limit);
        } catch {
            if (mounted.current) setError("Could not load custom domains.");
        } finally {
            if (mounted.current) setLoading(false);
        }
    }, [projectId]);

    React.useEffect(() => {
        if (open) void load();
    }, [open, load]);

    /** Poll only while something is still moving; a live or empty list costs nothing. */
    const settling = domains.some((entry) => entry.readiness !== "live" && entry.readiness !== "failed");
    React.useEffect(() => {
        if (!open || !settling) return;
        const timer = setInterval(() => {
            if (document.hidden) return;
            void load();
        }, POLL_INTERVAL_MS);
        return () => clearInterval(timer);
    }, [open, settling, load]);

    async function act(action: "verify" | "refresh" | "remove", value: string) {
        setBusy(value);
        try {
            const response = await fetch("/api/customer-domains", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ action, projectId, hostname: value }),
                cache: "no-store",
                redirect: "error",
            });
            const payload = (await response.json().catch(() => null)) as
                | { ok?: boolean; error?: string | null }
                | null;
            if (!response.ok || payload?.ok !== true) {
                toast.error(
                    action === "remove" ? "Could not remove the domain" : "Could not check the domain",
                    { description: payload?.error ?? undefined },
                );
                return false;
            }
            toast.success(action === "remove" ? "Domain removed" : "Domain status refreshed");
            await load();
            onChanged();
            return true;
        } catch {
            toast.error("The request could not be completed.");
            return false;
        } finally {
            if (mounted.current) setBusy(null);
        }
    }

    const normalized = normalizeCustomerHostname(hostname);
    const hostnameValid = hostname.trim().length === 0 ? null : normalized.ok;

    async function handleAttach(event: React.FormEvent) {
        event.preventDefault();
        if (normalized.ok === false) {
            toast.error(hostnameRejectionMessage(normalized.reason));
            return;
        }
        setBusy("attach");
        try {
            const response = await fetch("/api/customer-domains", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    action: "register",
                    projectId,
                    hostname: normalized.hostname,
                }),
                cache: "no-store",
                redirect: "error",
            });
            const payload = (await response.json().catch(() => null)) as
                | { ok?: boolean; error?: string | null }
                | null;
            if (!response.ok || payload?.ok !== true) {
                toast.error("The domain could not be connected", {
                    description: payload?.error ?? undefined,
                });
                return;
            }
            setHostname("");
            toast.success("Domain attached", {
                description: "Add the listed records at your DNS provider, then verify ownership.",
            });
            await load();
            onChanged();
        } finally {
            if (mounted.current) setBusy(null);
        }
    }

    return (
        <Modal
            open={open}
            onOpenChange={onOpenChange}
            size="lg"
            title={t("engineV2.address.title")}
            description="Connect your own domain. Mavly attaches it to this project's Railway service; you add the DNS records at your provider."
        >
            <div className="space-y-5">
                <section className="border-[var(--clay-line)] bg-card space-y-2 rounded-xl border p-4 shadow-[var(--clay-elev-1)]">
                    <div className="flex flex-wrap items-center gap-2">
                        <GlobeIcon className="text-muted-foreground size-4" aria-hidden />
                        <span className="text-sm font-medium">Mavly address</span>
                        {deployment ? (
                            <StatusPill
                                tone={
                                    deployment.status === "success"
                                        ? "success"
                                        : deployment.status === "error"
                                          ? "danger"
                                          : "warning"
                                }
                            >
                                {deployment.status}
                            </StatusPill>
                        ) : null}
                    </div>
                    {liveHost ? (
                        <p className="flex items-center gap-1.5 font-mono text-sm" data-testid="mavly-address">
                            <CheckCircle2Icon className="text-success size-4" aria-hidden />
                            {liveHost}
                        </p>
                    ) : (
                        <p className="text-muted-foreground text-sm">
                            Publish this project to get a permanent mavly.xyz address.
                        </p>
                    )}
                    {project.lastDeployError ? (
                        <p className="text-destructive text-xs">
                            {project.lastDeployError.title}: {project.lastDeployError.message}
                        </p>
                    ) : null}
                </section>

                <section className="border-[var(--clay-line)] space-y-3 border-t pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-medium">Custom domains</h3>
                        <span className="text-muted-foreground text-xs">
                            {domains.length} of {limit}
                        </span>
                    </div>

                    {error ? (
                        <p className="border-destructive/30 bg-destructive/10 text-destructive rounded-lg border p-3 text-xs">
                            {error}
                        </p>
                    ) : null}

                    {loading && domains.length === 0 ? (
                        <p className="text-muted-foreground flex items-center gap-2 text-xs">
                            <LoaderIcon className="size-3.5 animate-spin" aria-hidden />
                            Loading domains…
                        </p>
                    ) : null}

                    {domains.length === 0 && !loading ? (
                        <p className="text-muted-foreground text-xs leading-relaxed">
                            No custom domain is connected yet.
                        </p>
                    ) : null}

                    <ul className="space-y-3">
                        {domains.map((domain) => (
                            <li
                                key={domain.hostname}
                                className="border-[var(--clay-line)] space-y-3 rounded-xl border p-3"
                            >
                                <div className="flex flex-wrap items-center gap-2">
                                    <code className="min-w-0 flex-1 truncate font-mono text-sm">
                                        {domain.hostname}
                                    </code>
                                    <StatusPill tone={readinessTone(domain.readiness)} dot>
                                        {readinessLabel(domain.readiness)}
                                    </StatusPill>
                                    {domain.readiness === "live" ? (
                                        <Button variant="ghost" size="icon" className="size-7" asChild>
                                            <a
                                                href={`https://${domain.hostname}`}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                aria-label="Open the live site"
                                            >
                                                <ExternalLinkIcon className="size-3.5" aria-hidden />
                                            </a>
                                        </Button>
                                    ) : null}
                                </div>

                                {domain.failure ? (
                                    <p className="border-destructive/30 bg-destructive/10 text-destructive flex items-start gap-1.5 rounded-lg border p-2.5 text-xs">
                                        <TriangleAlertIcon className="mt-px size-3.5 shrink-0" aria-hidden />
                                        {domain.failure.message}
                                    </p>
                                ) : null}

                                {domain.ownership === "pending" ? (
                                    <p className="bg-warning-subtle text-warning-subtle-foreground flex items-start gap-1.5 rounded-lg p-2.5 text-xs">
                                        <InfoIcon className="mt-px size-3.5 shrink-0" aria-hidden />
                                        Add the verification TXT record, then choose “Verify ownership”.
                                    </p>
                                ) : null}

                                <div className="space-y-1.5">
                                    <p className="text-muted-foreground text-xs">
                                        Add these records at your DNS provider:
                                    </p>
                                    <ul className="border-[var(--clay-line)] divide-[var(--clay-line)] divide-y rounded-lg border">
                                        {domain.instructions.map((record) => (
                                            <li
                                                key={`${record.type}-${record.name}-${record.value}`}
                                                className="grid gap-1.5 p-3 text-xs sm:grid-cols-[4.5rem_1fr]"
                                            >
                                                <span className="bg-[var(--clay-sunken)] h-fit w-fit rounded-md px-1.5 py-0.5 font-mono font-medium">
                                                    {record.type}
                                                </span>
                                                <dl className="min-w-0 space-y-1.5">
                                                    <div className="flex items-start gap-2">
                                                        <dt className="text-muted-foreground w-12 shrink-0 pt-0.5">Name</dt>
                                                        <dd className="flex min-w-0 flex-1 items-start gap-1">
                                                            <code className="min-w-0 flex-1 break-all font-mono">
                                                                {record.name}
                                                            </code>
                                                            <CopyButton value={record.name} />
                                                        </dd>
                                                    </div>
                                                    <div className="flex items-start gap-2">
                                                        <dt className="text-muted-foreground w-12 shrink-0 pt-0.5">Value</dt>
                                                        <dd className="flex min-w-0 flex-1 items-start gap-1">
                                                            <code className="min-w-0 flex-1 break-all font-mono">
                                                                {record.value}
                                                            </code>
                                                            <CopyButton value={record.value} />
                                                        </dd>
                                                    </div>
                                                </dl>
                                            </li>
                                        ))}
                                    </ul>
                                    {domain.isApex ? (
                                        <p className="bg-[var(--clay-sunken)] flex items-start gap-1.5 rounded-lg p-2.5 text-xs">
                                            <InfoIcon className="text-primary mt-px size-3.5 shrink-0" aria-hidden />
                                            <span>
                                                This is a bare domain. DNS does not allow a CNAME at the apex — use
                                                your provider's ALIAS/flattening feature, or connect
                                                <span className="font-mono"> www.{domain.hostname}</span> instead.
                                            </span>
                                        </p>
                                    ) : null}
                                </div>

                                <div className="flex flex-wrap gap-2">
                                    {domain.ownership === "pending" ? (
                                        <Button
                                            size="sm"
                                            className="h-7 text-xs"
                                            disabled={busy === domain.hostname}
                                            onClick={() => void act("verify", domain.hostname)}
                                        >
                                            {busy === domain.hostname ? (
                                                <LoaderIcon className="size-3.5 animate-spin" aria-hidden />
                                            ) : (
                                                <CheckCircle2Icon className="size-3.5" aria-hidden />
                                            )}
                                            Verify ownership
                                        </Button>
                                    ) : (
                                        <Button
                                            variant="outline"
                                            size="sm"
                                            className="h-7 text-xs"
                                            disabled={busy === domain.hostname}
                                            onClick={() => void act("refresh", domain.hostname)}
                                        >
                                            <RefreshCwIcon className="size-3.5" aria-hidden />
                                            Check status
                                        </Button>
                                    )}
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        className="text-destructive h-7 text-xs"
                                        disabled={busy === domain.hostname}
                                        onClick={() => setRemoving(domain.hostname)}
                                    >
                                        Remove
                                    </Button>
                                </div>

                                {domain.lastCheckedAt ? (
                                    <p className="text-muted-foreground text-2xs">
                                        Last checked {new Date(domain.lastCheckedAt).toLocaleString()}
                                    </p>
                                ) : null}
                            </li>
                        ))}
                    </ul>

                    <form onSubmit={handleAttach} className="space-y-2">
                        <Label htmlFor="custom-domain-hostname" className="text-xs">
                            Connect a domain you own
                        </Label>
                        <div className="flex flex-wrap gap-2">
                            <Input
                                id="custom-domain-hostname"
                                value={hostname}
                                onChange={(event) => setHostname(event.target.value)}
                                placeholder="app.example.com"
                                autoComplete="off"
                                spellCheck={false}
                                aria-invalid={hostnameValid === false}
                                className="h-8 min-w-0 flex-1 font-mono text-xs"
                                disabled={domains.length >= limit}
                            />
                            <Button
                                type="submit"
                                size="sm"
                                disabled={
                                    hostnameValid !== true ||
                                    domains.length >= limit ||
                                    busy === "attach"
                                }
                            >
                                {busy === "attach" ? (
                                    <LoaderIcon className="size-3.5 animate-spin" aria-hidden />
                                ) : null}
                                Connect
                            </Button>
                        </div>
                        {normalized.ok === false && hostname.trim().length > 0 ? (
                            <p className="text-destructive text-xs">
                                {hostnameRejectionMessage(normalized.reason)}
                            </p>
                        ) : (
                            <p className="text-muted-foreground text-xs leading-relaxed">
                                Mavly attaches the hostname to your Railway service and shows the records
                                to add. Your DNS provider is yours to edit; Mavly cannot change it for you.
                            </p>
                        )}
                        {domains.length >= limit ? (
                            <p className="text-warning-subtle-foreground text-xs">
                                This project already has the maximum number of custom domains.
                            </p>
                        ) : null}
                    </form>
                </section>
            </div>

            <ConfirmDialog
                open={removing !== null}
                onOpenChange={(next) => {
                    if (!next) setRemoving(null);
                }}
                tone="danger"
                title={`Remove ${removing ?? ""}?`}
                description="The hostname is detached from your Railway service. Your DNS records are yours to keep or remove."
                confirmLabel="Remove domain"
                onConfirm={async () => {
                    const target = removing;
                    if (!target) return;
                    const ok = await act("remove", target);
                    if (ok) setRemoving(null);
                }}
            />
        </Modal>
    );
}
