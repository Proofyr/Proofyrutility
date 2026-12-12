# Image for the Node services that run on ordinary hosting (API, house agent, staging setup).
# The arbiter has its own image (apps/arbiter/Dockerfile) because it runs in the TEE.
# Build from the repository root:  docker build -f deploy/node.Dockerfile -t proofyr-node .

FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
ENV NODE_ENV=production
WORKDIR /app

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
RUN npm ci --omit=dev --no-audit --no-fund \
      --workspace @proofyr/core --workspace @proofyr/devnet --workspace @proofyr/arbiter \
      --workspace @proofyr/api --workspace @proofyr/agent --workspace @proofyr/sdk

COPY packages/core/src packages/core/src
COPY packages/devnet/src packages/devnet/src
COPY packages/sdk/src packages/sdk/src
COPY apps/arbiter/src apps/arbiter/src
COPY apps/api/src apps/api/src
COPY apps/agent/src apps/agent/src
COPY apps/agent/scripts apps/agent/scripts
# compiled contract artifacts (ABI + bytecode) for deployment scripts
COPY contracts/out contracts/out

RUN useradd --system --uid 10001 --home /nonexistent proofyr && mkdir -p /data && chown proofyr /data
USER proofyr
