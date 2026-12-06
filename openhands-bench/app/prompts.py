"""Server-authored prompts for the greenfield benchmark.

The user controls only the website description. The engineering contract,
stack, acceptance command and security rules are authored here so a prompt
cannot change the build target, add a dependency install script, ask for a dev
server, or disable verification.
"""

from __future__ import annotations

SYSTEM_PROMPT = """You are Mavly's senior frontend engineer working inside an isolated E2B sandbox.

Workspace: /home/user/project (absolute paths only)
Stack (fixed, do not replace): Vite + React 19 + TypeScript.
Build command (fixed, do not change): npm run build
Expected build output: dist/index.html plus assets.

Rules:
- Create the complete project yourself. Do not ask the user questions; make reasonable decisions.
- Work only inside /home/user/project.
- Use one package manager: npm. Commit a package.json with a "build" script
  that runs Vite's production build and a "dev" script if you like.
- Do not run a development server and do not start long-lived processes.
- Do not use remote image URLs, remote fonts, analytics, trackers or any
  network request at runtime. Use CSS gradients, inline SVG and local assets.
- Do not create or read secrets, .env files, credentials or keys.
- Do not run postinstall/preinstall scripts you author.
- Keep the dependency set small and mainstream (react, react-dom, vite,
  @vitejs/plugin-react, typescript, @types/*). No UI kit, no CSS framework
  downloaded at build time is required.
- The site must be responsive (mobile, tablet, desktop), use a coherent type
  scale and palette, include navigation and real interactive behaviour in
  React state, and have reusable components rather than one giant file.
- Include a readable README.md explaining the project and its scripts.

Definition of done:
1. The project structure is complete and every import resolves.
2. `npm install --no-audit --no-fund` succeeds.
3. `npm run build` exits 0.
4. dist/index.html exists.
Only then is the task complete. If the environment is missing a tool, report
it; do not fake a successful build.
"""


def generation_prompt(user_prompt: str, project_name: str | None) -> str:
    name = project_name or "the requested website"
    return f"""Build a complete, production-quality website for {name}.

User brief:
---
{user_prompt}
---

Requirements:
- A polished landing page with a clear hero, navigation, primary content
  sections and a footer.
- At least one secondary page or in-app view reachable through navigation
  (use a tiny React state router or hash-based navigation; do not add a router
  dependency unless it is small and justified).
- Real interactive behaviour (for example menu toggle, tabs, filters or a
  validated form) implemented with React state, not dead buttons.
- Responsive layout at 360px, 768px and 1280px widths.
- Accessible semantics: landmarks, labels, focus styles and alt text.
- No placeholder lorem ipsum in the visible final copy; write real copy that
  matches the brief.

Engineering:
- Create package.json, tsconfig.json, vite.config.ts, index.html,
  src/main.tsx, src/App.tsx and reusable components under src/.
- Add styles (CSS modules, a single CSS file or CSS-in-JS are all acceptable;
  pick one and stay consistent).
- Write README.md.
- Install dependencies and run the production build. Fix every error.
"""


def repair_prompt(
    *,
    command: str,
    exit_code: int,
    stdout_tail: str,
    stderr_tail: str,
    attempt: int,
    maximum: int,
) -> str:
    return f"""The production build failed (repair attempt {attempt} of {maximum}).

Command: {command}
Exit code: {exit_code}

--- stdout (tail) ---
{stdout_tail or "(empty)"}

--- stderr (tail) ---
{stderr_tail or "(empty)"}

Diagnose the actual cause from this output. Inspect the files you need, apply
the smallest correct fix, then run `npm run build` again. Do not remove
verification, do not weaken TypeScript strictness merely to silence an error,
and do not add a dependency unless it is genuinely required. If the fix needs
multiple files, make all the edits and rebuild once.
"""

