# Backend image for a per-property site server.
#
# Multi-stage: the builder gets devDependencies (TypeScript) to compile, the
# runtime image carries only production dependencies and the compiled dist/.
#
# Built from the repo root so the database schema can be copied in:
#   docker build -f backend/Dockerfile -t sabin/energy-backend .

# ---- builder ---------------------------------------------------------------
FROM node:20-alpine AS builder

WORKDIR /app

# Dependency manifests first, so a source-only change doesn't reinstall.
COPY backend/package.json ./
RUN npm install --no-audit --no-fund

COPY backend/tsconfig.json ./
COPY backend/src ./src
RUN npm run build

# ---- runtime ---------------------------------------------------------------
FROM node:20-alpine AS runtime

# tini reaps zombies and forwards signals, so SIGTERM actually reaches node and
# the container stops cleanly instead of being killed after the grace period.
RUN apk add --no-cache tini

WORKDIR /app
ENV NODE_ENV=production

COPY backend/package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=builder /app/dist ./dist

# Shipped with the image so the site installer can apply/verify the schema
# without needing a checkout of the repo on the server.
COPY database ./database

# Run unprivileged. The node image already provides uid/gid 1000 as `node`.
USER node

EXPOSE 4000

# Uses the app's own /health endpoint, which also proves the DB connection.
# Node is used rather than curl to avoid adding a package for this alone.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>r.json()).then(j=>process.exit(j.database==='connected'?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
