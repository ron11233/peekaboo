# Image for local development. Used by both the API and the migration container.
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build
# start-dev.sh restores src/ from this copy.
RUN cp -a src src.image
CMD ["sh", "start-dev.sh"]
