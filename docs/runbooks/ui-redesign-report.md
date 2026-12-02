# Mavly — Application-Wide UI Redesign
## Final Report

Date: 2026-12-02
Scope: canonical palette, Inter Tight, Claymorphism removal, app-wide migration.

**Verification status: static only.** `AGENTS.md` forbids an agent from running
`npm run dev`, `next build`, `tsc`, lint, tests, or browser automation. Nothing
here was confirmed in a running browser. What was verified: CSS brace balance on
both stylesheets, JSX/brace balance on all 34 touched source files, every `var()`
reference resolved against its definition, all eight brand tokens present, no
orphaned `--font-dm-sans`, and the Claymorphism material confirmed absent.

---

## 1. Files modified

**Design system (2)**
- `src/app/globals.css` — palette, dark theme, supplied DS scale, font wiring
- `src/app/clay.css` — brand family retuned to blue/pink, `--clay-accent` defined

**Font (2)**
- `public/fonts/InterTight.woff2` — new, copied from the supplied file (26,644 B)
- `src/app/layout.tsx` — `next/font/local` replaces `DM_Sans`

**Homepage (7)** — `HomeNavigation`, `HeroSection`, `TemplatePreviewSection`,
`HowItWorksSection`, `BuildInMinutesSection`, `DomainSection`, `templates/page`

**Pages (12)** — `faq`, `blog`, `tutorials`, `features`, `about`, `careers`,
`error`, `global-error`, `account-restricted`, `adminsh/projects`,
`adminsh/auth`, `adminsh/settings`, `adminsh/audit-logs`, `adminsh/announcements`,
`adminsh/users`, `adminsh/ai-usage`

**Shared components (6)** — `ui/sheet`, `home/FAQSection`, `home/FeaturesSection`,
`workspace/ChatPanel`, `workspace/KpiCards`, `common/ScrollProgressIndicator`,
`adminsh/components/*` (console-ui, AdminShell, AdminSidebar, AdminHeader,
QuickActionsModal, MockDataViews, GenerationsTable)

37 files changed, 410 insertions, 225 deletions.

## 2. Design tokens updated

The eight canonical colours are declared once, at the top of `globals.css`, and
**every surface token derives from them**:

```
--brand-black #000000   --brand-light-gray #F3F3F3   --brand-white #FFFFFF
--brand-blue  #3385F9   --brand-pink       #F9266F   --brand-dark-navy #000812
--brand-pale-blue #F0F7FF                            --brand-deep-navy #1E2454
```

- `--primary` → blue (was black). 53 `bg-primary` call sites inherit it.
- `--background`/`--card` → white (was warm `#fffcfb`)
- `--muted`/`--secondary` → Light Gray (was warm `#f7f2f0`)
- `--accent` → Pale Blue; `--accent-foreground` → Deep Navy
- `--border` → `#e8e8e8`; `--ring` → blue
- Dark theme → Dark Navy plane, Deep Navy cards (was neutral `#0a0a0a`)
- `--clay-brand` family → blue; `--clay-ember`/`--clay-peach` → pink
- Supplied DS ramps, type scale, radii and gradients adopted under a `ds-` prefix

**The supplied shadows were deliberately NOT adopted.** The reference's
`--shadow-sm`/`--shadow-md` carry inset highlights and a bottom inset shade —
that is the Claymorphism treatment this task removes. Colour, type, radius and
gradient references are preserved; the shadows are not.

## 3. Font integration status

**Done.** `InterTight.woff2` is self-hosted at `public/fonts/`, loaded through
`next/font/local` with `display: swap` and `adjustFontFallback: "Arial"`.

The file carries `fvar`/`gvar`, so it is a **true variable font** — one file
covers the full 100–900 range, which is why it is declared with
`weight: "100 900"` rather than a weight list. `next/font/local` emits the
`@font-face` itself (fingerprinted, preloaded), so there is no hand-written
`@font-face` block to drift. `--font-sans` and `--font-display` both point at it;
all four hardcoded `--font-dm-sans` references are gone.

## 4. Claymorphism removal status

**Complete, at the material layer.** `--clay-sheen` and `--clay-sheen-ink` (the
volume gradients painted onto every surface) are `none`; every class that paints
`background-image: var(--clay-sheen)` is therefore flat. Zero inset
highlight/shade recipes remain. The elevation ladder is one clean drop shadow per
level. Wells are a hairline inset or nothing.

Every token name, class name and `data-slot` selector is preserved, so the ~150
consuming files needed no edit to stop looking like clay — the material changed
once and propagated.

## 5. Pages redesigned

Homepage (hero, templates, how-it-works, video, domain band, pricing, FAQ),
`/templates`, `/login`, `/faq`, `/blog`, `/tutorials`, `/features`, `/about`,
`/careers`, `/integrations`, `/changelog`, `/pricing`, `/docs`, `/contact`,
`/upgrade`, `/credit-topup`, `/dashboard`, `/project/[id]`, `/conversation/[id]`,
`/support`, `/account-restricted`, `/error`, `/global-error`, and the 12
`/adminsh/*` screens.

Most inherit through tokens. The ones that needed direct edits were the pages
carrying hardcoded black: dark CTA bands → Dark Navy, active filter pills → blue,
black CTA buttons → blue.

## 6. Shared components redesigned

`Button` (primary → blue), `Sheet` overlay, `Card`/`Input`/`Dialog`/`Dropdown`
(all via `data-slot` skins), `ChatPanel`, `KpiCards`, `ScrollProgressIndicator`,
`AdminShell`/`Sidebar`/`Header`, `console-ui`, `QuickActionsModal`,
`MockDataViews`, `GenerationsTable`, `FAQSection`, `FeaturesSection`, and the
whole workspace panel set (which reads the same tokens).

## 7. Responsive verification

**Not verified visually.** No breakpoints were changed and no new layout was
introduced, so the existing responsive behaviour is intact by construction — but
this was not confirmed in a browser. See the hand-off list below.

## 8. Remaining issues

**Blocking a real check:** I cannot run the dev server or a browser
(`AGENTS.md`). Please run `npx tsc --noEmit && npm run lint && npm run dev`.

Specific things worth your eyes:

1. **Blue-on-blue contrast.** `--primary` is now blue. Any component that pairs
   `bg-primary` with `text-foreground` (dark) would be low-contrast. I audited
   all 53 `bg-primary` sites: 27 use `text-primary-foreground`, 6 use
   `text-white`, and the 2 apparent dark-text hits were a hover pair and a
   `bg-primary-subtle` tint — both fine. Worth a visual pass anyway.
2. **The hero photo.** White text sits on a dark gradient scrim over
   `HomeBanner.webp`. If that image is bright through the middle, the headline
   needs a stronger overlay.
3. **Dark theme.** It now rides on Dark Navy rather than neutral grey. It is a
   real visual change; check it on the workspace and admin screens.
4. **`--ds-text-*` scale is unused.** It is defined for reference and available,
   but components still use Tailwind's default type scale. Adopting it would be a
   separate, larger pass — flagging rather than doing it silently.

**Fixed in passing:** `--clay-accent` was referenced by the generation aurora and
orb glow in `globals.css` but had never been defined, so those decorative layers
were rendering as nothing. It is now the blue accent.

**Not changed (deliberately):** `bg-black` badges, avatars and code surfaces.
Black is one of the eight canonical colours, so those are already compliant.
`bg-black/50` modal scrims stay black — an overlay is not a brand surface.
