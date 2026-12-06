"use client";

import * as React from "react";
import { Box, HomeIcon, Mic, Paperclip, Pencil, Plus, Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";
import { IconButton, SendButton } from "@/components/ui/icon-button";
import { Chip } from "@/components/ui/chip";
import { Segmented } from "@/components/ui/segmented";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { PromptBox } from "@/components/ui/prompt-box";
import { SidebarItem } from "@/components/ui/sidebar-item";

/**
 * /ui — DEV-ONLY component gallery: every component in every state
 * (default, hover, focus, active, disabled, loading) in light mode.
 * The route renders nothing in production.
 */
const isProd = process.env.NODE_ENV === "production";

function Row({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-12">
      <h2 className="mb-4 text-lg font-semibold tracking-[-0.02em] text-[var(--ink)]">{title}</h2>
      <div className="flex flex-wrap items-center gap-3">{children}</div>
    </section>
  );
}

function SegmentedDemo() {
  const [value, setValue] = React.useState("preview");
  return (
    <Segmented
      aria-label="Preview or dashboard"
      value={value}
      onChange={setValue}
      options={[
        { value: "preview", label: "Preview" },
        { value: "dashboard", label: "Dashboard" },
      ]}
    />
  );
}

function SwitchDemo() {
  const [on, setOn] = React.useState(false);
  return <Switch checked={on} onCheckedChange={setOn} aria-label="Demo switch" />;
}

function PromptBoxDemo({ variant }: { variant: "home" | "dashboard" }) {
  const [value, setValue] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  return (
    <div className="max-w-2xl">
      <PromptBox
        variant={variant}
        compact={variant === "dashboard"}
        value={value}
        onValueChange={setValue}
        onSubmit={() => {
          setLoading(true);
          window.setTimeout(() => setLoading(false), 1200);
        }}
        canSubmit={value.trim().length > 0}
        loading={loading}
        placeholder="Describe the website you want to build..."
        mic={{ show: variant === "home" }}
        onAdd={() => undefined}
      />
    </div>
  );
}

function Gallery() {
  return (
    <main className="mx-auto max-w-4xl px-8 py-16">
      <h1 className="mb-2 text-3xl font-semibold tracking-[-0.04em] text-[var(--ink)]">Mavly UI kit</h1>
      <p className="mb-12 text-sm text-[var(--muted)]">
        Every control in every state. One shape language, one palette, one icon set.
      </p>

      <Row title="Button — secondary / primary / soft / accent / danger / ghost">
        <Button variant="secondary">Secondary</Button>
        <Button variant="secondary" size="sm">Small</Button>
        <Button variant="secondary" size="lg">Large</Button>
        <Button>Primary (black glass)</Button>
        <Button loading>Primary loading</Button>
        <Button disabled>Primary disabled</Button>
        <Button variant="soft">Upgrade plan</Button>
        <Button variant="accent">Upgrade now</Button>
        <Button variant="destructive">Delete</Button>
        <Button variant="ghost">Share</Button>
        <Button variant="link">Text link</Button>
        <Button fullWidth>Full width</Button>
      </Row>

      <Row title="IconButton / SendButton (square, never circles)">
        <IconButton icon={Plus} aria-label="Add" tooltip="Add" />
        <IconButton icon={Mic} aria-label="Dictate" tooltip="Speech to text" variant="secondary" />
        <IconButton icon={Paperclip} aria-label="Attach" tooltip="Attach" variant="secondary" />
        <IconButton icon={Pencil} aria-label="Edit" tooltip="Visual edit" variant="soft" />
        <IconButton icon={Plus} aria-label="Disabled" disabled />
        <SendButton aria-label="Send" />
        <SendButton aria-label="Disabled" disabled />
        <SendButton aria-label="Loading" loading />
      </Row>

      <Row title="Chip / Badge">
        <Chip icon={Box}>3D Mode</Chip>
        <Chip icon={Box} selected>3D Mode selected</Chip>
        <Chip icon={Sparkles} disabled>Disabled</Chip>
        <Badge>Badge</Badge>
        <Badge variant="accent">Accent</Badge>
        <Badge variant="promo">80% OFF</Badge>
        <Badge variant="success">Success</Badge>
      </Row>

      <Row title="Segmented (sliding thumb) / Switch (black when on)">
        <SegmentedDemo />
        <SwitchDemo />
      </Row>

      <Row title="Input">
        <div className="grid w-full max-w-sm gap-3">
          <Input placeholder="Email address" />
          <Input placeholder="Invalid" aria-invalid />
          <Input placeholder="Disabled" disabled />
        </div>
      </Row>

      <Row title="Card">
        <Card className="w-full max-w-sm">
          <CardHeader>
            <CardTitle>Card title</CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-[var(--text)]">
            A white glass card — 24px radius, hairline border, top highlight.
          </CardContent>
        </Card>
        <Card className="ui-card--peach w-full max-w-sm">
          <CardContent className="text-sm">Peach highlight card (one per page).</CardContent>
        </Card>
      </Row>

      <Row title="SidebarItem">
        <div className="flex flex-col gap-2 rounded-2xl bg-white p-4">
          <SidebarItem icon={HomeIcon} label="Home" active />
          <SidebarItem icon={Sparkles} label="Projects" />
        </div>
      </Row>

      <Row title="PromptBox (home / dashboard)">
        <div className="grid gap-8">
          <PromptBoxDemo variant="home" />
          <PromptBoxDemo variant="dashboard" />
        </div>
      </Row>
    </main>
  );
}

export default function UIPage() {
  if (isProd) {
    return (
      <div className="grid min-h-screen place-items-center text-sm text-[var(--muted)]">
        Not found
      </div>
    );
  }
  return <Gallery />;
}
