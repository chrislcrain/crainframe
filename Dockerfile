FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8794
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
# The example profile; no profile is used unless CRAINFRAME_PROFILE_DIR names
# one (profiles/example, or a directory mounted from outside).
COPY profiles ./profiles
EXPOSE 8794
# Prometheus metrics, served only when METRICS_PORT is set (the cluster sets 9464).
EXPOSE 9464
USER node
CMD ["node", "dist/server/server/index.js"]
