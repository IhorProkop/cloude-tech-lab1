FROM node:24.22.0-bookworm-slim

WORKDIR /app

COPY package.json ./
COPY src ./src

USER node

EXPOSE 8080
CMD ["node", "src/index.mjs"]
