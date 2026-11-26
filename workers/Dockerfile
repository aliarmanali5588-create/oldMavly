# ═══ MAVLY RAILWAY WORKER — GENERATION + HOSTING LOOPS ════════════════════════
#
# This image runs the SAME application code as Vercel, but only to execute the
# two Railway-only loops: `workers/supervisor.mjs` starts the Next.js standalone
# server bound to 127.0.0.1 and invokes the authenticated generation and hosting
# tick routes over loopback. No public page, API, login or preview is served
# from this container, and neither loop dispatches the other.
#
# `next.config.ts` sets `output: "standalone"` whenever `VERCEL` is unset, which
# is the case here. The standalone server needs the traced output plus
# `.next/static` and `public`; those are copied explicitly below.
#
# ⚠️ SERVICE VARIABLES ARE NEEDED AT BUILD TIME. `NEXT_PUBLIC_*` values are
# inlined during `next build`, and the worker route needs the server-only
# Supabase/OpenRouter/CRON variables at runtime. Set the Railway worker service
# variables before the first deploy; do not bake them into the image.
#
# ⚠️ NO PLATFORM CONTROL-PLANE CREDENTIAL. `RAILWAY_API_TOKEN` and
# `CLOUDFLARE_API_TOKEN` do not belong in this service. See
# docs/migration/GENERATION_WORKER_MIGRATION.md.

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
# The build must take the standalone branch, not the Vercel adapter branch.
ENV VERCEL=
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1

# Standalone output already contains the traced `node_modules` subset.
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
COPY --chown=node:node workers/generation-poller.mjs ./workers/generation-poller.mjs
COPY --chown=node:node workers/hosting-poller.mjs ./workers/hosting-poller.mjs
COPY --chown=node:node workers/schema-check-proxy.mjs ./workers/schema-check-proxy.mjs
COPY --chown=node:node workers/supervisor.mjs ./workers/supervisor.mjs

USER node
EXPOSE 8080

# Health is served by the supervisor on $PORT; the app stays on loopback.
CMD ["node", "workers/supervisor.mjs"]
