# syntax=docker/dockerfile:1
#
# Interlock API: Fastify + SQLite. The operator console is deployed separately (Vercel).
#
#   docker build -t interlock-api .
#   docker run -d --name interlock-api -p 3000:3000 -v interlock-data:/data \
#     -e CORS_ORIGINS=https://<your-console>.vercel.app interlock-api
#
# Run exactly ONE container per database volume, and never scale it out. Each junction's
# in-process queue is what serializes its decisions; a second container on the same file
# would only conflict with it (README, section 5, item 7).

ARG NODE_VERSION=26

# --- build: compile the backend with dev dependencies (tsc lives in the workspace root) ---
FROM node:${NODE_VERSION}-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
RUN npm ci --workspace backend --include-workspace-root
COPY backend/tsconfig.json backend/
COPY backend/src backend/src
RUN npm run build --workspace backend

# --- runtime: production dependencies and compiled JavaScript only ---
FROM node:${NODE_VERSION}-alpine
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DB_PATH=/data/interlock.db
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
RUN npm ci --workspace backend --omit=dev && npm cache clean --force
COPY --from=build /app/backend/dist backend/dist

# SQLite file plus its WAL; must survive restarts and redeploys, so mount a volume here.
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node

EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# node directly (not npm start) so SIGTERM reaches the server, which drains and closes the database.
CMD ["node", "backend/dist/index.js"]
