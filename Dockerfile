FROM node:24-alpine
WORKDIR /app
COPY --chown=node:node index.html ./
COPY --chown=node:node tour/ ./tour/
COPY --chown=node:node server/index.js server/content.js server/proofs.js server/community.js server/growth.js server/external.js server/package.json ./server/
ENV DB_PATH=/data/bot.db
RUN mkdir /data && chown node /data
CMD ["sh","-c","chown node:node /data && exec su -s /bin/sh node -c 'exec node server/index.js'"]
