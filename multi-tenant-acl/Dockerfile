# One image, three jobs, chosen by the command: the server (`node src/index.ts`,
# the default), the Zitadel bootstrap (`node scripts/bootstrap-zitadel.ts`) and the
# database migration (`node_modules/.bin/drizzle-kit migrate`). engines.node is
# >=25.2.0, so TypeScript runs directly through native type stripping: no build
# step, no flags.
#
# `gen/` is generated code and is gitignored. Run `pnpm install && pnpm buf:generate`
# before `docker build`: the image copies the result, as the car-sharing example
# does, because generating the Zitadel client needs the Zitadel git repository and
# the BSR and would make every image build depend on both.

# -- deps: install node_modules -------------------------------------------------
FROM node:26-slim@sha256:5adad64f9a1fca2d51972caa65983634c8a774eb300d72b20f7f2a0f60368072 AS deps
# pnpm is pinned to the version that wrote the committed pnpm-lock.yaml, so the
# frozen install reads the lockfile exactly as it was produced.
RUN npm install -g pnpm@12.4.1
WORKDIR /app
# pnpm-workspace.yaml carries the allowBuilds approvals and the dependency
# overrides recorded in the lockfile; without it the frozen install rejects the
# lockfile as out of date.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Development dependencies are installed on purpose: the same image runs
# `drizzle-kit migrate`, and drizzle-kit is a development dependency.
RUN pnpm install --frozen-lockfile

# -- runtime ----------------------------------------------------------------------
FROM node:26-slim@sha256:5adad64f9a1fca2d51972caa65983634c8a774eb300d72b20f7f2a0f60368072 AS runtime
# curl, not wget: the server speaks plaintext h2c by default and wget speaks
# HTTP/1.1 only. Against an h2c listener `wget --spider` reads an empty status line
# and still exits 0, so it would report a dead service as healthy. curl reads the
# real response and `-f` fails on the 503 that /healthz returns for NOT_SERVING.
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json drizzle.config.ts ./
COPY drizzle/ ./drizzle/
COPY scripts/ ./scripts/
COPY src/ ./src/
COPY gen/ ./gen/
# The bootstrap writes project.json and users.json here, and the server reads them.
# The directory exists in the image and belongs to `node`, so a fresh named volume
# mounted over it inherits that ownership.
RUN mkdir /bootstrap && chown node:node /bootstrap
ENV NODE_ENV=production
EXPOSE 5000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
    CMD curl -fsS --http2-prior-knowledge http://localhost:${PORT:-5000}/healthz \
        || curl -fsS http://localhost:${PORT:-5000}/healthz || exit 1
USER node
CMD ["node", "src/index.ts"]
