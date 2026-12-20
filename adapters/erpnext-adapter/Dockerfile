# MyMark ERPNext adapter: runtime image. Proprietary (UNLICENSED). Contains no ERPNext code.
# Build context: adapters/erpnext-adapter/. Plan: docs/phase-7/09-ci-container-plan.md.
# Base images are pinned by digest; update them by pull request.

# Stage 1: install runtime dependencies only (pg, zod and their sub-packages), exactly as locked, without install scripts.
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Optional build secret "build_ca": an extra CA for networks with a TLS-inspecting proxy. It is mounted only for
# this step and never stored in the image. Normal builds (CI) do not pass it.
RUN --mount=type=secret,id=build_ca,required=false \
    if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# Stage 2: distroless Node 22 (no shell, no package manager), non-root.
FROM gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="myresoplan-erpnext-adapter" \
      org.opencontainers.image.description="MyMark service that exposes MyResoPlan (ERPNext) data over a versioned API" \
      org.opencontainers.image.source="https://github.com/saidatthasharan/MyResoPlan" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="UNLICENSED"
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY src ./src
COPY scripts/outbox.ts ./scripts/outbox.ts
# The adapter runs TypeScript directly and needs node:sqlite: refuse to build on a Node older than 22.18.
RUN ["/nodejs/bin/node", "-e", "const [a,b]=process.versions.node.split('.').map(Number); if (a<22||(a===22&&b<18)) { console.error('Node >= 22.18 required, got '+process.version); process.exit(1) }"]
ENV NODE_ENV=production \
    ADAPTER_CONFIG=/config/adapter.json
USER 65532:65532
EXPOSE 8790
# Config at /config (read-only), secrets at /run/secrets/mymark-adapter (read-only), SQLite state and audit log
# on a volume (e.g. /data). Operator tool: docker run <image> scripts/outbox.ts list-dead
ENTRYPOINT ["/nodejs/bin/node", "--disable-warning=ExperimentalWarning"]
CMD ["src/main.ts"]
