"use client";

import * as React from "react";
import {
    ArrowRightIcon,
    CheckIcon,
    ClockIcon,
    CoinsIcon,
    ExternalLinkIcon,
    GlobeIcon,
    LinkIcon,
    LoaderIcon,
    RocketIcon,
    RotateCcwIcon,
    TriangleAlertIcon,
} from "lucide-react";
import { ConfirmDialog, CopyButton, Modal, StatusPill } from "@/components/primitives";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { engineOf, getPublishedHost } from "@/lib/project-status";
import { usePrice } from "@/components/credits/CreditsProvider";
import { cn } from "@/lib/utils";
import type { DeploymentStatus, VcaasProject } from "@/lib/vcaas-types";

/**
 * ═══ THE PUBLISH DIALOG ═════════════════════════════════════════════════════
 *
 * Publishing is the moment a private sandbox becomes something the world can
 * reach. This is where the user sees, in one place: whether they are already
 * live, at what address, what it costs, how long it takes, and what a custom
 * domain would change.
 *
 * ── WHY THIS IS A DIALOG AND NOT THE POPOVER IT WAS ─────────────────────────
 *
 * The old version was a 320px popover with `p-0` on the container and `p-3`
 * inside it, which produced the specific cramped look this rewrite exists to fix:
 * a 12px gutter around a URL, a button and three lines of fine print, all at 11px,
 * with the live address squeezed into ~200px and truncated. It also inherited the
 * popover's behaviour — it closed on any outside click, so reading the domain
 * notice and glancing at the preview dismissed it.
 *
 * A dialog is the right container for a decision that spends a credit and changes
 * who can see your work: it holds still, it has room, and its footer gives the
 * primary action somewhere to live that is not the middle of the content.
 *
 * ── WHAT THE CONTENT ACTUALLY SAYS NOW ──────────────────────────────────────
 *
 *   · **The address, once, at a readable size**, with copy and open beside it —
 *     not a truncated `<code>` inside a tinted box.
 *   · **What publishing does**, in three lines that answer the three questions
 *     people ask before clicking: what happens, how long, what it costs. The cost
 *     was previously a comment in this file and appeared nowhere on screen.
 *   · **The custom domain** as a row that reads as a setting, with its status,
 *     rather than a second button competing with the primary action.
 *
 * ⚠️ Deploying costs 1 credit (`VCAAS_CREDIT_COSTS.CREATE_DEPLOYMENT`), stated
 * next to the button that spends it.
 *
 * ⚠️ PHASE 10 HOOK — custom domains are a PAID feature. The row is tagged
 * `data-phase="10-paid-domain"` and is deliberately visible and enabled for free
 * accounts: a free user must SEE the feature and understand its value, never meet
 * a dead or invisible control.
 *
 * ── THE UNFINISHED DOMAIN ───────────────────────────────────────────────────
 *
 * ⭐ A DOMAIN THAT IS ATTACHED BUT NOT YET LIVE IS AN UNFINISHED JOB WITH NO HOME.
 * The DNS records sit two clicks away inside a modal, and nothing on the workspace
 * remembered them for you — so people added a domain, closed the dialog, and only
 * found out days later that the records were never added.
 *
 * ⚠️ The old badge/progress pair inferred steps from a stale project document and
 * could show a fabricated 100%. This dialog now reads only the domain facts on the
 * authoritative `GET deployments/status` response; a pending domain opens the
 * domain modal, where Railway's actual DNS/certificate/probe state is shown.
 */

export interface DeployControlProps {
    projectId: string;
    project: VcaasProject | null;
    /** The authoritative state from `GET deployments/status`, when loaded. */
    deploymentStatus?: DeploymentStatus | null;
    isDeploying: boolean;
    /** True while the unpublish request is in flight (or a previous one is durable). */
    isUnpublishing?: boolean;
    /** Deploying mid-run would publish a half-written build. */
    isRunning: boolean;
    /**
     * ⭐ ANOTHER LONG OPERATION IS IN FLIGHT — a rebuild, a GitHub pull, a server
     * restart — as an already-translated sentence naming which. See
     * `@/lib/project-operation`.
     *
     * ⚠️ THE DIALOG STILL OPENS. Everything in it except the button is READING: the
     * live address, what publishing does, the domain row and its progress. Refusing to
     * open it would deny somebody the URL of their own site because a rebuild is
     * running. Only the button goes dead, with the reason printed above it.
     */
    blockedReason?: string | null;
    onDeploy: () => void;
    onOpenDomain: () => void;
    /** Runs the real unpublish and rejects when the backend did not confirm it. */
    onUnpublish: () => Promise<void>;
    /** Restores the previous verified deployment; the returned state must be polled. */
    onRollback?: () => Promise<void>;
    /** Optional controlled state, so a mobile menu item can open the same dialog. */
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    /**
     * Opens the share-link dialog.
     *
     * ⭐ THIS IS THE FALLBACK THAT ALWAYS WORKS. When full publishing is blocked by
     * an operator prerequisite, a share link still gives the user a real URL they
     * can send to someone today. Without it, "publish" is a dead end with an
     * explanation and nothing to do next.
     */
    onShare?: () => void;
}

export function DeployControl({
    projectId,
    project,
    deploymentStatus = null,
    isDeploying,
    isUnpublishing: isUnpublishingProp = false,
    isRunning,
    blockedReason = null,
    onDeploy,
    onOpenDomain,
    onUnpublish,
    onRollback,
    open: openProp,
    onOpenChange,
    onShare,
}: DeployControlProps) {
    const t = useT();
    const price = usePrice();
    const [internalOpen, setInternalOpen] = React.useState(false);
    const [confirmUnpublish, setConfirmUnpublish] = React.useState(false);
    const [unpublishError, setUnpublishError] = React.useState<string | null>(null);
    const [confirmRollback, setConfirmRollback] = React.useState(false);
    const [rollbackError, setRollbackError] = React.useState<string | null>(null);
    const [rollingBack, setRollingBack] = React.useState(false);
    const open = openProp ?? internalOpen;
    const setOpen = onOpenChange ?? setInternalOpen;

    const wireStatus = deploymentStatus?.status ?? null;
    const projectStatus = project?.deployment?.status ?? null;
    const isPublished = wireStatus === "success" || (wireStatus === null && projectStatus === "success");
    const isUnpublishing = isUnpublishingProp || wireStatus === "unpublishing";
    const isPublishing = isDeploying || wireStatus === "deploying";
    const isFailed =
        !isPublished &&
        !isPublishing &&
        !isUnpublishing &&
        (wireStatus === "error" || (wireStatus === null && projectStatus === "error"));
    const isUnpublished = wireStatus === "unpublished";
    const canUnpublish =
        !isUnpublishing && !isPublishing && (Boolean(deploymentStatus?.canUnpublish) || isPublished);
    const domain = project?.customDomain;
    /**
     * The publish dialog reads the domain facts carried by the SAME authoritative
     * deployment status response. The old `getDomainProgress` percentages were
     * inferred from a stale project document and could show 100% while Railway
     * had not even issued a certificate.
     */
    const backendDomain =
        deploymentStatus?.domains?.find((entry) => entry.hostname === domain?.hostname) ??
        deploymentStatus?.domains?.[0] ??
        null;
    const backendDomainLabel =
        backendDomain?.readiness === "live"
            ? "Live"
            : backendDomain?.readiness === "failed"
                ? "Blocked"
                : backendDomain?.readiness === "verified"
                    ? "Waiting for DNS / certificate"
                    : "Ownership not verified";
    const backendDomainTone =
        backendDomain?.readiness === "live"
            ? "success"
            : backendDomain?.readiness === "failed"
                ? "danger"
                : backendDomain?.readiness === "verified"
                    ? "warning"
                    : "neutral";

    /**
     * The backend's own eligibility projection. A real operator prerequisite or
     * canary restriction disables the primary action and explains itself; it is
     * never a client-side guess and never a fabricated "ready".
     */
    const availabilityBlockedReason =
        deploymentStatus?.availability?.available === false
            ? deploymentStatus.availability.message ?? "Publishing is not available on this deployment."
            : null;

    /**
     * ═══ EVERY BLOCKER, NOT JUST THE FIRST ONE ═══════════════════════════════
     *
     * `availability` answers "may a publish start right now" and stops at the
     * first operator switch. The preflight answers the question the user actually
     * has: what is missing, and whose job is it. It is a report only — the publish
     * route still proves everything itself — so it can never enable a button that
     * would fail.
     *
     * ⚠️ THE PREFLIGHT WINS WHEN BOTH SPEAK. It is a superset: it includes the
     * provider switch, the schema marker, the source integration, the runtime and
     * the user's own GitHub connection, and it names who must clear each one.
     */
    const preflight = deploymentStatus?.preflight ?? null;
    const publishingBlockedReason =
        preflight && !preflight.ready
            ? preflight.summary
            : availabilityBlockedReason;

    /**
     * The blockers the USER can clear, as opposed to Mavly's.
     *
     * ⚠️ THIS IS THE DIFFERENCE BETWEEN A DEAD END AND A NEXT STEP. A user told
     * "connect GitHub" has something to do; a user told "publishing is not enabled
     * on this deployment" does not, and must not be made to feel it is their fault.
     */
    const userActionableBlockers =
        preflight && !preflight.ready
            ? preflight.blockers.filter((blocker) => blocker.userActionable)
            : [];

    /**
     * The host the project serves on once published. Prefer the authoritative
     * status response: a live custom domain wins, then the worker-verified Railway
     * URL. Only when the status route has no answer do we fall back to the project
     * document through `getPublishedHost`.
     */
    const backendLiveDomain = deploymentStatus?.domains?.find(
        (entry) => entry.readiness === "live",
    )?.hostname;
    const publishedHost =
        backendLiveDomain ??
        (deploymentStatus?.liveUrl
            ? deploymentStatus.liveUrl.replace(/^https:\/\//, "")
            : getPublishedHost(project, projectId));

    const liveUrl = `https://${publishedHost}`;

    async function handleUnpublish() {
        setUnpublishError(null);
        try {
            await onUnpublish();
            setOpen(false);
        } catch (error) {
            /**
             * The confirmation stays open on purpose: the user must be able to
             * read the backend's reason and retry without guessing what happened.
             */
            setUnpublishError(
                error instanceof Error && error.message
                    ? error.message
                    : t("workspace.deploy.unpublishFailed"),
            );
            throw error;
        }
    }

    async function handleRollback() {
        if (!onRollback) return;
        setRollbackError(null);
        setRollingBack(true);
        try {
            await onRollback();
            setOpen(false);
            setConfirmRollback(false);
        } catch (error) {
            // Keep the reason on screen. The provider may already have started;
            // only the status watcher can say whether the rollback completed.
            setRollbackError(
                error instanceof Error && error.message
                    ? error.message
                    : "The rollback could not be started.",
            );
            throw error;
        } finally {
            setRollingBack(false);
        }
    }

    return (
        <>
            {/*
              ⭐ THE PENDING-DOMAIN BADGE. Before Publish rather than after it: it is
              a state, and the button is the action — and on a narrow header the
              action must never be the thing that gets pushed off the edge.
            */}
            {backendDomain && backendDomain.readiness !== "live" ? (
                <button
                    type="button"
                    onClick={onOpenDomain}
                    className="mr-1 shrink-0"
                    aria-label={`Open domain setup for ${backendDomain.hostname}`}
                >
                    <StatusPill tone={backendDomainTone} dot className="shrink-0">
                        {backendDomain.readiness === "failed"
                            ? "Domain blocked"
                            : backendDomain.readiness === "verified"
                              ? "Domain DNS pending"
                              : "Domain unverified"}
                    </StatusPill>
                </button>
            ) : null}

            <Button
                size="sm"
                className="h-7 shrink-0 gap-1.5 px-2.5"
                disabled={isRunning}
                onClick={() => setOpen(true)}
            >
                {isPublishing ? (
                    <LoaderIcon className="size-3.5 animate-spin" aria-hidden />
                ) : (
                    <RocketIcon className="size-3.5" aria-hidden />
                )}
                <span className="hidden sm:inline">
                    {isUnpublishing
                        ? t("workspace.deploy.unpublishing")
                        : isPublishing
                          ? t("workspace.deploy.deploying")
                          : t("workspace.deploy.publish")}
                </span>
            </Button>

            <Modal
                open={open}
                onOpenChange={setOpen}
                size="md"
                title={
                    isUnpublishing
                        ? t("workspace.deploy.titleUnpublishing")
                        : isPublished
                          ? t("workspace.deploy.titleLive")
                          : t("workspace.deploy.titleFirst")
                }
                description={
                    isUnpublishing
                        ? t("workspace.deploy.subtitleUnpublishing")
                        : isPublished
                          ? t("workspace.deploy.subtitleLive")
                          : t("workspace.deploy.subtitleFirst")
                }
                headerAside={
                    isUnpublishing ? (
                        <StatusPill tone="warning" dot pulse>
                            {t("workspace.deploy.unpublishing")}
                        </StatusPill>
                    ) : isPublished ? (
                        <StatusPill tone="success" dot>
                            {t("workspace.deploy.live")}
                        </StatusPill>
                    ) : isPublishing ? (
                        <StatusPill tone="info" dot pulse>
                            {t("workspace.deploy.publishing")}
                        </StatusPill>
                    ) : isFailed ? (
                        <StatusPill tone="danger" dot>
                            {t("workspace.deploy.failedShort")}
                        </StatusPill>
                    ) : isUnpublished ? (
                        <StatusPill tone="neutral" dot>
                            {t("workspace.deploy.unpublishedPill")}
                        </StatusPill>
                    ) : null
                }
                footer={
                    <>
                        <Button variant="outline" onClick={() => setOpen(false)}>
                            {t("common.close")}
                        </Button>
                        {deploymentStatus?.canRollback === true && onRollback ? (
                            <Button
                                variant="outline"
                                className="gap-1.5"
                                disabled={isPublishing || isUnpublishing || isRunning || rollingBack}
                                onClick={() => {
                                    setRollbackError(null);
                                    setConfirmRollback(true);
                                }}
                            >
                                <RotateCcwIcon className="size-4" aria-hidden />
                                Roll back
                            </Button>
                        ) : null}
                        {canUnpublish ? (
                            <Button
                                variant="outline"
                                className="text-destructive hover:bg-destructive/10 hover:text-destructive border-destructive/30"
                                disabled={isPublishing || isUnpublishing}
                                onClick={() => {
                                    setUnpublishError(null);
                                    setConfirmUnpublish(true);
                                }}
                            >
                                <GlobeIcon className="size-4" aria-hidden />
                                {t("workspace.deploy.unpublishAction")}
                            </Button>
                        ) : null}
                        <Button
                            className="gap-2"
                            disabled={isPublishing || isUnpublishing || isRunning || !!blockedReason || !!publishingBlockedReason}
                            onClick={() => {
                                setOpen(false);
                                onDeploy();
                            }}
                        >
                            {isPublishing ? (
                                <LoaderIcon className="size-4 animate-spin" aria-hidden />
                            ) : (
                                <RocketIcon className="size-4" aria-hidden />
                            )}
                            {isPublished
                                ? t("workspace.deploy.deployAgain")
                                : t("workspace.deploy.deployNow")}
                        </Button>
                    </>
                }
            >
                <div className="space-y-5">
                    {/*
                      ⭐ WHY THE BUTTON BELOW IS DEAD, SAID BEFORE IT IS PRESSED.
                      ⚠️ AT THE TOP, NOT NEXT TO THE FOOTER. The footer is sticky and
                      the body scrolls, so a note down there is the one thing in this
                      dialog that can be off screen at the moment it matters.
                    */}
                    {blockedReason ? (
                        <p
                            role="status"
                            className="border-warning/40 bg-warning-subtle text-warning-subtle-foreground flex items-start gap-2 rounded-xl border p-3 text-xs leading-relaxed"
                        >
                            <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                            {blockedReason}
                        </p>
                    ) : null}

                    {publishingBlockedReason ? (
                        <div
                            role="status"
                            data-testid="publishing-unavailable"
                            className="border-warning/40 bg-warning-subtle text-warning-subtle-foreground rounded-xl border p-3 text-xs leading-relaxed"
                        >
                            <p className="flex items-start gap-2">
                                <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                                {publishingBlockedReason}
                            </p>
                            {/*
                              ⚠️ A SUMMARY SAYS "SOMETHING IS WRONG"; THE LIST SAYS WHAT.
                              Only the user-actionable blockers are enumerated, because
                              an operator blocker is not a to-do the user can work
                              through — repeating it as a checklist item would read as
                              a demand on them.
                            */}
                            {userActionableBlockers.length > 0 ? (
                                <ul className="mt-2 space-y-1 pl-5">
                                    {userActionableBlockers.map((blocker) => (
                                        <li key={blocker.code} className="list-disc">
                                            {blocker.message}
                                        </li>
                                    ))}
                                </ul>
                            ) : null}
                            {/*
                              ⚠️ AN EXPLANATION WITH NO NEXT STEP IS A DEAD END. The
                              share link is the one publish-shaped action that works
                              on every deployment, so it is offered right here rather
                              than leaving the user to find it.
                            */}
                            {onShare ? (
                                <Button
                                    variant="outline"
                                    size="sm"
                                    className="mt-2.5"
                                    onClick={() => {
                                        setOpen(false);
                                        onShare();
                                    }}
                                >
                                    <LinkIcon className="size-4" aria-hidden />
                                    Share a preview link instead
                                </Button>
                            ) : null}
                        </div>
                    ) : null}

                    {/* ── The address ───────────────────────────────────────── */}
                    <section
                        className={cn(
                            "rounded-xl border p-4",
                            isUnpublishing
                                ? "border-warning/40 bg-warning-subtle/40"
                                : isPublished
                                  ? "border-success/30 bg-success-subtle/50"
                                  : canUnpublish
                                    ? "border-warning/30 bg-warning-subtle/30"
                                    : "bg-surface-sunken"
                        )}
                    >
                        <p className="text-muted-foreground text-2xs font-medium tracking-wider uppercase">
                            {isUnpublishing
                                ? t("workspace.deploy.takingDown")
                                : isPublished
                                  ? t("workspace.deploy.liveNow")
                                  : canUnpublish
                                    ? t("workspace.deploy.publicAddress")
                                    : t("workspace.deploy.willBeLiveAt")}
                        </p>

                        {/*
                          ⚠️ THE HOST WRAPS RATHER THAN TRUNCATING. A custom domain
                          on a narrow panel used to be clipped mid-word, which is
                          the one thing an address must never be — it is there to
                          be read and checked.
                        */}
                        <div className="mt-2 flex items-start gap-2">
                            <p data-selectable="true" className="min-w-0 flex-1 font-mono text-sm break-all">
                                {publishedHost}
                            </p>
                            <div className="flex shrink-0 items-center gap-1">
                                {!isUnpublished && !isUnpublishing ? (
                                    <CopyButton value={liveUrl} size="icon" />
                                ) : null}
                                {isPublished ? (
                                    <Button variant="ghost" size="icon" className="size-8" asChild>
                                        <a
                                            href={liveUrl}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            aria-label={t("workspace.deploy.openLive")}
                                            title={t("workspace.deploy.openLive")}
                                        >
                                            <ExternalLinkIcon className="size-4" aria-hidden />
                                        </a>
                                    </Button>
                                ) : null}
                            </div>
                        </div>
                    </section>

                    {/*
                      ── DURABLE LIFECYCLE ──────────────────────────────────
                      ⭐ THE BACKEND'S PHASE, NOT A LOCAL GUESS. `phase` is written by
                      the publish path and advanced by the server-side reconciler even
                      when this tab is closed, so it stays truthful across reloads.
                      Progress is the backend's own position, never a timer.
                    */}
                    {deploymentStatus?.phase &&
                    (isPublishing || isFailed || isPublished || deploymentStatus.status === "unpublished") ? (
                        <section aria-live="polite" data-testid="deployment-phase">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <h3 className="text-2xs text-muted-foreground font-medium tracking-wider uppercase">
                                    Deployment progress
                                </h3>
                                <span className="font-mono text-xs">
                                    {phaseLabel(deploymentStatus.phase)}
                                </span>
                            </div>
                            {typeof deploymentStatus.progress === "number" && !isPublished ? (
                                <div
                                    className="bg-[var(--clay-sunken)] mt-2 h-1.5 overflow-hidden rounded-full shadow-[var(--clay-well-1)]"
                                    role="progressbar"
                                    aria-valuemin={0}
                                    aria-valuemax={100}
                                    aria-valuenow={deploymentStatus.progress}
                                >
                                    <div
                                        className="bg-primary h-full rounded-full transition-[width] motion-reduce:transition-none"
                                        style={{ width: `${deploymentStatus.progress}%` }}
                                    />
                                </div>
                            ) : null}
                            {isFailed && deploymentStatus.previousLiveUrl ? (
                                <p className="text-muted-foreground mt-2 text-xs leading-relaxed">
                                    The previous live version was left in place:{" "}
                                    <span className="font-mono">{deploymentStatus.previousLiveUrl}</span>
                                </p>
                            ) : null}
                            {(deploymentStatus.history?.length ?? 0) > 1 ? (
                                <details className="border-[var(--clay-line)] mt-3 rounded-lg border">
                                    <summary className="cursor-pointer list-none px-3 py-2 text-xs font-medium">
                                        Deployment history
                                    </summary>
                                    <ol className="divide-[var(--clay-line)] divide-y">
                                        {deploymentStatus.history?.map((entry) => (
                                            <li
                                                key={entry.id}
                                                className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs"
                                            >
                                                <span className="font-mono">
                                                    #{entry.attempt} {phaseLabel(entry.lifecycle)}
                                                </span>
                                                <span className="text-muted-foreground ml-auto font-mono">
                                                    {(entry.sourceCommitSha ?? "").slice(0, 7)}
                                                </span>
                                            </li>
                                        ))}
                                    </ol>
                                </details>
                            ) : null}
                        </section>
                    ) : null}

                    {/* ── What actually happens ─────────────────────────────── */}
                    <section>
                        <h3 className="text-2xs text-muted-foreground font-medium tracking-wider uppercase">
                            {isPublished
                                ? t("workspace.deploy.whatHappensAgain")
                                : t("workspace.deploy.whatHappens")}
                        </h3>
                        <ul className="mt-2.5 space-y-2.5">
                            <Fact icon={<CheckIcon aria-hidden className="size-4" />}>
                                {isPublished
                                    ? t("workspace.deploy.factReplace")
                                    : t("workspace.deploy.factPublic")}
                            </Fact>
                            <Fact icon={<ClockIcon aria-hidden className="size-4" />}>
                                {t("workspace.deploy.durationNotice")}
                            </Fact>
                            <Fact icon={<CoinsIcon aria-hidden className="size-4" />}>
                                {t("workspace.deploy.costNotice", { price: price("CREATE_DEPLOYMENT", engineOf(project)) })}
                            </Fact>
                        </ul>
                    </section>

                    {/* ── Custom domain ─────────────────────────────────────── */}
                    <section>
                        <h3 className="text-2xs text-muted-foreground font-medium tracking-wider uppercase">
                            {t("workspace.deploy.domainSection")}
                        </h3>

                        <button
                            type="button"
                            data-phase="10-paid-domain"
                            onClick={() => {
                                setOpen(false);
                                onOpenDomain();
                            }}
                            className={cn(
                                "group hover:border-[var(--clay-line-strong)] hover:bg-accent/40 focus-visible:ring-ring mt-2.5 flex w-full items-center gap-3 rounded-xl border p-3 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none"
                            )}
                        >
                            <span
                                aria-hidden
                                className="bg-primary-subtle text-primary grid size-9 shrink-0 place-items-center rounded-lg"
                            >
                                <GlobeIcon className="size-4" />
                            </span>

                            <span className="min-w-0 flex-1">
                                <span className="block text-sm font-medium">
                                    {domain?.hostname
                                        ? t("workspace.deploy.customDomainManage")
                                        : t("workspace.deploy.customDomain")}
                                </span>
                                <span className="text-muted-foreground block truncate text-xs">
                                    {domain?.hostname || t("workspace.deploy.customDomainHint")}
                                </span>
                            </span>

                            {backendDomain ? (
                                <StatusPill tone={backendDomainTone} dot className="shrink-0">
                                    {backendDomainLabel}
                                </StatusPill>
                            ) : (
                                <ArrowRightIcon
                                    aria-hidden
                                    className="text-muted-foreground size-4 shrink-0 transition-transform motion-reduce:transition-none"
                                />
                            )}
                        </button>

                        {/*
                          ⚠️ NO SYNTHESIZED PERCENTAGE. Only the backend's own facts
                          appear here: Railway's DNS status, Railway's certificate
                          state, ownership proof and Mavly's HTTPS probe. A blocked
                          domain must never look 100% complete.
                        */}
                        {backendDomain && backendDomain.readiness !== "live" ? (
                            <div className="mt-3 space-y-2.5">
                                <p className="text-muted-foreground text-xs leading-relaxed">
                                    {backendDomain.hostname}: ownership {backendDomain.ownership},
                                    DNS {backendDomain.dnsStatus ?? "unknown"}, certificate{" "}
                                    {backendDomain.certificateStatus ?? "unknown"}.
                                </p>
                                <p className="text-warning-subtle-foreground flex items-start gap-2 text-xs leading-relaxed">
                                    <TriangleAlertIcon
                                        aria-hidden
                                        className="mt-0.5 size-3.5 shrink-0"
                                    />
                                    {backendDomain.readiness === "failed"
                                        ? "The domain is blocked. Open its setup to see the exact records and error."
                                        : t("workspace.deploy.dnsNotice")}
                                </p>

                                <Button
                                    variant="outline"
                                    size="sm"
                                    className="h-7 w-full text-xs"
                                    onClick={() => {
                                        setOpen(false);
                                        onOpenDomain();
                                    }}
                                >
                                    {t("workspace.deploy.domainOpenSetup")}
                                </Button>
                            </div>
                        ) : null}
                    </section>
                </div>
            </Modal>

            {/*
              Rollback is a provider mutation, so it needs its own explicit
              confirmation. The server returns `deploying`; the shared status
              watcher decides when the restored deployment is actually live.
            */}
            <ConfirmDialog
                open={confirmRollback}
                onOpenChange={setConfirmRollback}
                tone="danger"
                title="Roll back to the previous deployment?"
                description="Railway will serve the previous successful commit again. Mavly rechecks DNS, the certificate and HTTPS before reporting it live."
                confirmLabel="Roll back"
                confirmDisabled={rollingBack}
                onConfirm={handleRollback}
            >
                {deploymentStatus?.previousLiveUrl ? (
                    <div className="border-[var(--clay-line)] bg-card bg-surface-sunken rounded-xl border p-3 shadow-[var(--clay-elev-1)]">
                        <p className="text-muted-foreground text-2xs font-medium tracking-wider uppercase">
                            Currently serving
                        </p>
                        <p className="mt-1 font-mono text-sm break-all">
                            {deploymentStatus.previousLiveUrl}
                        </p>
                    </div>
                ) : null}
                {rollbackError ? (
                    <p
                        role="alert"
                        className="border-destructive/30 bg-destructive/10 text-destructive mt-3 rounded-xl border p-3 text-xs leading-relaxed"
                    >
                        {rollbackError}
                    </p>
                ) : null}
            </ConfirmDialog>

            {/*
              ⚠️ THE CONFIRMATION IS A SECOND, SMALLER DIALOG on purpose: the publish
              dialog stays open behind it, and a failed unpublish keeps the confirm
              open with the backend's reason instead of closing as if it worked.
            */}
            <ConfirmDialog
                open={confirmUnpublish}
                onOpenChange={setConfirmUnpublish}
                tone="danger"
                title={t("workspace.deploy.unpublishTitle")}
                description={t("workspace.deploy.unpublishDescription")}
                confirmLabel={t("workspace.deploy.unpublishAction")}
                onConfirm={handleUnpublish}
            >
                <div className="border-[var(--clay-line)] bg-card bg-surface-sunken rounded-xl border p-3 shadow-[var(--clay-elev-1)]">
                    <p className="text-muted-foreground text-2xs font-medium tracking-wider uppercase">
                        {t("workspace.deploy.publicAddress")}
                    </p>
                    <p className="mt-1 font-mono text-sm break-all">{publishedHost}</p>
                </div>
                {unpublishError ? (
                    <p
                        role="alert"
                        className="border-destructive/30 bg-destructive/10 text-destructive mt-3 rounded-xl border p-3 text-xs leading-relaxed"
                    >
                        {unpublishError}
                    </p>
                ) : null}
            </ConfirmDialog>
        </>
    );
}

/**
 * Backend lifecycle → a short label. Unknown values are shown verbatim rather
 * than mapped to a friendly lie.
 */
function phaseLabel(phase: string): string {
    const labels: Record<string, string> = {
        queued: "Queued",
        provisioning: "Creating infrastructure",
        preparing_source: "Preparing source",
        committing_source: "Committing source",
        creating_service: "Creating service",
        building: "Building",
        deploying: "Deploying",
        configuring_domain: "Configuring domain",
        verifying_dns: "Verifying DNS",
        issuing_certificate: "Issuing certificate",
        verifying_site: "Checking the live site",
        ready: "Live",
        failed: "Failed",
        cancelling: "Cancelling",
        cancelled: "Cancelled",
        deleting: "Deleting",
        deleted: "Deleted",
        unpublished: "Unpublished",
        unpublishing: "Unpublishing",
        success: "Live",
        error: "Failed",
    };
    return labels[phase] ?? phase;
}

/** One line of "here is what this does", with a muted glyph in its own column. */
function Fact({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
    return (
        <li className="flex items-start gap-2.5">
            <span
                aria-hidden
                className="bg-[var(--clay-sunken)] text-muted-foreground mt-px grid size-6 shrink-0 place-items-center rounded-md shadow-[var(--clay-well-1)]"
            >
                {icon}
            </span>
            <span className="text-muted-foreground min-w-0 flex-1 text-sm leading-relaxed">
                {children}
            </span>
        </li>
    );
}
