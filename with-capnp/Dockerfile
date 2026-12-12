FROM node:26-trixie AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends capnproto libcapnp-dev \
    && npm install -g pnpm@12.26.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY buf.yaml buf.gen.yaml generate.sh ./
COPY proto/ proto/
RUN pnpm generate && pnpm buf:lint
COPY *.ts tsconfig.json ./
RUN pnpm typecheck && pnpm test

FROM node:26-trixie-slim
WORKDIR /app
COPY --from=build /app/ ./
USER node
ENV HOST=0.0.0.0 PORT=8080
CMD ["node", "main.ts"]
