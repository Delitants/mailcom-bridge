FROM node:22-alpine3.24

RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY bin ./bin
USER node
EXPOSE 1993 1587
CMD ["node", "src/bridge.mjs"]
