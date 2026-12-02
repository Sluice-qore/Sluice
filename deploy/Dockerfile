FROM node:22-bookworm-slim
WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/services/package.json packages/services/
COPY packages/web/package.json packages/web/
RUN pnpm install --frozen-lockfile

COPY deployments deployments
COPY packages packages
RUN VITE_SERVICES=/api pnpm --filter @exitgov/web build

COPY deploy/entrypoint.sh deploy/
ENV DEPLOYMENT=diana-v7
CMD ["bash", "deploy/entrypoint.sh"]
