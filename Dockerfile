# SPDX-License-Identifier: GPL-3.0-or-later
# Companion service image (no runtime npm dependencies).
# Build from the repository root:  docker build -t navidrome-wrapped .
FROM node:22-alpine
WORKDIR /app
COPY web/server.mjs web/blend.mjs web/calendar.mjs ./
COPY web/public ./public
RUN mkdir -p /data && chown node:node /data
ENV HOST=0.0.0.0 PORT=8787 DATA_DIR=/data NODE_ENV=production
USER node
VOLUME /data
EXPOSE 8787
CMD ["node", "server.mjs"]
