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
# The Content-Security-Policy must name the deployment's own identity-provider origin, otherwise a
# correctly configured UI still fails its token exchange — after a successful login, with only a
# console message to show for it. The substitution happens at BUILD time on purpose: the runtime
# filesystem is read-only (a hardening invariant that is not weakened for this), so the image's
# start-time template rendering cannot be used. The default reproduces the previous hardcoded value.
ARG OIDC_CONNECT_SRC="http://localhost:8081 http://127.0.0.1:8081"
COPY --chown=101:101 deploy/nginx.conf.template /tmp/default.conf.template
RUN sed "s|\${OIDC_CONNECT_SRC}|${OIDC_CONNECT_SRC}|g" /tmp/default.conf.template > /etc/nginx/conf.d/default.conf \
    && rm /tmp/default.conf.template \
    && grep -q "connect-src 'self' http" /etc/nginx/conf.d/default.conf
USER 101
EXPOSE 8080
