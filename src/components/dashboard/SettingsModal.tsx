"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowUpRight,
  Camera,
  CreditCard,
  Globe,
  Info,
  Link2,
  Plus,
  Receipt,
  ShoppingCart,
  Sparkles,
  Trash2,
  UserRound,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { vcaasApi } from "@/lib/vcaas";
import type { AccountDomain } from "@/lib/vcaas-types";
import {
  avatarGradientFor,
  initialsFor,
  type ProfileSummary,
} from "@/lib/user-profile";

/**
 * ═══ SETTINGS ═══════════════════════════════════════════════════════════════
 *
 * The account settings surface opened from the sidebar profile menu: a left
 * navigation column (Account, Domains, Plans and Billings, Invoices) beside a
 * scrolling panel.
 *
 * ⚠️ WHAT THIS FILE DOES NOT DO. It is presentation plus read-only reads of the
 * endpoints that already exist (`/credits`, `/domains`). It writes nothing: there
 * is no profile-update route, no billing source and no invoice source in this
 * deployment, so those panels say so plainly instead of inventing a save path or
 * a fake receipt. A control that cannot work is labelled, not faked.
 *
 * ⚠️ STRICTLY LIGHT. Fixed white / #fffcfb surfaces, no `dark:` variants, no
 * theme variables — the modal cannot inherit a dark theme from anywhere.
 */

type SectionId = "account" | "domains" | "plans" | "invoices";

const SECTIONS: { id: SectionId; label: string; icon: typeof UserRound }[] = [
  { id: "account", label: "Account", icon: UserRound },
  { id: "domains", label: "Domains", icon: Globe },
  { id: "plans", label: "Plans and Billings", icon: CreditCard },
  { id: "invoices", label: "Invoices", icon: Receipt },
];

type CreditRead = {
  loading: boolean;
  available: number | null;
  balance: number | null;
  plan: string;
};

const INITIAL_CREDITS: CreditRead = {
  loading: true,
  available: null,
  balance: null,
  plan: "free",
};

function planTitle(plan: string): string {
  const trimmed = plan.trim();
  if (!trimmed) return "Free";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function SettingsModal({
  open,
  onOpenChange,
  profile,
  planLabel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profile: ProfileSummary | null;
  planLabel: string;
}) {
  const [section, setSection] = useState<SectionId>("account");
  const [credits, setCredits] = useState<CreditRead>(INITIAL_CREDITS);
  const [avatarNote, setAvatarNote] = useState(false);

  const name = profile?.name || profile?.email || "Your account";
  const initials = initialsFor(profile?.name ?? null, profile?.email ?? null);
  const [avatarFrom, avatarTo] = avatarGradientFor(profile?.id ?? name);

  /** Reset to the first section each time it opens, and read the plan once. */
  useEffect(() => {
    if (!open) return;
    setSection("account");
    setAvatarNote(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setCredits(INITIAL_CREDITS);

    vcaasApi
      .credits()
      .then((result) => {
        if (!active) return;
        if (!result.ok || !result.data) {
          setCredits({ ...INITIAL_CREDITS, loading: false });
          return;
        }
        const data = result.data;
        setCredits({
          loading: false,
          available: typeof data.available === "number" ? data.available : null,
          balance: typeof data.balance === "number" ? data.balance : null,
          plan: data.planGate?.plan || data.plan || "free",
        });
      })
      .catch(() => {
        if (active) setCredits({ ...INITIAL_CREDITS, loading: false });
      });

    return () => {
      active = false;
    };
  }, [open]);

  const currentPlan = planLabel || planTitle(credits.plan);

  const avatar = (
    <Avatar className="h-16 w-16 shrink-0 ring-1 ring-slate-200">
      {profile?.avatarUrl ? (
        <AvatarImage
          src={profile.avatarUrl}
          alt=""
          referrerPolicy="no-referrer"
          className="object-cover"
        />
      ) : null}
      <AvatarFallback
        className="text-lg font-semibold text-white"
        style={{ background: `linear-gradient(135deg, ${avatarFrom}, ${avatarTo})` }}
      >
        {initials ?? "M"}
      </AvatarFallback>
    </Avatar>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton
        className="flex max-h-[92dvh] max-w-[calc(100%-1.5rem)] flex-col gap-0 overflow-hidden rounded-2xl border border-slate-200 bg-white p-0 text-[var(--ink)] shadow-xl sm:max-w-3xl"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-slate-200 px-5 py-4 pr-14">
          <div className="min-w-0">
            <DialogTitle className="text-[15px] font-semibold tracking-tight text-[var(--ink)]">
              Settings
            </DialogTitle>
            <DialogDescription className="mt-0.5 text-xs text-slate-500">
              Manage your account, domains, plan and billing.
            </DialogDescription>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          {/* Left navigation */}
          <nav
            aria-label="Settings sections"
            className="flex shrink-0 gap-1 overflow-x-auto border-b border-slate-200 bg-[#fffcfb] p-2 sm:w-[212px] sm:flex-col sm:overflow-visible sm:border-b-0 sm:border-r sm:p-3"
          >
            {SECTIONS.map((entry) => {
              const Icon = entry.icon;
              const active = section === entry.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => setSection(entry.id)}
                  className={`flex shrink-0 items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] ${
                    active
                      ? "border border-[var(--line)] bg-[var(--tint)] text-[var(--ink)]"
                      : "border border-transparent text-[#374151] hover:bg-white hover:text-[var(--ink)]"
                  }`}
                >
                  <Icon
                    className={`h-[16px] w-[16px] shrink-0 ${
                      active ? "text-[var(--ink)]" : "text-slate-500"
                    }`}
                    aria-hidden="true"
                  />
                  <span className="whitespace-nowrap sm:whitespace-normal">{entry.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Panel */}
          <div className="min-w-0 flex-1 overflow-y-auto bg-white px-5 py-5 sm:px-6 sm:py-6">
            {section === "account" && (
              <section aria-labelledby="settings-account" className="space-y-6">
                <SectionHeading
                  id="settings-account"
                  title="Account"
                  subtitle="Profile details"
                />

                <div className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-[#fffcfb] p-4 sm:flex-row sm:items-center">
                  {avatar}
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-semibold text-[var(--ink)]">Profile photo</p>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                      Your photo comes from the Google or GitHub account you signed in with.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => setAvatarNote((current) => !current)}
                        aria-expanded={avatarNote}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-semibold text-[var(--ink)] transition-colors hover:border-slate-300 hover:bg-[var(--surface-2)]"
                      >
                        <Camera className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                        <span>Change photo</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setAvatarNote(true)}
                        title="Your photo is managed by your sign-in provider"
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-500 transition-colors hover:border-slate-300 hover:bg-[var(--surface-2)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Remove</span>
                      </button>
                    </div>
                  </div>
                </div>

                {avatarNote && (
                  <div className="flex items-start gap-2 rounded-xl border border-[var(--line)] bg-[var(--tint)] p-3 text-[11px] leading-relaxed text-[#1e3a8a]">
                    <Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      Change the picture in your Google or GitHub account, then sign out and back
                      in here and it updates. Mavly does not store a separate profile photo.
                    </span>
                  </div>
                )}

                <div className="space-y-4">
                  <Field label="Name" value={profile?.name || "—"} />
                  <Field label="Email" value={profile?.email || "—"} />
                  <p className="text-[11px] leading-relaxed text-slate-500">
                    Name and email are managed by your sign-in provider. Need them changed on this
                    account? Write to{" "}
                    <a
                      href="mailto:support@mavly.xyz?subject=Mavly%20Account%20Details%20Change"
                      className="font-semibold text-[var(--ink)] hover:underline"
                    >
                      support@mavly.xyz
                    </a>
                    .
                  </p>
                </div>

                {/* Upgrade banner card */}
                <div className="overflow-hidden rounded-2xl border border-[var(--line)] bg-gradient-to-br from-[var(--tint)] via-white to-[var(--bg-warm)] p-4">
                  <div className="flex items-start gap-3">
                    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-white text-[var(--ink)] ring-1 ring-[var(--line)]">
                      <Sparkles className="h-4 w-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] font-semibold text-[var(--ink)]">
                        You&apos;re on the {currentPlan} plan
                      </p>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-slate-600">
                        Unlock more credits, custom domains and faster generation by upgrading.
                      </p>
                    </div>
                  </div>
                  <Link
                    href="/upgrade"
                    onClick={() => onOpenChange(false)}
                    className="mt-3 inline-flex h-9 w-full items-center justify-center gap-2 rounded-xl bg-[var(--primary)] px-3 text-xs font-semibold text-white transition-colors hover:bg-[#1d4ed8]"
                  >
                    <span>Upgrade plan</span>
                    <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                </div>
              </section>
            )}

            {section === "domains" && <DomainsPanel onClose={() => onOpenChange(false)} />}

            {section === "plans" && (
              <section aria-labelledby="settings-plans" className="space-y-6">
                <SectionHeading
                  id="settings-plans"
                  title="Plans and Billings"
                  subtitle="Subscription"
                />

                <div className="rounded-2xl border border-slate-200 bg-[#fffcfb] p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                        Current plan
                      </span>
                      <p className="mt-2 text-lg font-bold tracking-tight text-[var(--ink)]">
                        {currentPlan}
                      </p>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                        {credits.loading
                          ? "Reading your plan…"
                          : typeof credits.available === "number"
                            ? `${credits.available} credits available`
                            : "Credit balance is not available on this plan."}
                      </p>
                    </div>
                    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-white text-[var(--ink)] ring-1 ring-[var(--line)]">
                      <CreditCard className="h-4 w-4" aria-hidden="true" />
                    </span>
                  </div>

                  <div className="mt-4 grid grid-cols-2 gap-2">
                    <div className="rounded-xl border border-slate-200 bg-white p-2.5">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                        Available
                      </p>
                      <p className="mt-0.5 text-sm font-semibold tabular-nums text-[var(--ink)]">
                        {credits.loading
                          ? "…"
                          : typeof credits.available === "number"
                            ? credits.available
                            : "—"}
                      </p>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-white p-2.5">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                        Balance
                      </p>
                      <p className="mt-0.5 text-sm font-semibold tabular-nums text-[var(--ink)]">
                        {credits.loading
                          ? "…"
                          : typeof credits.balance === "number"
                            ? credits.balance
                            : "—"}
                      </p>
                    </div>
                  </div>

                  <Link
                    href="/upgrade"
                    onClick={() => onOpenChange(false)}
                    className="mt-4 inline-flex h-9 w-full items-center justify-center gap-2 rounded-xl bg-[var(--primary)] px-3 text-xs font-semibold text-white transition-colors hover:bg-[#1d4ed8]"
                  >
                    <span>Upgrade plan</span>
                    <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                </div>

                <div className="rounded-2xl border border-slate-200 bg-white p-4">
                  <p className="text-[13px] font-semibold text-[var(--ink)]">Need extra credits?</p>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                    One-time credit packs top up your account without changing the plan.
                  </p>
                  <Link
                    href="/credit-topup"
                    onClick={() => onOpenChange(false)}
                    className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--surface-2)]"
                  >
                    <span>Explore credit packs</span>
                    <ArrowUpRight className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                  </Link>
                </div>
              </section>
            )}

            {section === "invoices" && (
              <section aria-labelledby="settings-invoices" className="space-y-6">
                <SectionHeading
                  id="settings-invoices"
                  title="Invoices"
                  subtitle="Billing History"
                />

                {/* The table is real; the rows are not invented. This deployment has no
                    invoice source, so the body states that rather than showing fake receipts. */}
                <div className="overflow-hidden rounded-2xl border border-slate-200">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-[#fffcfb] text-[10px] font-bold uppercase tracking-wider text-slate-400">
                      <tr>
                        <th scope="col" className="px-3 py-2.5">Invoice</th>
                        <th scope="col" className="px-3 py-2.5">Date</th>
                        <th scope="col" className="px-3 py-2.5">Plan</th>
                        <th scope="col" className="px-3 py-2.5 text-right">Amount</th>
                        <th scope="col" className="px-3 py-2.5 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr className="border-t border-slate-200">
                        <td colSpan={5} className="px-3 py-8 text-center">
                          <Receipt
                            className="mx-auto h-5 w-5 text-slate-300"
                            aria-hidden="true"
                          />
                          <p className="mt-2 text-[13px] font-semibold text-[var(--ink)]">
                            No invoices yet
                          </p>
                          <p className="mx-auto mt-1 max-w-xs text-[11px] leading-relaxed text-slate-500">
                            Billing history appears here once a payment has been recorded on this
                            account. Nothing is listed that has not happened.
                          </p>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <p className="text-[11px] leading-relaxed text-slate-500">
                  Need a receipt or an invoice copy for a payment you have made? Write to{" "}
                  <a
                    href="mailto:billing@mavly.xyz?subject=Mavly%20Invoice%20Request"
                    className="font-semibold text-[var(--ink)] hover:underline"
                  >
                    billing@mavly.xyz
                  </a>{" "}
                  and the team will send it.
                </p>
              </section>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SectionHeading({
  id,
  title,
  subtitle,
}: {
  id: string;
  title: string;
  subtitle: string;
}) {
  return (
    <div>
      <h2 id={id} className="text-[15px] font-semibold tracking-tight text-[var(--ink)]">
        {title}
      </h2>
      <p className="mt-0.5 text-[11px] font-medium uppercase tracking-wider text-slate-400">
        {subtitle}
      </p>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-1.5">
      <span className="block text-[11px] font-semibold text-slate-500">{label}</span>
      <div className="flex h-10 items-center rounded-xl border border-slate-200 bg-[var(--surface-2)] px-3.5 text-[13px] text-[var(--ink)]">
        <span className="truncate">{value}</span>
      </div>
    </div>
  );
}

/**
 * Domains & My Domains.
 *
 * The account's registered domains are read from the endpoint that already
 * serves them. The three actions are real destinations: buying and connecting
 * both start at the domain search, and the connect card explains the DNS step
 * rather than pretending to attach a domain from here.
 */
function DomainsPanel({ onClose }: { onClose: () => void }) {
  const [domains, setDomains] = useState<AccountDomain[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);

  useEffect(() => {
    let active = true;
    vcaasApi.v2
      .domains()
      .then((result) => {
        if (!active) return;
        if (!result.ok || !result.data) {
          setFailed(true);
          setDomains([]);
          return;
        }
        setDomains(Array.isArray(result.data.domains) ? result.data.domains : []);
      })
      .catch(() => {
        if (!active) return;
        setFailed(true);
        setDomains([]);
      });
    return () => {
      active = false;
    };
  }, []);

  const actions = useMemo(
    () => [
      {
        id: "buy",
        title: "Buy Domain",
        body: "Search and register a new domain, then point it at your site.",
        icon: ShoppingCart,
        href: "/domains",
      },
      {
        id: "custom",
        title: "Get Custom Domain",
        body: "Find a name that fits your brand and attach it to a project.",
        icon: Sparkles,
        href: "/domains",
      },
    ],
    [],
  );

  return (
    <section aria-labelledby="settings-domains" className="space-y-6">
      <SectionHeading id="settings-domains" title="Domains" subtitle="Domains & My Domains" />

      <div className="grid gap-2 sm:grid-cols-2">
        {actions.map((action) => {
          const Icon = action.icon;
          return (
            <Link
              key={action.id}
              href={action.href}
              onClick={onClose}
              className="group flex flex-col gap-2 rounded-2xl border border-slate-200 bg-white p-3.5 transition-colors hover:border-[var(--line)] hover:bg-[#f8fbff]"
            >
              <span className="grid h-8 w-8 place-items-center rounded-lg bg-[var(--tint)] text-[var(--ink)]">
                <Icon className="h-4 w-4" aria-hidden="true" />
              </span>
              <span className="text-[13px] font-semibold text-[var(--ink)]">{action.title}</span>
              <span className="text-[11px] leading-relaxed text-slate-500">{action.body}</span>
            </Link>
          );
        })}
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white p-3.5">
        <div className="flex items-start gap-3">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-[var(--tint)] text-[var(--ink)]">
            <Link2 className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-semibold text-[var(--ink)]">Connect Domain</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
              Already own a domain? Add the DNS records your site needs and it starts answering on
              it.
            </p>
            <button
              type="button"
              onClick={() => setConnectOpen((current) => !current)}
              aria-expanded={connectOpen}
              className="mt-2.5 inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--surface-2)]"
            >
              <Plus className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
              <span>{connectOpen ? "Hide steps" : "How to connect"}</span>
            </button>
          </div>
        </div>

        {connectOpen && (
          <ol className="mt-3 space-y-2 rounded-xl border border-slate-200 bg-[#fffcfb] p-3 text-[11px] leading-relaxed text-slate-600">
            <li>
              <span className="font-semibold text-[var(--ink)]">1. Open the project</span> you want the
              domain to serve.
            </li>
            <li>
              <span className="font-semibold text-[var(--ink)]">2. Choose Domain</span> in the
              workspace header and pick Connect.
            </li>
            <li>
              <span className="font-semibold text-[var(--ink)]">3. Copy the DNS records</span> Mavly
              shows into your registrar&apos;s DNS panel.
            </li>
            <li>
              <span className="font-semibold text-[var(--ink)]">4. Wait for verification</span>, then
              the certificate is issued automatically.
            </li>
          </ol>
        )}
      </div>

      <div>
        <h3 className="text-[13px] font-semibold text-[var(--ink)]">My Domains</h3>
        <div className="mt-2 overflow-hidden rounded-2xl border border-slate-200">
          {domains === null ? (
            <p className="px-3 py-6 text-center text-[11px] text-slate-500">Loading domains…</p>
          ) : domains.length === 0 ? (
            <div className="px-3 py-8 text-center">
              <Globe className="mx-auto h-5 w-5 text-slate-300" aria-hidden="true" />
              <p className="mt-2 text-[13px] font-semibold text-[var(--ink)]">
                {failed ? "Domains are unavailable right now" : "No domains yet"}
              </p>
              <p className="mx-auto mt-1 max-w-xs text-[11px] leading-relaxed text-slate-500">
                {failed
                  ? "The domain list could not be read. Try again in a moment."
                  : "Buy a domain or connect one you already own and it appears here."}
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-slate-200">
              {domains.map((domain) => (
                <li
                  key={domain.id}
                  className="flex items-center justify-between gap-3 px-3 py-2.5"
                >
                  <div className="min-w-0">
                    <p className="truncate text-[13px] font-semibold text-[var(--ink)]">
                      {domain.domain}
                    </p>
                    <p className="truncate text-[11px] text-slate-500">
                      {domain.status}
                      {domain.attachedProjectId ? " · attached to a project" : " · not attached"}
                    </p>
                  </div>
                  <span
                    className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                      domain.attachedProjectId
                        ? "border-[#bbf7d0] bg-[#f0fdf4] text-[#15803d]"
                        : "border-slate-200 bg-[var(--surface-2)] text-slate-500"
                    }`}
                  >
                    {domain.attachedProjectId ? "Live" : "Idle"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
