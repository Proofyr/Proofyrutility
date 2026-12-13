# Proofyr arbiter image. Build from the repository root:
#   docker build -f apps/arbiter/Dockerfile -t <registry>/proofyr-arbiter:<version> .
# Every base image is pinned by digest so the measured compose hash is reproducible.

FROM docker:28-cli@sha256:625d9431a9f54c5a2bc90f24f0e1c3d55b1349fd857dd85035f98c2c9acbdd4d AS dockercli

FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
ENV NODE_ENV=production
WORKDIR /app

# Docker CLI only (no daemon): the arbiter starts sandbox containers on the CVM's engine.
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
# every workspace manifest, so npm ci sees the same tree as the lockfile
COPY contracts/package.json contracts/
COPY tools/verify-attestation/package.json tools/verify-attestation/
COPY packages/devnet/package.json packages/devnet/
COPY packages/sdk/package.json packages/sdk/
COPY apps/mcp/package.json apps/mcp/
COPY apps/api/package.json apps/api/
COPY apps/agent/package.json apps/agent/
COPY apps/arbiter/package.json apps/arbiter/
RUN npm ci --omit=dev --workspace @proofyr/arbiter --include-workspace-root=false --no-audit --no-fund

COPY packages/core/src packages/core/src
COPY apps/arbiter/src apps/arbiter/src

WORKDIR /app/apps/arbiter
ENV ARBITER_VERSION=0.3.0 PROOFYR_MODE=tee RUNNER=docker DATA_DIR=/data WORK_ROOT=/var/proofyr-work PORT=8080
EXPOSE 8080
CMD ["node", "src/main.ts"]
