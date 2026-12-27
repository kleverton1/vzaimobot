FROM node:24-alpine
WORKDIR /app
COPY index.html ./
COPY server/index.js server/package.json ./server/
ENV DB_PATH=/data/bot.db
RUN mkdir /data && chown node /data
USER node
CMD ["node","server/index.js"]
