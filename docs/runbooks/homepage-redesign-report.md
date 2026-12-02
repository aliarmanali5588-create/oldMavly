# Mavly Homepage Redesign — Implementation Report

Date: 2026-12-02
Scope: homepage `/`, new `/templates` route, Claymorphism removal, global CSS.

**Verification status: static only.** `AGENTS.md` forbids an agent from running
`npm run dev`, `next build`, `tsc`, lint, tests, or browser automation. Nothing
below was confirmed in a running browser. What was checked: JSX/brace balance on
every touched file, every import resolved against its module's real exports,
prop signatures matched, spec counts (5 cards, 3 cards, 1 textarea, dropdown
item lists) verified by grep, and the CSS token/class/slot inventory diffed
against `HEAD` to prove nothing was dropped.

---

## Files modified

| File | Change |
|---|---|
| `src/app/clay.css` | **Rewritten.** The Claymorphism material replaced with a flat system. Same token names, same class names, same `data-slot` selectors — flat values. |
| `src/app/globals.css` | Appended the supplied visual-system rules (`--color-blue`, scrollbars, `img` select, `::selection`, button focus, `.shine` + `@keyframes shine`). |
| `src/components/home/MarketingHome.tsx` | Rewritten section order. |
| `src/components/home/HomeNavigation.tsx` | Rewritten: Product/Resources dropdowns, Pricing scroll, Log in / Get started. |
| `src/components/home/HeroSection.tsx` | Rewritten: `HomeBanner.webp` background, one chat panel, no OAuth buttons. |
| `src/components/common/MarketingPageShell.tsx` | Dropped the clay-era ambient texture; flat white shell. |
| `src/app/login/login-screen.tsx` | **One line:** import path for the login backdrop. No markup, no logic, no styling change. |

## Components created

- `src/components/home/TemplatePreviewSection.tsx` — 5 placeholders + "Explore more templates"
- `src/components/home/HowItWorksSection.tsx` — 3 cards, supplied copy verbatim
- `src/components/home/BuildInMinutesSection.tsx` — video placeholder frame
- `src/components/home/DomainSection.tsx` — dark band, blue glow, illustrative search
- `src/components/home/LoginShowcaseBackground.tsx` — the old showcase backdrop, moved out so `/login` keeps it

## New route

- `src/app/templates/page.tsx` — placeholder page, shares the marketing shell

---

## How Claymorphism was removed

Clay was not a set of component styles — it was a **token layer** that 152 files
consume through CSS variables and `data-slot` selectors. Rewriting 152 files
would have been the largest possible way to break this codebase.

Instead the material changed at its source. `--clay-sheen` and
`--clay-sheen-ink` (the volume gradients painted onto every surface) are now
`none`; the elevation ladder is one clean drop shadow per level instead of
stacked ambient + contact + inner-highlight + inner-shade; wells are a hairline
inset instead of a moulded cavity; radii tightened. Every existing class and
token still resolves, so no page needed an edit to stop looking like clay.

Verified: the token inventory, class inventory and `data-slot` inventory are
identical to `HEAD` (53→54 tokens, 23→23 classes, 58→58 slots; the extra token is
`--clay-r-pill` promoted from inline). Zero hardcoded `inset 0` shadow recipes
exist anywhere in `.tsx` files, so nothing bypasses the layer.

---

## Spec compliance

| # | Requirement | Status |
|---|---|---|
| 2 | Nav: logo / Product / Resources / Pricing / Log in / Get started | done |
| 2 | Product → Templates, Core Features, Domains | done; only Templates is a link |
| 2 | Resources → FAQ, Help Center | done; both placeholders |
| 2 | Pricing has no dropdown, smooth-scrolls to pricing | done |
| 3 | `HomeBanner.webp` as hero background | done, `object-cover`, unmodified file |
| 3 | Exactly one chat input | done (1 `<textarea>` on the page) |
| 3 | Google/GitHub buttons removed from homepage only | done; `/login` retains all 4 |
| 4 | 5 template placeholders + "Explore more templates" → `/templates` | done |
| 5 | `/templates` route exists and is reachable | done |
| 6 | How It Works: 3 cards, supplied copy, empty image frames | done |
| 7 | Build in minutes / "See Webild In Action" / video frame only | done, no `<video>` |
| 8 | Domain section: dark, blue glow, centred, illustrative input | done, non-functional by design |
| 9 | Claymorphism removed application-wide | done at the token layer |
| 10–11 | Supplied global CSS | done, deduplicated into one block |
| 13 | No backend / AI / auth / schema / infra changes | done |
| 14 | Responsive | breakpoints set; **not visually verified** |

---

## Judgement calls you should know about

1. **Placeholders are labelled, not faked.** Core Features, Domains, FAQ and Help
   Center render as disabled items with a "Soon" tag. A menu entry that
   navigates to a 404 is worse than one that says it is not ready.

2. **The domain search is not an input.** It is a `<div>` with `aria-disabled`,
   and the "Search" affordance is a `<span>`, not a `<button>`. A button that
   cannot act is a lie about the page.

3. **No attach control in the hero composer.** The dashboard can attach files
   because it has a project to upload to; the hero has none until the
   conversation exists. The control was omitted rather than shipped dead.

4. **The hero chat is wired, not decorative.** It posts to the existing
   `/api/conversations` with the same payload shape the dashboard uses
   (`title`, `message`, `clientRequestId`, `preferredProjectType`,
   `preferredLanguage`). On 401 it parks the prompt in `sessionStorage` and
   sends the visitor to `/login`; the prompt is restored on return.

5. **`/login` needed one line.** It imported `HeroShowcaseBackground` from
   `HeroSection`, which no longer has it. Rather than leave a broken import or
   edit `/login`'s markup, the backdrop moved to its own module verbatim and only
   the import path changed.

6. **Old sections are unmounted, not deleted.** `ProductShowcaseSection`,
   `FeaturesSection`, `PromotionalVideoSection` and `AmbientTypographyBackground`
   are no longer rendered on the homepage. Their files are untouched and nothing
   else imports them.

7. **`--color-blue` is an accent, not the brand.** It drives selection and the
   domain glow only. `--primary` is still `#000000`; verified no component uses
   the blue as a brand colour.

---

## Not verified — please run before merge

```bash
npx tsc --noEmit
npm run lint
npm run dev     # then look at / and /templates
```

Specifically worth your eyes:

- **Hero legibility.** The banner is a photo; white text sits on a dark gradient
  overlay. If the supplied image is bright in the middle, the headline may need a
  stronger scrim.
- **Dropdown positioning** at tablet widths, and the mobile sheet.
- **Domain glow** intensity — it is three blurred radial layers and will read
  differently on a wide monitor than in a narrow window.
- **The `.shine` animation** is defined but not applied to anything yet; it is
  available for the reference's shimmer if you want it on a heading.

## Known gaps

- Template cards and How It Works image frames are intentionally empty.
- Video frame has no player.
- Domain search has no behaviour.
- `/templates` has no catalogue.
