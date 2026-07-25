FROM node:24.18.0-alpine3.23 AS build
WORKDIR /workspace
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --ignore-scripts
COPY frontend/ .
# Identity-provider URL is a deployment fact baked at build time. Empty keeps the historical
# default (port 8081 of the host serving the UI); a deployment whose IdP lives elsewhere states it.
ARG VITE_OIDC_REALM_URL=""
ENV VITE_OIDC_REALM_URL=$VITE_OIDC_REALM_URL
RUN npm run gate

FROM nginxinc/nginx-unprivileged:1.29.3-alpine AS runtime
COPY --from=build --chown=101:101 /workspace/dist /usr/share/nginx/html
COPY --chown=101:101 deploy/nginx.conf /etc/nginx/conf.d/default.conf
USER 101
EXPOSE 8080
