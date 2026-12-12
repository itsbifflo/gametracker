FROM node:24-alpine

LABEL org.opencontainers.image.title="GameTracker"
LABEL org.opencontainers.image.description="A lightweight, private, local-first, and 100% free game tracker."
LABEL org.opencontainers.image.source="https://github.com/itsbifflo/gametracker"
LABEL org.opencontainers.image.licenses="AGPL-3.0-only"

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080

WORKDIR /app

COPY --chown=node:node assets ./assets
COPY --chown=node:node js ./js
COPY --chown=node:node server ./server
COPY --chown=node:node config.js index.html manifest.json package.json robots.txt style.css sw.js ./

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "server/node/index.js"]
