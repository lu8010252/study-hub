FROM node:20-alpine
WORKDIR /app
COPY server.js ./
COPY apps ./apps
COPY public ./public
ENV PORT=8040 DATA_DIR=/data TZ=Asia/Shanghai
VOLUME ["/data"]
EXPOSE 8040
# 端口必须与上面的 ENV PORT 保持一致，否则容器会一直显示 unhealthy
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD wget -qO- http://127.0.0.1:8040/healthz || exit 1
CMD ["node", "server.js"]
