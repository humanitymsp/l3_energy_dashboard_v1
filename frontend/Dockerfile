# Frontend image for a per-property site server, so the dashboard works on the
# property LAN with no internet (proposal §1: "zero dependence on the internet").
#
# The same build also deploys to AWS Amplify - see docs/AMPLIFY_DEPLOYMENT.md.
# The only difference is where the static files are served from, and the SPA
# fallback rule (handled by nginx here, by an Amplify rewrite there).
#
# Built from the repo root:
#   docker build -f frontend/Dockerfile -t sabin/energy-frontend .

# ---- builder ---------------------------------------------------------------
FROM node:20-alpine AS builder

WORKDIR /app

COPY frontend/package.json ./
RUN npm install --no-audit --no-fund

COPY frontend/ ./

# Vite inlines env vars at BUILD time, so the API endpoint has to be known
# here. On a site server this is empty, meaning "same origin" - nginx proxies
# /api to the backend container (see deploy/nginx.site.conf).
ARG VITE_API_ENDPOINT=""
ARG VITE_LAUNDRY_API_KEY=""
ENV VITE_API_ENDPOINT=$VITE_API_ENDPOINT
ENV VITE_LAUNDRY_API_KEY=$VITE_LAUNDRY_API_KEY

RUN npm run build

# ---- runtime ---------------------------------------------------------------
FROM nginx:1.27-alpine AS runtime

COPY --from=builder /app/dist /usr/share/nginx/html

# Both profiles ship in the image; the entrypoint selects one from TLS_ENABLED.
COPY deploy/nginx.site.conf /etc/nginx/templates/site.conf
COPY deploy/nginx.site-tls.conf /etc/nginx/templates/site-tls.conf
COPY deploy/docker-entrypoint-frontend.sh /docker-entrypoint-frontend.sh
RUN chmod +x /docker-entrypoint-frontend.sh

EXPOSE 80 443

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q --spider http://127.0.0.1/ 2>/dev/null || wget -q --no-check-certificate --spider https://127.0.0.1/ || exit 1

ENTRYPOINT ["/docker-entrypoint-frontend.sh"]
