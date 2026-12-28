ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY vite.config.ts ./
COPY src ./src
COPY admin ./admin
RUN npm run build

FROM ${NODE_IMAGE}
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY scripts/backup.mjs ./scripts/backup.mjs
ENV COACH_SERVER_HOST=0.0.0.0
ENV COACH_SERVER_PORT=8787
ENV COACH_SERVER_DB=/data/billing.sqlite
EXPOSE 8787
CMD ["node", "dist/server.js"]
