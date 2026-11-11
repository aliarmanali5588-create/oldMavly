import type { AgentFile } from "@/lib/ai/agent";

export type CustomerRuntimeProfile = "next-app-router" | "vite-static" | "expo-web";

export type CustomerRuntimePlan =
  | {
      ok: true;
      profile: CustomerRuntimeProfile;
      buildCommand: string;
      startCommand: string;
      files: AgentFile[];
    }
  | {
      ok: false;
      code: "UNSUPPORTED_RUNTIME" | "INVALID_MANIFEST";
      error: string;
    };

const ROOT_BUILD_FILES = new Set([
  "dockerfile",
  "docker-compose.yml",
  "docker-compose.yaml",
  "railway.json",
  "railway.toml",
  "nixpacks.toml",
]);

const ALLOWED_DOCKER_IGNORE_RULES = new Set([
  ".git",
  ".next",
  ".cache",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "vendor",
]);

function failure(
  code: "UNSUPPORTED_RUNTIME" | "INVALID_MANIFEST",
  error: string,
): CustomerRuntimePlan {
  return { ok: false, code, error };
}

function packageJson(files: readonly AgentFile[]): Record<string, unknown> | null {
  const file = files.find((entry) => entry.path === "package.json");
  if (!file || Buffer.byteLength(file.content, "utf8") > 256 * 1024) return null;
  try {
    const parsed: unknown = JSON.parse(file.content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function hasPackage(manifest: Record<string, unknown>, name: string): boolean {
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const dependencies = manifest[field];
    if (
      dependencies &&
      typeof dependencies === "object" &&
      !Array.isArray(dependencies) &&
      typeof (dependencies as Record<string, unknown>)[name] === "string"
    ) {
      return true;
    }
  }
  return false;
}

function hasAny(files: readonly AgentFile[], pattern: RegExp): boolean {
  return files.some((file) => pattern.test(file.path));
}

function hasEntry(files: readonly AgentFile[], path: string): boolean {
  return files.some((file) => file.path === path || file.path === `src/${path}`);
}

function nodeRuntimeDockerfile(
  buildCommand: string,
  startCommand: string,
  hasLockfile: boolean,
): string {
  const packageCopy = hasLockfile
    ? "COPY package.json package-lock.json ./"
    : "COPY package.json ./";
  const installCommand = hasLockfile
    ? "npm ci --ignore-scripts --no-audit --no-fund"
    : "npm install --ignore-scripts --no-audit --no-fund";
  return [
    "FROM node:22-bookworm-slim AS build",
    "WORKDIR /app",
    packageCopy,
    `RUN ${installCommand}`,
    "COPY . .",
    `RUN ${buildCommand}`,
    "FROM node:22-bookworm-slim AS runtime",
    "WORKDIR /app",
    "ENV NODE_ENV=production",
    "COPY --from=build /app ./",
    "EXPOSE 3000",
    `CMD ["sh", "-c", "exec ${startCommand}"]`,
    "",
  ].join("\n");
}

const STATIC_SERVER = `import { createReadStream } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = await realpath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "dist"));
const port = Number(process.env.PORT ?? 3000);
const types = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".gif", "image/gif"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".avif", "image/avif"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".txt", "text/plain; charset=utf-8"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".wasm", "application/wasm"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
]);

function fileErrorCode(error) {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : "unknown";
}

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer from 1 to 65535");
}

const server = createServer(async (request, response) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD", "cache-control": "no-store" }).end();
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname);
  } catch {
    response.writeHead(400, { "cache-control": "no-store" }).end();
    return;
  }
  if (pathname.includes("\\0") || pathname.includes("\\\\")) {
    response.writeHead(400, { "cache-control": "no-store" }).end();
    return;
  }

  const segments = pathname.split("/");
  if (segments.some((segment) => segment === "..")) {
    response.writeHead(400, { "cache-control": "no-store" }).end();
    return;
  }

  let target = path.resolve(root, \`.\${pathname}\`);
  if (target !== root && !target.startsWith(root + path.sep)) {
    response.writeHead(404, { "cache-control": "no-store" }).end();
    return;
  }

  try {
    await access(target);
    if ((await stat(target)).isDirectory()) target = path.join(target, "index.html");
  } catch (error) {
    const code = fileErrorCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      console.error("[mavly-static] path lookup failed", code);
      response.writeHead(500, { "cache-control": "no-store" }).end();
      return;
    }
    if (path.extname(pathname)) {
      response.writeHead(404, { "cache-control": "no-store" }).end();
      return;
    }
    target = path.join(root, "index.html");
  }

  try {
    const resolved = await realpath(target);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      response.writeHead(404, { "cache-control": "no-store" }).end();
      return;
    }
    const info = await stat(resolved);
    if (!info.isFile()) {
      response.writeHead(404, { "cache-control": "no-store" }).end();
      return;
    }
    response.writeHead(200, {
      "cache-control": "no-cache",
      "content-length": String(info.size),
      "content-type": types.get(path.extname(resolved).toLowerCase()) ?? "application/octet-stream",
      "x-content-type-options": "nosniff",
    });
    if (request.method === "HEAD") response.end();
    else {
      const stream = createReadStream(resolved);
      stream.on("error", (error) => {
        console.error("[mavly-static] file stream failed", fileErrorCode(error));
        if (response.headersSent) response.destroy();
        else response.writeHead(500, { "cache-control": "no-store" }).end();
      });
      stream.pipe(response);
    }
  } catch (error) {
    const code = fileErrorCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      console.error("[mavly-static] file response failed", code);
      response.writeHead(500, { "cache-control": "no-store" }).end();
      return;
    }
    response.writeHead(404, { "cache-control": "no-store" }).end();
  }
});

server.listen(port, "0.0.0.0");
`;

function staticFiles(buildCommand: string, hasLockfile: boolean): AgentFile[] {
  return [
    {
      path: "Dockerfile",
      content: nodeRuntimeDockerfile(
        buildCommand,
        "node mavly-static-server.mjs",
        hasLockfile,
      ),
    },
    { path: "mavly-static-server.mjs", content: STATIC_SERVER },
  ];
}

export function planCustomerRuntime(
  files: readonly AgentFile[],
): CustomerRuntimePlan {
  const manifest = packageJson(files);
  if (!manifest) {
    return failure("INVALID_MANIFEST", "A valid, bounded package.json is required for Railway hosting.");
  }
  if (manifest.workspaces !== undefined) {
    return failure("UNSUPPORTED_RUNTIME", "Monorepo and workspace projects are not supported by Railway hosting.");
  }
  if (
    files.some(
      (file) =>
        file.path.includes("/") === false &&
        ROOT_BUILD_FILES.has(file.path.toLowerCase()),
    )
  ) {
    return failure(
      "UNSUPPORTED_RUNTIME",
      "Custom Railway/Docker build configuration is not accepted; Mavly must select a validated runtime profile.",
    );
  }
  if (files.some((file) => file.path === "mavly-static-server.mjs")) {
    return failure(
      "UNSUPPORTED_RUNTIME",
      "The project already contains a file reserved for Mavly's static runtime.",
    );
  }
  const dockerIgnore = files.find((file) => file.path === ".dockerignore");
  if (
    dockerIgnore &&
    dockerIgnore.content.split(/\r?\n/).some((line) => {
      const rule = line.trim().replace(/^\/+|\/+$/g, "");
      if (!rule || rule.startsWith("#")) return false;
      return !ALLOWED_DOCKER_IGNORE_RULES.has(rule.toLowerCase());
    })
  ) {
    return failure(
      "UNSUPPORTED_RUNTIME",
      "The project's .dockerignore may exclude files required by the validated Railway runtime.",
    );
  }
  if (files.some((file) => file.path === "pnpm-lock.yaml" || file.path === "yarn.lock")) {
    return failure("UNSUPPORTED_RUNTIME", "Railway hosting currently supports npm lockfiles only.");
  }
  if (
    manifest.packageManager !== undefined &&
    (typeof manifest.packageManager !== "string" ||
      !/^npm@(?:[0-9]+)(?:\.[0-9]+){0,2}(?:[-+].+)?$/.test(manifest.packageManager))
  ) {
    return failure("UNSUPPORTED_RUNTIME", "Railway hosting currently supports npm projects only.");
  }
  const hasLockfile = files.some((file) => file.path === "package-lock.json");

  const appRouter = hasEntry(files, "app/layout.tsx") && hasEntry(files, "app/page.tsx");
  const next = hasPackage(manifest, "next");
  if (next || appRouter) {
    if (!next || !appRouter) {
      return failure(
        "UNSUPPORTED_RUNTIME",
        "Next.js hosting requires the next dependency plus app/layout.tsx and app/page.tsx.",
      );
    }
    const nextConfig = files.find((file) =>
      /^next\.config\.(?:js|mjs|cjs|ts|mts|cts)$/.test(file.path),
    );
    if (nextConfig && /\boutput\s*:/.test(nextConfig.content)) {
      return failure(
        "UNSUPPORTED_RUNTIME",
        "Custom Next.js output settings are not supported by the Railway server profile.",
      );
    }
    return {
      ok: true,
      profile: "next-app-router",
      buildCommand: "./node_modules/.bin/next build",
      startCommand: "./node_modules/.bin/next start -H 0.0.0.0 -p \"\${PORT:-3000}\"",
      files: [
        {
          path: "Dockerfile",
          content: nodeRuntimeDockerfile(
            "./node_modules/.bin/next build",
            "./node_modules/.bin/next start -H 0.0.0.0 -p \"\${PORT:-3000}\"",
            hasLockfile,
          ),
        },
      ],
    };
  }

  const expo = hasPackage(manifest, "expo") || hasPackage(manifest, "expo-router");
  if (expo) {
    if (
      !hasPackage(manifest, "expo") ||
      !hasPackage(manifest, "react-native-web") ||
      !files.some((file) => file.path === "app.json") ||
      !hasEntry(files, "app/_layout.tsx") ||
      !hasEntry(files, "app/index.tsx")
    ) {
      return failure(
        "UNSUPPORTED_RUNTIME",
        "Expo hosting requires Expo Router, React Native Web, app.json, and the web app entry points.",
      );
    }
    return {
      ok: true,
      profile: "expo-web",
      buildCommand: "./node_modules/.bin/expo export --platform web",
      startCommand: "node mavly-static-server.mjs",
      files: staticFiles("./node_modules/.bin/expo export --platform web", hasLockfile),
    };
  }

  const vite = hasPackage(manifest, "vite");
  const viteConfig = files.find((file) =>
    /^vite\.config\.(?:js|mjs|cjs|ts|mts|cts)$/.test(file.path),
  );
  if (vite || viteConfig) {
    if (
      !vite ||
      !files.some((file) => file.path === "index.html") ||
      !hasAny(files, /^(?:src\/)?(?:main|index)\.(?:js|jsx|ts|tsx)$/)
    ) {
      return failure(
        "UNSUPPORTED_RUNTIME",
        "Vite hosting requires the vite dependency, index.html, and a main/index entry module.",
      );
    }
    if (viteConfig && /\boutDir\s*:/.test(viteConfig.content)) {
      return failure(
        "UNSUPPORTED_RUNTIME",
        "Custom Vite output directories are not supported by the Railway static runtime.",
      );
    }
    return {
      ok: true,
      profile: "vite-static",
      buildCommand: "./node_modules/.bin/vite build",
      startCommand: "node mavly-static-server.mjs",
      files: staticFiles("./node_modules/.bin/vite build", hasLockfile),
    };
  }

  return failure(
    "UNSUPPORTED_RUNTIME",
    "Railway hosting supports validated Next.js App Router, Vite, and Expo Web projects only.",
  );
}
