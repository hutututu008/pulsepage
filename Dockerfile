FROM node:22-alpine
WORKDIR /app
COPY server.js config.json ./
ENV PORT=3000 DATA_DIR=/app/data
VOLUME ["/app/data"]
EXPOSE 3000
CMD ["node", "server.js"]
