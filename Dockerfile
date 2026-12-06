# syntax=docker/dockerfile:1
# One image for every component (ADR-010). PH_COMPONENTS picks what a container runs.

FROM node:22-alpine AS build
RUN npm install -g pnpm@12.26.0
WORKDIR /src
# Fetch dependencies from the lockfile alone, so source changes reuse this layer.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile \
 && pnpm build \
 && pnpm --filter @ph/runner deploy --prod /app  && cp -r apps/web/dist /app/web

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app ./
USER node
CMD ["node", "dist/main.js"]
