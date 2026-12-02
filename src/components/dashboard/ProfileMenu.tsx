"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { BookOpen, Bug, Gift, LogOut, Settings } from "lucide-react";
import { ConfirmDialog } from "@/components/primitives";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  avatarGradientFor,
  initialsFor,
  type ProfileSummary,
} from "@/lib/user-profile";
import { broadcastBrowserSignOut } from "@/lib/auth/client-session";
import { SettingsModal } from "./SettingsModal";
import { ReferEarnModal } from "./ReferEarnModal";
import { ReportBugModal } from "./ReportBugModal";

/**
 * The sidebar's profile card and the menu it opens.
 *
 * The card is the trigger; everything it offers is a real destination or a real
 * modal — Settings, Report a bug, Invite friends, Documentation, Sign out. No
 * entry here is decorative.
 *
 * ⚠️ STRICTLY LIGHT. No `dark:` variants and no theme variables on the menu
 * surface: the sidebar is a fixed light panel and the menu has to match it
 * wherever it is portalled.
 */

type OpenModal = "settings" | "refer" | "bug" | null;

export function ProfileMenu({
  profile,
  planLabel,
  collapsed,
}: {
  profile: ProfileSummary | null;
  /** Already-formatted plan name, e.g. "Free". */
  planLabel: string;
  collapsed: boolean;
}) {
  const [modal, setModal] = useState<OpenModal>(null);
  const [confirmSignOutOpen, setConfirmSignOutOpen] = useState(false);
  const signingOutRef = useRef(false);

  /**
   * Open a modal AFTER the menu has finished closing.
   *
   * Radix restores focus to the trigger when the menu closes. Opening the dialog
   * in the same tick lets that restore run after the dialog has taken focus, which
   * leaves the dialog open with focus sitting behind it. One macrotask is enough
   * for the close to settle.
   */
  const openModal = (next: Exclude<OpenModal, null>) => {
    window.setTimeout(() => setModal(next), 0);
  };

  const name = profile?.name || profile?.email || "Your account";
  const initials = initialsFor(profile?.name ?? null, profile?.email ?? null);
  const [avatarFrom, avatarTo] = avatarGradientFor(profile?.id ?? name);

  /** Same flow the header's account menu uses: server sign-out, then the tab. */
  const handleSignOut = async () => {
    if (signingOutRef.current) return;
    signingOutRef.current = true;

    try {
      const response = await fetch("/auth/signout", {
        method: "POST",
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`sign out failed (${response.status})`);
      await broadcastBrowserSignOut();
      window.location.href = "/";
    } catch {
      signingOutRef.current = false;
      toast.error("We couldn't sign you out. Please try again.");
      throw new Error("sign out failed");
    }
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`Open profile menu for ${name}`}
            title={collapsed ? name : undefined}
            className={`flex w-full items-center gap-2.5 rounded-xl p-1.5 text-left transition-colors hover:bg-[#f8fafc] outline-none focus-visible:ring-2 focus-visible:ring-[#3385f9]/35 ${
              collapsed ? "justify-center" : ""
            }`}
          >
            <Avatar className="h-8 w-8 shrink-0 ring-1 ring-slate-200">
              {profile?.avatarUrl ? (
                <AvatarImage
                  src={profile.avatarUrl}
                  alt=""
                  referrerPolicy="no-referrer"
                  className="object-cover"
                />
              ) : null}
              <AvatarFallback
                className="text-[11px] font-semibold text-white"
                style={{ background: `linear-gradient(135deg, ${avatarFrom}, ${avatarTo})` }}
              >
                {initials ?? "M"}
              </AvatarFallback>
            </Avatar>
            {!collapsed && (
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-semibold text-[#111827]">
                  {name}
                </span>
                <span className="block truncate text-[11px] text-slate-500">
                  {planLabel} plan
                </span>
              </span>
            )}
          </button>
        </DropdownMenuTrigger>

        <DropdownMenuContent
          side="right"
          align="end"
          sideOffset={10}
          className="w-64 rounded-2xl border border-slate-200 bg-white p-1.5 text-[#111827] shadow-lg"
        >
          {/* Header: who you are signed in as. */}
          <div className="flex items-center gap-3 px-2.5 py-2.5">
            <Avatar className="h-9 w-9 shrink-0 ring-1 ring-slate-200">
              {profile?.avatarUrl ? (
                <AvatarImage
                  src={profile.avatarUrl}
                  alt=""
                  referrerPolicy="no-referrer"
                  className="object-cover"
                />
              ) : null}
              <AvatarFallback
                className="text-[11px] font-semibold text-white"
                style={{ background: `linear-gradient(135deg, ${avatarFrom}, ${avatarTo})` }}
              >
                {initials ?? "M"}
              </AvatarFallback>
            </Avatar>
            <div className="min-w-0">
              <p className="truncate text-[13px] font-semibold text-[#111827]">{name}</p>
              <p className="truncate text-[11px] text-slate-500">
                {profile?.email || `${planLabel} plan`}
              </p>
            </div>
          </div>

          <DropdownMenuSeparator className="my-1 bg-slate-200/80" />

          <DropdownMenuItem
            onSelect={() => openModal("settings")}
            className="cursor-pointer gap-2.5 rounded-xl px-2.5 py-2 text-[13px] text-[#1f2937] focus:bg-[#f8fafc] focus:text-[#111827] [&_svg]:text-slate-500"
          >
            <Settings className="h-4 w-4" aria-hidden="true" />
            <span>Settings</span>
          </DropdownMenuItem>

          <DropdownMenuItem
            onSelect={() => openModal("bug")}
            className="cursor-pointer gap-2.5 rounded-xl px-2.5 py-2 text-[13px] text-[#1f2937] focus:bg-[#f8fafc] focus:text-[#111827] [&_svg]:text-slate-500"
          >
            <Bug className="h-4 w-4" aria-hidden="true" />
            <span>Report a bug</span>
          </DropdownMenuItem>

          <DropdownMenuItem
            onSelect={() => openModal("refer")}
            className="cursor-pointer gap-2.5 rounded-xl px-2.5 py-2 text-[13px] text-[#1f2937] focus:bg-[#f8fafc] focus:text-[#111827] [&_svg]:text-slate-500"
          >
            <Gift className="h-4 w-4" aria-hidden="true" />
            <span>Invite friends</span>
          </DropdownMenuItem>

          <DropdownMenuItem
            asChild
            className="cursor-pointer gap-2.5 rounded-xl px-2.5 py-2 text-[13px] text-[#1f2937] focus:bg-[#f8fafc] focus:text-[#111827] [&_svg]:text-slate-500"
          >
            <Link href="/docs">
              <BookOpen className="h-4 w-4" aria-hidden="true" />
              <span>Documentation</span>
            </Link>
          </DropdownMenuItem>

          <DropdownMenuSeparator className="my-1 bg-slate-200/80" />

          <DropdownMenuItem
            variant="destructive"
            onSelect={(event) => {
              event.preventDefault();
              setConfirmSignOutOpen(true);
            }}
            className="cursor-pointer gap-2.5 rounded-xl px-2.5 py-2 text-[13px]"
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
            <span>Sign out</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <SettingsModal
        open={modal === "settings"}
        onOpenChange={(next) => setModal(next ? "settings" : null)}
        profile={profile}
        planLabel={planLabel}
      />

      <ReferEarnModal
        open={modal === "refer"}
        onOpenChange={(next) => setModal(next ? "refer" : null)}
        profile={profile}
      />

      <ReportBugModal
        open={modal === "bug"}
        onOpenChange={(next) => setModal(next ? "bug" : null)}
        profile={profile}
      />

      <ConfirmDialog
        open={confirmSignOutOpen}
        onOpenChange={setConfirmSignOutOpen}
        title="Sign out of Mavly?"
        description="You'll be signed out of this device and returned to the home page."
        confirmLabel="Sign out"
        cancelLabel="Cancel"
        confirmClassName="bg-primary text-primary-foreground hover:bg-[var(--brand-blue-hover)]"
        onConfirm={handleSignOut}
      />
    </>
  );
}
