# 3D Studio dependency and security notes

## Root install (platform development only)

The Mavly root already declares the verified 3D toolchain:

| Package | Installed version | Peer requirements |
| --- | --- | --- |
| `motion` | 14.14.0 | React ^18 or ^19 |
| `three` | 0.187.0 | none; exports ESM/CJS plus `./addons` |
| `@react-three/fiber` | 9.8.2 | React/react-dom >=19 <19.4, three >=0.156 |
| `@react-three/drei` | 10.7.9 | Fiber ^9, React ^19, three >=0.159 |
| `gsap` | 3.15.1 | none |

React and react-dom 19.3.1 satisfy every peer range. No platform source imports
these packages; the root entries are development/build dependencies only. The
isolation rule is enforced by the customer-project dependency manager: it edits
a generated project's `package.json`, and installation happens inside the
existing isolated runtime sandbox with `npm ci/install --ignore-scripts`.

`three@0.187.0` resolves to `build/three.cjs` for CommonJS and
`build/three.module.js` for ESM; `three/addons/*` maps to `examples/jsm/*`.
Generated code should import from `three` and `three/addons/...`, never from a
hardcoded `node_modules` path.

## Customer-project dependency manager

`src/lib/generation/strategies/3d/dependency-manager.ts`:

- parses the generated project's real `package.json` and lockfile;
- reuses compatible registry dependencies already in the project;
- adds only the five pinned 3D packages when missing;
- refuses non-registry specs using the existing runtime source policy;
- fails closed when React is outside Fiber 9's peer range;
- preserves scripts, workspaces, packageManager, engines and overrides;
- never writes to the Mavly root manifest and never runs `npm install` itself.

When the manifest gains a dependency that the committed lockfile does not
contain, `detectRuntimeProject` marks the lockfile stale and the isolated
installer uses `npm install --ignore-scripts` instead of `npm ci`. Lifecycle
scripts remain disabled and the registry-source allowlist still applies.

## npm audit findings (13, inspected 2026-11-26)

`npm audit --json` reports 9 moderate and 4 high findings. None involve
`motion`, `three`, `@react-three/fiber`, `@react-three/drei` or `gsap`.

- **High (4):** `@vercel/sandbox` is affected through `@vercel/oidc` and
  `@vercel/cli-config`'s nested `zod` (<4.6.6, memory exhaustion on oversized
  constrained collections). This is the platform's isolated runtime provider,
  not a generated customer project dependency.
- **Moderate (9):** `e2b` through `glob` (AbortSignal cancellation bypass) and
  `minimatch` (globparts amplification DoS); the TypeScript ESLint toolchain
  through the same `minimatch` advisory. These affect developer tooling and
  sandbox provider clients, not the 3D packages or generated app runtime.

`npm audit fix` was deliberately not run: it would change unrelated lockfile
entries (including the sandbox provider toolchain) without a separate review.
The fixes are tracked by the owning dependencies, not by this feature.
