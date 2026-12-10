# QuantPIM (AI Call Screener + Contacts + Calendar) — Zero Runtime Deps, Node 24 Alpine, Non-Root
FROM node:24-alpine AS builder
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile
COPY src ./src
COPY contacts ./contacts
COPY calendar ./calendar
COPY services ./services
COPY packages ./packages
RUN pnpm run build

FROM node:24-alpine AS runtime
WORKDIR /app
RUN addgroup -S quant && adduser -S quant -G quant
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package.json ./package.json
USER quant
ENV NODE_ENV=production PORT=4221 HOST=0.0.0.0
EXPOSE 4221
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4221/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/src/server.js"]
