# syntax=docker/dockerfile:1

# Stage 1: Build Zalo Mini App / Web frontend bundle -> /app/zalo-miniapp-frontend/www
FROM node:20-alpine AS frontend-builder
WORKDIR /app/zalo-miniapp-frontend
COPY zalo-miniapp-frontend/package*.json ./
RUN npm ci
COPY zalo-miniapp-frontend/ ./
RUN npm run build

# Stage 2: Install production-only backend dependencies
FROM node:20-alpine AS backend-deps
WORKDIR /app/sedinco_backend
COPY sedinco_backend/package*.json ./
RUN npm ci --omit=dev

# Stage 3: Minimal non-root runtime image
FROM node:20-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Preserve exact relative layout expected by sedinco_backend/src/app.js:
# path.join(__dirname, '../../zalo-miniapp-frontend/www') -> /app/zalo-miniapp-frontend/www
COPY --chown=node:node sedinco_backend/ ./sedinco_backend/
COPY --from=backend-deps --chown=node:node /app/sedinco_backend/node_modules ./sedinco_backend/node_modules
COPY --from=frontend-builder --chown=node:node /app/zalo-miniapp-frontend/www ./zalo-miniapp-frontend/www

RUN mkdir -p /app/sedinco_backend/logs \
    && chown node:node /app /app/sedinco_backend /app/sedinco_backend/logs /app/zalo-miniapp-frontend

USER node
EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "const http=require('http');const port=process.env.PORT||5000;const req=http.get('http://127.0.0.1:'+port+'/api/healthz',(res)=>{res.resume();process.exit(res.statusCode===200?0:1);});req.on('error',()=>process.exit(1));req.setTimeout(4000,()=>{req.destroy();process.exit(1);});"

CMD ["node", "sedinco_backend/server.js"]
