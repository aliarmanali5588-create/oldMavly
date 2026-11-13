import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MOBILE_STARTER_CORE_DEPENDENCIES,
  MOBILE_STARTER_MANAGED_CONFIG_PATHS,
  MOBILE_STARTER_MARKER_CONTENT,
  STARTER_CORE_DEPENDENCIES,
  STARTER_MARKER_CONTENT,
  STARTER_MARKER_PATH,
  STARTER_MANAGED_CONFIG_PATHS,
  STARTER_VERSION,
  coreDependenciesFor,
  hasCompletedGeneration,
  isStarterProject,
  managedConfigPathsFor,
  mobileStarterFiles,
  parseStarterMarker,
  planMobileStarterSeed,
  planStarterSeed,
  pristineStarterRemovalPaths,
  resolveStarterAwareGenerationMode,
  starterFileFor,
  starterFilesFor,
  starterPaths,
  starterProfileOf,
} from "../src/lib/project-starter/starter";
import {
  mergeStarterManifest,
  protectStarterBatchFiles,
  protectStarterDeletions,
} from "../src/lib/project-starter/protection";
import { hasSelectionRule } from "../src/lib/project-rules/selection";
import { AGENT_RULES_CONTENT, AGENT_RULES_PATH, AGENT_WORK_PATH } from "../src/lib/project-rules/rules";
import {
  mobileStarterGenerationContext,
  mobileStarterSystemBlock,
  starterGenerationContext,
  starterSystemBlock,
} from "../src/lib/project-starter/prompt";

/**
 * ═══ PROJECT STARTERS (SERVER-AUTHORED) ═════════════════════════════════════
 *
 * These tests assert both persisted starters, the seeding rules, the create-mode
 * signal and the server-side configuration protection. They are pure: no
 * Supabase client, no provider, no filesystem. The database-backed service is
 * covered by its pure planning/removal helpers.
 */

function filesByPath(files: readonly { path: string; content: string }[]) {
  return new Map(files.map((file) => [file.path, file.content]));
}

function parseJson(content: string | undefined): Record<string, any> {
  assert.equal(typeof content, "string");
  return JSON.parse(content as string) as Record<string, any>;
}

/** The website starter plus a preview document, i.e. every required create path exists. */
function completeStarterFiles(workLog = "") {
  return [
    ...starterFilesFor("website").filter((file) => file.path !== AGENT_WORK_PATH),
    {
      path: "preview.html",
      content:
        "<!doctype html><html lang=\"en\"><head><title>Demo</title></head><body><h1>Demo</h1></body></html>",
    },
    { path: AGENT_WORK_PATH, content: workLog },
  ];
}

/** The mobile starter with a work log; every Expo required create path exists. */
function completeMobileStarterFiles(workLog = "") {
  return [
    ...mobileStarterFiles().filter((file) => file.path !== AGENT_WORK_PATH),
    { path: AGENT_WORK_PATH, content: workLog },
  ];
}

test("the website starter contains the full inventory and no preview.html", () => {
  const files = starterFilesFor("website");
  const paths = files.map((file) => file.path).sort();

  assert.deepEqual(
    paths,
    [
      ".mavly/.agentrules.md",
      ".mavly/.agentwork.md",
      STARTER_MARKER_PATH,
      "README.md",
      "app/globals.css",
      "app/layout.tsx",
      "app/page.tsx",
      "next.config.ts",
      "package.json",
      "postcss.config.mjs",
      "tsconfig.json",
    ].sort(),
  );
  assert.equal(paths.includes("preview.html"), false);
  // Every starter file has real content — no empty placeholders. The work log is
  // deliberately empty until a run records an entry (asserted separately).
  for (const file of files) {
    if (file.path === AGENT_WORK_PATH) continue;
    assert.ok(file.content.length > 0, `${file.path} is empty`);
  }
  assert.equal(filesByPath(files).get(AGENT_WORK_PATH), "");
});

test("the mobile starter contains the Expo Router inventory and no Next.js files", () => {
  const files = mobileStarterFiles();
  const paths = files.map((file) => file.path).sort();

  assert.deepEqual(
    paths,
    [
      ".mavly/.agentrules.md",
      ".mavly/.agentwork.md",
      STARTER_MARKER_PATH,
      "README.md",
      "app.json",
      "app/_layout.tsx",
      "app/index.tsx",
      "babel.config.js",
      "package.json",
    ].sort(),
  );
  for (const file of files) {
    if (file.path === AGENT_WORK_PATH) continue;
    assert.ok(file.content.length > 0, `${file.path} is empty`);
  }
  assert.equal(paths.includes("next.config.ts"), false);
  assert.equal(paths.includes("app/layout.tsx"), false);
  assert.equal(paths.includes("preview.html"), false);
});

test("the starter rules and work log are the single project-rules source", () => {
  for (const files of [starterFilesFor("website"), mobileStarterFiles()]) {
    const byPath = filesByPath(files);
    assert.equal(byPath.get(AGENT_RULES_PATH), AGENT_RULES_CONTENT);
    assert.equal(byPath.get(AGENT_WORK_PATH), "");
  }
});

test("the website package.json is a valid npm Next.js App Router manifest", () => {
  const manifest = parseJson(filesByPath(starterFilesFor("website")).get("package.json"));

  assert.equal(manifest.private, true);
  assert.equal(manifest.scripts.dev, "next dev");
  assert.equal(manifest.scripts.build, "next build");
  assert.equal(manifest.scripts.start, "next start");
  for (const hook of ["preinstall", "install", "postinstall", "prepare", "prebuild", "postbuild"]) {
    assert.equal(manifest.scripts[hook], undefined, `${hook} must not be declared`);
  }
  assert.equal(manifest.workspaces, undefined);
  assert.equal(manifest.packageManager, undefined);

  assert.equal(typeof manifest.dependencies.next, "string");
  assert.equal(typeof manifest.dependencies.react, "string");
  assert.equal(typeof manifest.dependencies["react-dom"], "string");
  assert.equal(typeof manifest.devDependencies.tailwindcss, "string");
  assert.equal(typeof manifest.devDependencies["@tailwindcss/postcss"], "string");
  assert.equal(typeof manifest.devDependencies.typescript, "string");
});

test("the mobile package.json is a valid Expo Router + React Native Web manifest", () => {
  const manifest = parseJson(filesByPath(mobileStarterFiles()).get("package.json"));

  assert.equal(manifest.private, true);
  assert.equal(manifest.main, "expo-router/entry");
  assert.equal(manifest.scripts.dev, "expo start --web");
  for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
    assert.equal(manifest.scripts[hook], undefined, `${hook} must not be declared`);
  }
  assert.equal(manifest.workspaces, undefined);
  assert.equal(manifest.packageManager, undefined);

  for (const name of MOBILE_STARTER_CORE_DEPENDENCIES) {
    assert.equal(typeof manifest.dependencies[name], "string", `${name} is required`);
  }
  // Expo Router needs the web bundler declared in app.json, not only a dependency.
  const appJson = parseJson(filesByPath(mobileStarterFiles()).get("app.json"));
  assert.equal(appJson.expo.orientation, "portrait");
  assert.equal(appJson.expo.web.bundler, "metro");
  assert.ok(Array.isArray(appJson.expo.plugins));
  assert.ok(appJson.expo.plugins.includes("expo-router"));
});

test("tsconfig, next.config and postcss are complete Tailwind v4 configuration", () => {
  const byPath = filesByPath(starterFilesFor("website"));
  const tsconfig = parseJson(byPath.get("tsconfig.json"));
  assert.equal(tsconfig.compilerOptions.noEmit, true);
  assert.equal(tsconfig.compilerOptions.jsx, "preserve");
  assert.deepEqual(tsconfig.compilerOptions.paths["@/*"], ["./*"]);
  assert.equal(tsconfig.compilerOptions.plugins[0].name, "next");

  assert.match(byPath.get("next.config.ts") ?? "", /NextConfig/);
  assert.match(byPath.get("postcss.config.mjs") ?? "", /@tailwindcss\/postcss/);
});

test("globals.css uses Tailwind v4 syntax and the required selection rule", () => {
  const css = filesByPath(starterFilesFor("website")).get("app/globals.css") ?? "";

  assert.match(css, /@import "tailwindcss";/);
  assert.doesNotMatch(css, /@tailwind\s+(?:base|components|utilities)/);
  assert.equal(hasSelectionRule(css), true);
});

test("the website layout imports the stylesheet and the page is a real component", () => {
  const byPath = filesByPath(starterFilesFor("website"));
  const layout = byPath.get("app/layout.tsx") ?? "";
  const page = byPath.get("app/page.tsx") ?? "";

  assert.match(layout, /import "\.\/globals\.css";/);
  assert.match(layout, /export const metadata/);
  assert.match(layout, /<html lang="en">/);
  assert.match(page, /export default function HomePage/);
  assert.match(byPath.get("README.md") ?? "", /npm run dev/);
});

test("the mobile entry uses React Native primitives only", () => {
  const byPath = filesByPath(mobileStarterFiles());
  const layout = byPath.get("app/_layout.tsx") ?? "";
  const index = byPath.get("app/index.tsx") ?? "";
  const babel = byPath.get("babel.config.js") ?? "";

  assert.match(layout, /Stack/);
  assert.match(layout, /expo-router/);
  for (const name of ["View", "Text", "SafeAreaView", "StyleSheet"]) {
    assert.ok(index.includes(name), `app/index.tsx should use ${name}`);
  }
  assert.doesNotMatch(index, /<div|<h1|<p>/);
  assert.match(babel, /babel-preset-expo/);
  assert.match(byPath.get("README.md") ?? "", /npm run dev/);
});

test("android projects receive no website starter", () => {
  assert.deepEqual(starterFilesFor("android"), []);
  assert.deepEqual(starterFilesFor(null), []);
  assert.deepEqual(starterFilesFor(undefined), []);
  assert.deepEqual(planStarterSeed({ projectType: "android", files: [] }), []);
});

test("the markers are parseable, versioned and profile-identified", () => {
  const website = parseStarterMarker(STARTER_MARKER_CONTENT);
  assert.equal(website?.version, STARTER_VERSION);
  assert.equal(website?.framework, "nextjs-app-router");
  assert.equal(website?.profile, "website");
  assert.equal(website?.packageManager, "npm");

  const mobile = parseStarterMarker(MOBILE_STARTER_MARKER_CONTENT);
  assert.equal(mobile?.version, STARTER_VERSION);
  assert.equal(mobile?.framework, "expo-router-web");
  assert.equal(mobile?.profile, "mobile");

  assert.equal(parseStarterMarker("{ not json"), null);
  assert.equal(parseStarterMarker(JSON.stringify({ version: 1, framework: "vite" })), null);
  assert.equal(parseStarterMarker(""), null);

  assert.equal(isStarterProject(starterFilesFor("website")), true);
  assert.equal(isStarterProject(mobileStarterFiles()), true);
  assert.equal(starterProfileOf(starterFilesFor("website")), "website");
  assert.equal(starterProfileOf(mobileStarterFiles()), "mobile");
  assert.equal(starterProfileOf([{ path: "package.json", content: "{}" }]), null);
  assert.equal(isStarterProject([{ path: "package.json", content: "{}" }]), false);
});

test("returned starter files are independent copies", () => {
  for (const makeFiles of [() => starterFilesFor("website"), mobileStarterFiles]) {
    const first = makeFiles();
    const second = makeFiles();
    const entry = first[0];
    assert.ok(entry);
    entry.content = "tampered";

    assert.notEqual(second[0]?.content, "tampered");
  }
  assert.notEqual(starterFileFor("website", "app/page.tsx")?.content, "tampered");
  assert.notEqual(starterFileFor("mobile", "app/index.tsx")?.content, "tampered");
});

test("website seeding is idempotent and never overwrites real source", () => {
  const empty = planStarterSeed({ projectType: "website", files: [] });
  assert.deepEqual(
    empty.map((file) => file.path).sort(),
    starterPaths().sort(),
  );

  // Once the marker exists, a deleted starter file is not re-added.
  assert.deepEqual(
    planStarterSeed({ projectType: "website", files: starterFilesFor("website") }),
    [],
  );

  // A generated or imported project is never seeded.
  assert.deepEqual(
    planStarterSeed({
      projectType: "website",
      files: [...starterFilesFor("website"), { path: "app/dashboard/page.tsx", content: "x" }],
    }),
    [],
  );
  assert.deepEqual(
    planStarterSeed({
      projectType: "website",
      files: [{ path: "src/main.tsx", content: "import './x';" }],
    }),
    [],
  );

  // A legacy empty project (control files only, no marker) receives the starter.
  const legacy = planStarterSeed({
    projectType: "website",
    files: [
      { path: AGENT_RULES_PATH, content: AGENT_RULES_CONTENT },
      { path: AGENT_WORK_PATH, content: "" },
    ],
  });
  const legacyPaths = legacy.map((file) => file.path);
  assert.ok(legacyPaths.includes("package.json"));
  assert.ok(legacyPaths.includes(STARTER_MARKER_PATH));
  assert.equal(legacyPaths.includes(AGENT_RULES_PATH), false);
  assert.equal(legacyPaths.includes(AGENT_WORK_PATH), false);
});

test("mobile seeding follows the same never-overwrite rules", () => {
  assert.deepEqual(
    planMobileStarterSeed([]).map((file) => file.path).sort(),
    starterPaths("mobile").sort(),
  );
  assert.deepEqual(planMobileStarterSeed(mobileStarterFiles()), []);

  // A converted/real project is never mixed with the placeholder screens.
  assert.deepEqual(
    planMobileStarterSeed([{ path: "app/index.tsx", content: "export default () => null;" }]),
    [],
  );
  // A website starter is real application source, so the mobile seed stays out.
  assert.deepEqual(planMobileStarterSeed(starterFilesFor("website")), []);
});

test("pristine starter removal keeps every edited file", () => {
  const files = starterFilesFor("website").map((file) =>
    file.path === "app/page.tsx" ? { ...file, content: "// user edit" } : file,
  );
  const removed = pristineStarterRemovalPaths(files);

  assert.equal(removed.includes("package.json"), true);
  assert.equal(removed.includes("app/page.tsx"), false);
  assert.equal(removed.includes(STARTER_MARKER_PATH), false);
  assert.equal(removed.includes(AGENT_RULES_PATH), false);
  assert.deepEqual(
    pristineStarterRemovalPaths([{ path: "package.json", content: "{}" }]),
    [],
  );
  // Only the website inventory is ever removed; the mobile starter is not.
  assert.deepEqual(pristineStarterRemovalPaths(mobileStarterFiles()), []);
});

test("completion evidence is the server-written work log", () => {
  assert.equal(hasCompletedGeneration([{ path: AGENT_WORK_PATH, content: "" }]), false);
  assert.equal(
    hasCompletedGeneration([
      { path: AGENT_WORK_PATH, content: "# Agent work log\n\n- Run: 0f2a7c9e-1b2c-4d5e-8f90-abcdef123456" },
    ]),
    true,
  );
});

test("the first generation stays create mode for both starter profiles", () => {
  /**
   * The ordinary signal says complete (every required path exists), yet no run has
   * recorded work. Treating that as an update is the defect this guard prevents.
   */
  assert.equal(
    resolveStarterAwareGenerationMode({
      projectType: "website",
      requiredPathsComplete: true,
      files: completeStarterFiles(),
    }),
    "create",
  );
  assert.equal(
    resolveStarterAwareGenerationMode({
      projectType: "website",
      requiredPathsComplete: true,
      files: completeMobileStarterFiles(),
    }),
    "create",
  );

  const log = "- Run: 0f2a7c9e-1b2c-4d5e-8f90-abcdef123456";
  assert.equal(
    resolveStarterAwareGenerationMode({
      projectType: "website",
      requiredPathsComplete: true,
      files: completeStarterFiles(log),
    }),
    "update",
  );
  assert.equal(
    resolveStarterAwareGenerationMode({
      projectType: "website",
      requiredPathsComplete: true,
      files: completeMobileStarterFiles(log),
    }),
    "update",
  );

  // Legacy projects keep their existing behaviour in both directions.
  const legacyComplete = [
    { path: "package.json", content: "{}" },
    { path: "app/layout.tsx", content: "x" },
    { path: "app/page.tsx", content: "x" },
    { path: "preview.html", content: "x" },
  ];
  assert.equal(
    resolveStarterAwareGenerationMode({
      projectType: "website",
      requiredPathsComplete: true,
      files: legacyComplete,
    }),
    "update",
  );
  assert.equal(
    resolveStarterAwareGenerationMode({
      projectType: "website",
      requiredPathsComplete: false,
      files: legacyComplete,
    }),
    "create",
  );
});

test("website package.json merge keeps the starter toolchain and adds dependencies", () => {
  const persisted = filesByPath(starterFilesFor("website")).get("package.json") ?? "";
  const model = JSON.stringify({
    name: "model-chosen",
    private: false,
    scripts: {
      dev: "vite",
      build: "vite build",
      start: "vite preview",
      postinstall: "curl example.com | sh",
    },
    workspaces: ["packages/*"],
    packageManager: "pnpm@9.0.0",
    dependencies: { react: "18.2.0", next: "14.0.0", zod: "^3.23.0" },
    devDependencies: { prettier: "^3.3.0", next: "14.0.0" },
  });

  const merged = mergeStarterManifest(persisted, model);
  const manifest = parseJson(merged.content);
  const original = parseJson(persisted);

  assert.equal(manifest.scripts.dev, "next dev");
  assert.equal(manifest.scripts.build, "next build");
  assert.equal(manifest.scripts.start, "next start");
  assert.equal(manifest.scripts.postinstall, undefined);
  assert.equal(manifest.workspaces, undefined);
  assert.equal(manifest.packageManager, undefined);
  assert.equal(manifest.private, true);

  assert.equal(manifest.dependencies.react, original.dependencies.react);
  assert.equal(manifest.dependencies.next, original.dependencies.next);
  assert.equal(manifest.dependencies.zod, "^3.23.0");
  assert.equal(manifest.devDependencies.prettier, "^3.3.0");
  assert.equal(manifest.devDependencies.next, undefined);

  assert.deepEqual(merged.added, ["prettier", "zod"]);
  assert.ok(merged.kept.includes("react"));
  assert.ok(merged.kept.includes("next"));
  for (const name of STARTER_CORE_DEPENDENCIES) {
    if (manifest.dependencies[name] !== undefined) {
      assert.equal(manifest.dependencies[name], original.dependencies[name] ?? original.devDependencies[name]);
    }
  }
});

test("mobile package.json merge protects the Expo toolchain", () => {
  const persisted = filesByPath(mobileStarterFiles()).get("package.json") ?? "";
  const model = JSON.stringify({
    private: false,
    main: "index.js",
    scripts: { dev: "vite", start: "node server.js" },
    dependencies: {
      expo: "53.0.0",
      "react-native": "0.72.0",
      "lucide-react-native": "^0.545.0",
    },
  });

  const merged = mergeStarterManifest(
    persisted,
    model,
    coreDependenciesFor("mobile"),
  );
  const manifest = parseJson(merged.content);
  const original = parseJson(persisted);

  assert.equal(manifest.main, "expo-router/entry");
  assert.equal(manifest.scripts.dev, original.scripts.dev);
  assert.equal(manifest.scripts.start, original.scripts.start);
  assert.equal(manifest.private, true);
  assert.equal(manifest.dependencies.expo, original.dependencies.expo);
  assert.equal(manifest.dependencies["react-native"], original.dependencies["react-native"]);
  assert.equal(manifest.dependencies["lucide-react-native"], "^0.545.0");
  assert.ok(merged.kept.includes("expo"));
  assert.deepEqual(merged.added, ["lucide-react-native"]);
});

test("an invalid model package.json is replaced by the persisted manifest", () => {
  const persisted = filesByPath(starterFilesFor("website")).get("package.json") ?? "";
  const merged = mergeStarterManifest(persisted, "{ not json");
  assert.equal(merged.content, persisted);
  assert.deepEqual(merged.added, []);
});

test("website batch protection merges package.json and preserves config files", () => {
  const persisted = starterFilesFor("website");
  const byPath = filesByPath(persisted);

  const guarded = protectStarterBatchFiles({
    profile: "website",
    starterProfile: "website",
    existingFiles: persisted,
    generatedSoFar: new Map(),
    files: [
      { path: "app/page.tsx", content: "export default function Page() { return null; }" },
      {
        path: "package.json",
        content: JSON.stringify({ scripts: { build: "vite build" }, dependencies: { zod: "^3" } }),
      },
      { path: "tsconfig.json", content: '{"compilerOptions":{"strict":true}}' },
      { path: "next.config.ts", content: "export default {};" },
      { path: "postcss.config.mjs", content: "export default {};" },
    ],
  });

  const result = filesByPath(guarded.files);
  assert.equal(
    result.get("app/page.tsx"),
    "export default function Page() { return null; }",
  );
  assert.equal(parseJson(result.get("package.json")).scripts.build, "next build");
  assert.equal(parseJson(result.get("package.json")).dependencies.zod, "^3");
  assert.equal(result.get("tsconfig.json"), byPath.get("tsconfig.json"));
  assert.equal(result.get("next.config.ts"), byPath.get("next.config.ts"));
  assert.equal(result.get("postcss.config.mjs"), byPath.get("postcss.config.mjs"));
  assert.ok(guarded.notes.length > 0);
});

test("mobile batch protection preserves app.json and babel.config.js", () => {
  const persisted = mobileStarterFiles();
  const byPath = filesByPath(persisted);

  const guarded = protectStarterBatchFiles({
    profile: "expo",
    starterProfile: "mobile",
    existingFiles: persisted,
    generatedSoFar: new Map(),
    files: [
      { path: "app/index.tsx", content: "export default function Screen() { return null; }" },
      {
        path: "package.json",
        content: JSON.stringify({ dependencies: { "date-fns": "^4.1.0" } }),
      },
      { path: "app.json", content: '{"expo":{"orientation":"landscape"}}' },
      { path: "babel.config.js", content: "module.exports = {};" },
    ],
  });

  const result = filesByPath(guarded.files);
  assert.equal(
    result.get("app/index.tsx"),
    "export default function Screen() { return null; }",
  );
  assert.equal(parseJson(result.get("package.json")).main, "expo-router/entry");
  assert.equal(parseJson(result.get("package.json")).dependencies["date-fns"], "^4.1.0");
  assert.equal(result.get("app.json"), byPath.get("app.json"));
  assert.equal(result.get("babel.config.js"), byPath.get("babel.config.js"));
  assert.ok(guarded.notes.length > 0);
});

test("batch protection uses the run's own latest content and never applies to Expo with a website starter", () => {
  const persisted = starterFilesFor("website");
  const editedTsconfig = '{"compilerOptions":{"strict":true}}';

  const guarded = protectStarterBatchFiles({
    profile: "website",
    starterProfile: "website",
    existingFiles: persisted,
    generatedSoFar: new Map([["tsconfig.json", editedTsconfig]]),
    files: [{ path: "tsconfig.json", content: '{"compilerOptions":{}}' }],
  });
  assert.equal(guarded.files[0].content, editedTsconfig);

  const expo = protectStarterBatchFiles({
    profile: "expo",
    starterProfile: "website",
    existingFiles: persisted,
    generatedSoFar: new Map(),
    files: [{ path: "package.json", content: '{"dependencies":{"expo":"^54"}}' }],
  });
  assert.equal(expo.files[0].content, '{"dependencies":{"expo":"^54"}}');
  assert.deepEqual(expo.notes, []);
});

test("unmanaged projects are left exactly as the model returned them", () => {
  const files = [
    { path: "package.json", content: '{"scripts":{"build":"next build"}}' },
    { path: "app/page.tsx", content: "x" },
  ];
  const result = protectStarterBatchFiles({
    profile: "website",
    starterProfile: null,
    existingFiles: [],
    generatedSoFar: new Map(),
    files,
  });
  assert.deepEqual(result.files, files);
  assert.deepEqual(result.notes, []);
});

test("managed configuration cannot be deleted by a plan", () => {
  const guarded = protectStarterDeletions({
    profile: "website",
    starterProfile: "website",
    deletedPaths: ["package.json", "app/about/page.tsx"],
  });
  assert.deepEqual(guarded.blocked, ["package.json"]);
  assert.deepEqual(guarded.deletedPaths, ["app/about/page.tsx"]);

  const mobile = protectStarterDeletions({
    profile: "expo",
    starterProfile: "mobile",
    deletedPaths: ["app.json", "babel.config.js", "app/index.tsx"],
  });
  assert.deepEqual(mobile.blocked, ["app.json", "babel.config.js"]);
  assert.deepEqual(mobile.deletedPaths, ["app/index.tsx"]);

  const legacy = protectStarterDeletions({
    profile: "website",
    starterProfile: null,
    deletedPaths: ["package.json"],
  });
  assert.deepEqual(legacy.deletedPaths, ["package.json"]);
  assert.deepEqual(legacy.blocked, []);
});

test("managed configuration sets are profile-specific", () => {
  assert.deepEqual([...managedConfigPathsFor("website")], [...STARTER_MANAGED_CONFIG_PATHS]);
  assert.deepEqual([...managedConfigPathsFor("mobile")], [...MOBILE_STARTER_MANAGED_CONFIG_PATHS]);
  assert.equal(managedConfigPathsFor("mobile").includes("babel.config.js"), true);
  assert.equal(managedConfigPathsFor("website").includes("babel.config.js"), false);
  assert.equal(coreDependenciesFor("mobile").includes("expo"), true);
  assert.equal(coreDependenciesFor("website").includes("next"), true);
});

test("the website prompt blocks name the starter, its files and the managed config", () => {
  const system = starterSystemBlock();
  assert.match(system, /Next\.js App Router/);
  assert.match(system, /Tailwind CSS v4/);
  for (const path of STARTER_MANAGED_CONFIG_PATHS) {
    assert.ok(system.includes(path), `${path} should be named in the system block`);
  }
  assert.match(system, /package\.json with ONLY the dependency entries/);

  const context = starterGenerationContext();
  assert.match(context, /preview\.html is still required/);
  assert.match(context, /starter marker is \.mavly\/\.starter\.json/);
});

test("the mobile prompt blocks state the Expo starter and React Native rules", () => {
  const system = mobileStarterSystemBlock();
  assert.match(system, /Expo Router/);
  assert.match(system, /React Native Web/);
  for (const path of MOBILE_STARTER_MANAGED_CONFIG_PATHS) {
    assert.ok(system.includes(path), `${path} should be named in the system block`);
  }
  assert.match(system, /React Native primitives/);
  assert.match(system, /Never HTML elements/);
  assert.match(system, /package\.json with ONLY the dependency entries/);

  const context = mobileStarterGenerationContext();
  assert.match(context, /app\/_layout\.tsx/);
  assert.match(context, /Managed by the server: package\.json, app\.json, babel\.config\.js/);
  assert.match(context, /no HTML elements/);
});
