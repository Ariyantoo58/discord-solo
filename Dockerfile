# Discord Solo: one image = API + web UI + the Discord engine (Google Chrome stable, headful under Xvfb like prod).
FROM node:22-bookworm-slim AS web
WORKDIR /build/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund --legacy-peer-deps
COPY web/ ./
RUN npm run build

FROM node:22-bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg xvfb xauth fonts-noto fonts-noto-color-emoji tini \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
 && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable \
 && apt-get purge -y gnupg && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY migrations ./migrations
COPY seed ./seed
COPY scripts/set-owner.js scripts/ai-canary.js scripts/seed-lead-filter.js ./scripts/
COPY docker/entrypoint.sh ./docker/entrypoint.sh
COPY --from=web /build/web/dist ./web/dist
RUN useradd --create-home --uid 10001 solo && mkdir -p /data && chown solo:solo /data
USER solo
# BROWSER_SANDBOX=false: Docker's default seccomp profile forbids the namespaces Chrome's sandbox needs (checked
# 2026-11-19: "setuid sandbox: failed to move to new namespaces"). To turn it on, run the container with a Chrome
# seccomp profile (security_opt) and set BROWSER_SANDBOX=true. Chrome never receives the app's secrets either way.
ENV NODE_ENV=production DATA_DIR=/data WEB_DIR=/app/web/dist BROWSER_CHANNEL=chrome BROWSER_HEADLESS=false BROWSER_SANDBOX=false
EXPOSE 18610
# B2 (2026-11-24): tini (PID 1) -> entrypoint.sh starts Xvfb in the background and EXECs node, so a docker stop /
# compose down / recreate sends SIGTERM straight to node, which closes Chrome cleanly (was: tini -> xvfb-run's shell ->
# node; the shell died on SIGTERM and the kernel SIGKILLed node + Chrome, leaving the profile locked).
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "--", "/app/docker/entrypoint.sh"]
CMD ["node", "src/main.js"]
