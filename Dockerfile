FROM node:24-alpine
WORKDIR /app
COPY --chown=node:node index.html ./
COPY --chown=node:node server/index.js server/package.json ./server/
ENV DB_PATH=/data/bot.db
RUN mkdir /data && chown node /data
USER node
CMD ["node","server/index.js"]
