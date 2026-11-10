FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY workers/generation-poller.mjs /app/generation-poller.mjs

USER node
CMD ["node", "/app/generation-poller.mjs"]
