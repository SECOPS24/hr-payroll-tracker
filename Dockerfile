FROM node:22-slim
WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY public ./public
# No runtime dependencies; npm is not needed at runtime.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    && mkdir -p /data && chown node:node /data
ENV DATA_DIR=/data
EXPOSE 3000
USER node
CMD ["node", "server.js"]
