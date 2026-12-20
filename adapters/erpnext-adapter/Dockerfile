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

# Stage 2: distroless Node 22 on Debian 13 (no shell, no package manager), non-root.
# Debian 13 rather than 12: on 2026-12-20 the newest Debian 12 image still had 8 fixable high/critical CVEs in
# glibc and OpenSSL (CI Trivy gate, run 50577194706). Node and npm packages are pure JavaScript, so the deps stage's
# Debian release does not matter.
FROM gcr.io/distroless/nodejs22-debian13:nonroot@sha256:985b7a195968208e02e7af9713e0941b395b71a0cc861f218991076a73a28533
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
COPY scripts/outbox.ts scripts/audit.ts ./scripts/
# The adapter runs TypeScript directly and needs node:sqlite: refuse to build on a Node older than 22.18.
RUN ["/nodejs/bin/node", "-e", "const [a,b]=process.versions.node.split('.').map(Number); if (a<22||(a===22&&b<18)) { console.error('Node >= 22.18 required, got '+process.version); process.exit(1) }"]
ENV NODE_ENV=production \
    ADAPTER_CONFIG=/config/adapter.json
USER 65532:65532
EXPOSE 8790
# Config at /config (read-only), secrets at /run/secrets/mymark-adapter (read-only), SQLite state and audit log
# on a volume (e.g. /data). Operator tools: docker run <image> scripts/outbox.ts list-dead, or scripts/audit.ts verify
ENTRYPOINT ["/nodejs/bin/node", "--disable-warning=ExperimentalWarning"]
CMD ["src/main.ts"]
