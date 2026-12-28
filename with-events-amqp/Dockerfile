FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS deps
# pnpm is pinned to the version that writes the committed pnpm-lock.yaml, and
# pnpm-workspace.yaml comes along because it holds the settings the lockfile was
# resolved with; together they let the frozen install reproduce the lockfile.
RUN npm install -g pnpm@12.4.1
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --chown=node:node --from=deps /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src/ ./src/
COPY --chown=node:node gen/ ./gen/
ENV NODE_ENV=production
EXPOSE 5001 5002
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
    CMD curl -f http://localhost:${PORT:-5001}/healthz || exit 1
USER node
CMD ["node", "src/order-service.ts"]
