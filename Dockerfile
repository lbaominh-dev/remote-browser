FROM node:24-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV DATA_DIR=/app/data

# Copy workspace manifests first for clean Docker layer caching
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/server/package.json ./packages/server/

RUN npm ci --omit=dev

# Copy TypeScript source directly (Node 24 native TS execution — zero build step)
COPY packages/shared/src ./packages/shared/src
COPY packages/server/src ./packages/server/src

RUN mkdir -p /app/data/screenshots

EXPOSE 3000

CMD ["node", "packages/server/src/index.ts"]
