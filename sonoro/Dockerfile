FROM node:22-bookworm-slim

# ffmpeg trae libwebp (stickers), libopus (notas de voz) y libx264 (.toimg animado)
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src

ENV NODE_ENV=production \
    AUTH_DIR=/data/auth \
    DATA_DIR=/data/store

VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "src/index.js"]
