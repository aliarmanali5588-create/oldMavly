"use client";

import { BotIcon, EraserIcon, SlidersHorizontalIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useT } from "@/i18n";
import { usePrice } from "@/components/credits/CreditsProvider";

export interface RunOptionsMenuProps {
  disabled?: boolean;
  onClearContext?: () => void | Promise<void>;
  clearContextDisabled?: boolean;
  betaV2?: { checked: boolean; onChange: (checked: boolean) => void };
}

export function RunOptionsMenu({
  disabled,
  onClearContext,
  clearContextDisabled,
  betaV2,
}: RunOptionsMenuProps) {
  const t = useT();
  const price = usePrice();
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 shrink-0"
              disabled={disabled}
              aria-label={t("workspace.chat.runOptions.button")}
            >
              <SlidersHorizontalIcon className="size-4" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{t("workspace.chat.runOptions.button")}</TooltipContent>
      </Tooltip>

      <DropdownMenuContent align="start" className="w-72">
        <div className="flex items-start gap-2 px-2 py-2 text-sm">
          <BotIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
          <p>
            Model selection and fallback are not available. Engineering
            generation is currently disabled until provider account access is verified.
          </p>
        </div>
        {betaV2 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem
              checked={betaV2.checked}
              onCheckedChange={(checked) => betaV2.onChange(checked === true)}
              className="flex-col items-start gap-0.5"
            >
              <span>{t("engineV2.create.toggle")}</span>
              <span className="text-muted-foreground text-xs">
                {t("engineV2.create.toggleHint", {
                  total: price(["MONTHLY_PROJECT_FEE", "MONTHLY_HOSTING_FEE"], "v2"),
                  project: price("MONTHLY_PROJECT_FEE", "v2"),
                  hosting: price("MONTHLY_HOSTING_FEE", "v2"),
                })}
              </span>
            </DropdownMenuCheckboxItem>
          </>
        ) : null}
        {onClearContext ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={clearContextDisabled}
              onSelect={() => void onClearContext()}
              className="flex-col items-start gap-0.5"
            >
              <span className="inline-flex items-center gap-1.5">
                <EraserIcon className="size-3.5" aria-hidden />
                {t("workspace.chat.runOptions.clearContext")}
              </span>
              <span className="text-muted-foreground text-xs">
                {t(
                  clearContextDisabled
                    ? "workspace.chat.runOptions.clearContextWhileRunning"
                    : "workspace.chat.runOptions.clearContextHint",
                )}
              </span>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

