FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
WORKDIR /app
COPY api.mjs guide.mjs elf.mjs elf-hooks.mjs server.mjs worker-fsm.mjs ./
COPY public/ public/
RUN chmod -R a+rX,go-w /app && mkdir -p /data && chown node:node /data
ARG VERSION=local
ENV VERSION=$VERSION HOST=0.0.0.0 PORT=3000 DB_PATH=/data/channel.sqlite
EXPOSE 3000
USER node
CMD ["node", "server.mjs"]
