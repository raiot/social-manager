FROM node:22-bookworm-slim

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV DISPLAY=:99

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    cron \
    dumb-init \
    fluxbox \
    procps \
    websockify \
    x11vnc \
    xvfb \
    novnc \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare yarn@1.22.22 --activate

COPY package.json tsconfig.json ./
RUN yarn install --production=false --non-interactive \
  && yarn playwright install --with-deps chromium

COPY docker/scheduler.cron /etc/cron.d/social-manager
RUN chmod 0644 /etc/cron.d/social-manager && crontab /etc/cron.d/social-manager

COPY . .
RUN mkdir -p /app/data/browser-profile /app/data/screenshots /app/data/logs

ENTRYPOINT ["dumb-init", "--"]
