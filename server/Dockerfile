# Image of the API and of every service without a browser (see Dockerfile.worker), in two stages:
# - dev: local development with live reload. compose.yaml builds this one.
# - production: the built code only, as it runs on ECS. infra/env.sh builds it for ARM64.
FROM node:24-alpine AS dev
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build
CMD ["npm", "run", "start:dev"]

FROM node:24-alpine AS production
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
# The certificates of RDS, which DATABASE_SSL=verify trusts. A new build fetches the current ones.
RUN wget -qO rds-global-bundle.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
COPY --from=dev /app/dist ./dist
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/main.js"]
