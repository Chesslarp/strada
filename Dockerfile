FROM node:26-slim
WORKDIR /app
RUN mkdir -p /data && chown node:node /data
COPY --chown=node:node ["package.json","package-lock.json","Play.html","Server.cjs","./"]
COPY --chown=node:node src ./src
RUN npm ci --omit=dev && npm cache clean --force
ENV PORT=8787 MC_HOST=0.0.0.0 MC_DATA_DIR=/data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=4s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","Server.cjs"]
