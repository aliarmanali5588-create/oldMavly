# Mavly 3D Studio — implementation report

Date: 2026-11-26
Branch: `main`
Status: implemented in the working tree; no commit created.

## Outcome

Mavly now has two website generation modes behind one engine:

- **Standard** remains the default. Omitting `generationMode` leaves the existing prompt, source set, worker path, credits, snapshots, verification, preview and deployment behavior unchanged.
- **3D Studio** is an opt-in website mode. It adds server-authored creative direction, a validated blueprint, a customer-project dependency patch, a deterministic 3D feature scaffold, asset validation, visual-QA repair evidence and a bounded performance check. The existing engineering agent still writes the site; no second worker, queue, executor, provider, snapshot system or deployment path was added.

## Mode contract and validation

Typed contract: `generationMode: "standard" | "3d"`.

- `src/lib/generation/strategies/types.ts` defines the shared mode and strategy contract.
- `src/lib/generation/strategy-router.ts` validates at the server boundary with `parseGenerationMode`; unknown values are rejected, omitted values become `standard`.
- `src/lib/vcaas.ts` and `src/lib/vcaas-types.ts` carry the optional mode on `projects.launch` and `agent.start`.
- `src/lib/mavly/api.ts` re-validates the mode, rejects `3d` for non-website and Android projects, and persists it in the existing `project_runs.generation_manifest` via `setRunManifest`. No database migration was added.
- `src/lib/mavly/run-agent.ts` reads the mode from the checkpoint and uses it for every resume/retry. Completion and failure events record it.
- `src/lib/observability/events.ts` allows only the validated mode string and bounded strategy metadata; no prompt or source is logged.

## Frontend

- `src/components/prompt/ThreeDModeButton.tsx` is a local, controlled composer toggle.
- `src/components/builder/BuilderDashboard.tsx` owns the toggle state, includes the mode in the launch fingerprint and launch/start requests, clears it when switching to Android, and hands it to the workspace via `vibebuild:pendingMode:<projectId>`.
- `src/app/project/[projectId]/page.tsx` reads that pending mode and includes it in the initial `agent.start` payload.
- Figma and GitHub entry points were not changed or removed.

## 3D strategy

New files under `src/lib/generation/strategies/3d/`:

- `creative-director.ts`: bounded, category-specific direction (automotive, SaaS, ecommerce, hospitality, portfolio, architecture, other).
- `blueprint.ts`: deterministic section/scene/asset plan with fail-closed path and source validation.
- `experience-library/`: curated hero, scene, product-showcase, interaction, transition and effect patterns, now composed into the 3D brief through `experience-library/index.ts`.
- `dependency-manager.ts`: inspects the generated project's real `package.json` and npm lockfile, reuses compatible declared dependencies, adds only missing pinned packages, refuses non-registry sources and incompatible React, and preserves scripts/workspaces/packageManager/engines/overrides.
- `asset-service.ts`: validates persisted https image references; never invents a URL or stores binaries in text-only `project_files`.
- `builder.ts`: emits `src/features/3d/{scenes,models,materials,animations,interactions,transitions,fallbacks,effects}` with lazy hero loading, WebGL fallback, reduced-motion handling, GSAP timeline and `motion/react` section reveal.
- `visual-qa.ts`: honest static evidence plus runtime-sandbox evidence; failures become bounded repair context for the existing planner, never a new executor.
- `performance.ts`: bounded DPR, lazy scenes, resource disposal, file count and source-byte limits.
- `index.ts`: composes direction → blueprint → dependency patch → assets → scaffold → QA metadata.

`strategies/standard/index.ts` is a deliberate no-op adapter. The Standard implementation remains `src/lib/ai/agent.ts`; `AgentGenerationInput.generationMode` only adds 3D instruction blocks for website runs and leaves Standard prompts unchanged.

## Dependency isolation

The root packages already installed by the user were preserved; nothing was reinstalled:

| Package | Version | Peer check |
| --- | --- | --- |
| `motion` | 14.14.0 | React ^18 or ^19 |
| `three` | 0.187.0 | ESM/CJS exports plus `./addons` |
| `@react-three/fiber` | 9.8.2 | React/react-dom >=19 <19.4, three >=0.156 |
| `@react-three/drei` | 10.7.9 | Fiber ^9, React ^19, three >=0.159 |
| `gsap` | 3.15.1 | no peers |

React and react-dom 19.3.1 satisfy every peer range. A static scan of platform TypeScript, excluding strings that represent generated customer source, found no Mavly platform import of `three`, `motion`, `gsap`, `@react-three/fiber` or `@react-three/drei`. The 3D imports exist only in generated customer files.

Installation remains inside the existing isolated runtime sandbox. Because the 3D patch changes `package.json` without regenerating the lockfile, `detectRuntimeProject` now marks the lockfile stale and `installCommand` uses `npm install --ignore-scripts --no-audit --no-fund --no-progress` instead of `npm ci`. Registry-source allowlisting and script disabling still apply. Details are in `docs/3d-studio-dependencies.md`.

The 13 `npm audit` findings were inspected, not auto-fixed. They are in `@typescript-eslint/*`, `e2b`/`glob`/`minimatch` and `@vercel/sandbox` tooling, not in the 3D packages or generated app runtime. `npm audit fix` was deliberately not run because it would change unrelated sandbox/tooling lockfile entries.

## Verification performed

Permitted static checks only, as required by `AGENTS.md`:

- Read the existing generation, worker, sandbox, storage, preview and UI contracts before editing.
- Confirmed the mode is validated at both API entry points and persisted through the existing run checkpoint.
- Confirmed the strategy call site, visual-QA evidence fold-in, performance-budget failure path, completion/failure event payloads and helper signatures are coherent.
- Fixed a stale test import and wired the previously orphaned asset-service and experience-library modules into the 3D brief.
- Confirmed generated scaffold imports resolve to emitted files and that platform source does not import the 3D packages.
- Reviewed `git status` and `git diff --stat`; unrelated user changes were left alone.

Not run, per the repository's non-negotiable verification policy: `npm test`, lint, typecheck, build, dev server, browser automation and live generation. No live 3D website, sandbox install or rendered preview was produced. The human developer must run those checks before merge.

## Working tree

Modified tracked files:

- `src/app/project/[projectId]/page.tsx`
- `src/components/builder/BuilderDashboard.tsx`
- `src/lib/ai/agent.ts`
- `src/lib/mavly/api.ts`
- `src/lib/mavly/run-agent.ts`
- `src/lib/observability/events.ts`
- `src/lib/runtime-sandbox/policy.ts`
- `src/lib/runtime-sandbox/service.ts`
- `src/lib/runtime-sandbox/types.ts`
- `src/lib/vcaas-types.ts`
- `src/lib/vcaas.ts`

New files: the strategy tree, `strategy-router.ts`, `ThreeDModeButton.tsx`, `tests/three-d-studio.test.ts`, `docs/3d-studio-dependencies.md` and this report. No commit was created and no external delivery was made.
