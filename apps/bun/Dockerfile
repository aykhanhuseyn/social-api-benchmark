# syntax=docker/dockerfile:1
# ---- deps: install production dependencies inside Linux (sharp gets its linux-<arch> native binaries here)
# Base images are pinned to the exact Bun version that made bun.lock (reproducible builds).
FROM oven/bun:1.4.5 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# ---- runtime: slim Debian + Bun, non-root
FROM oven/bun:1.4.5-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
USER bun
EXPOSE 8080
STOPSIGNAL SIGTERM
CMD ["bun", "src/index.ts"]
