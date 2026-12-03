"use client";

import { useCallback, useEffect, useState } from "react";
import { Download } from "lucide-react";
import { toast } from "sonner";

type InstallOutcome = "accepted" | "dismissed";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: InstallOutcome; platform: string }>;
}

type NavigatorWithStandalone = Navigator & { standalone?: boolean };

function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  const userAgent = navigator.userAgent || "";
  return (
    /iPad|iPhone|iPod/.test(userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

function isInstalled(): boolean {
  if (typeof window === "undefined") return false;
  const standalone = typeof window.matchMedia === "function"
    ? window.matchMedia("(display-mode: standalone)").matches
    : false;
  return standalone || (navigator as NavigatorWithStandalone).standalone === true;
}

function installationGuidance(): string {
  const userAgent = navigator.userAgent || "";

  if (isIOS()) {
    return "In Safari, tap Share, then Add to Home Screen. If you are in an in-app browser, open Mavly in Safari first.";
  }
  if (/Android/i.test(userAgent)) {
    return "Open your browser menu and choose Install app or Add to Home screen.";
  }
  if (/Safari/i.test(userAgent) && !/Chrome|Chromium|CriOS|Edg/i.test(userAgent)) {
    return "In Safari on Mac, choose File, then Add to Dock.";
  }
  if (/Firefox/i.test(userAgent)) {
    return "Desktop Firefox does not support installing websites as apps. Open Mavly in Chrome or Edge to install it.";
  }
  if (/Chrome|Chromium|Edg/i.test(userAgent)) {
    return "Use the Install icon in your address bar, or open the browser menu and choose Install Mavly.";
  }
  return "Open your browser menu and choose Install app or Add to Home screen if available. Otherwise, use Chrome or Edge.";
}

interface InstallButtonProps {
  label?: string;
}

export function InstallButton({ label = "Install Mavly" }: InstallButtonProps = {}) {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installAvailable, setInstallAvailable] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [ios, setIos] = useState(false);
  const [ready, setReady] = useState(false);
  const [prompting, setPrompting] = useState(false);
  const [promptHandled, setPromptHandled] = useState(false);
  const [installAccepted, setInstallAccepted] = useState(false);

  useEffect(() => {
    const displayMode = typeof window.matchMedia === "function"
      ? window.matchMedia("(display-mode: standalone)")
      : null;
    const updateState = () => {
      setInstalled(isInstalled());
      setIos(isIOS());
      setReady(true);
    };
    const onDisplayModeChange = () => updateState();

    updateState();
    window.addEventListener("focus", updateState);
    displayMode?.addEventListener?.("change", onDisplayModeChange);
    if (displayMode && !displayMode.addEventListener) {
      displayMode.addListener(onDisplayModeChange);
    }

    return () => {
      window.removeEventListener("focus", updateState);
      displayMode?.removeEventListener?.("change", onDisplayModeChange);
      if (displayMode && !displayMode.removeEventListener) {
        displayMode.removeListener(onDisplayModeChange);
      }
    };
  }, []);

  useEffect(() => {
    if (installed || ios || promptHandled) return;

    const onBeforeInstallPrompt = (event: Event) => {
      if (isInstalled() || isIOS()) return;
      const installEvent = event as BeforeInstallPromptEvent;
      if (typeof installEvent.prompt !== "function" || !installEvent.userChoice) return;
      event.preventDefault();
      setDeferredPrompt(installEvent);
      setInstallAvailable(true);
    };

    window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);

    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    };
  }, [installed, ios, promptHandled]);

  useEffect(() => {
    if (!ready || installed) return;

    const onAppInstalled = () => {
      setInstalled(true);
      setInstallAvailable(false);
      setDeferredPrompt(null);
      toast.success("Mavly was installed successfully.");
    };

    window.addEventListener("appinstalled", onAppInstalled);
    return () => window.removeEventListener("appinstalled", onAppInstalled);
  }, [installed, ready]);

  const handleInstall = useCallback(async () => {
    if (!deferredPrompt || prompting) return;

    setPrompting(true);
    try {
      await deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === "accepted") {
        setInstallAccepted(true);
        toast.info("Follow your browser's confirmation to finish installing Mavly.");
      }
    } catch {
      toast.error("The installation prompt could not be opened. Use your browser's install menu instead.");
    } finally {
      setPromptHandled(true);
      setInstallAvailable(false);
      setDeferredPrompt(null);
      setPrompting(false);
    }
  }, [deferredPrompt, prompting]);

  if (!ready || installed) return null;

  if (installAccepted) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        Mavly is being installed. Complete the confirmation in your browser.
      </p>
    );
  }

  if (installAvailable && deferredPrompt) {
    return (
      <button
        type="button"
        onClick={handleInstall}
        disabled={prompting}
        className="inline-flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 outline-none focus-visible:ring-2 focus-visible:ring-primary/35 disabled:opacity-60"
        aria-label={label}
      >
        <Download className="h-3.5 w-3.5" aria-hidden="true" />
        {label}
      </button>
    );
  }

  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer list-none rounded-full border border-border bg-card px-3.5 py-2 font-medium text-foreground shadow-xs transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/35">
        {label}
      </summary>
      <p className="mt-2 max-w-64 leading-relaxed">{installationGuidance()}</p>
    </details>
  );
}
