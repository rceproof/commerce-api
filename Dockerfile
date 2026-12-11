# ===== 빌드 단계 (builder): TypeScript 컴파일 =====
FROM node:22-slim AS builder
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

# ===== 운영 단계 (runtime): 빌드 결과만 담은 경량 이미지 =====
FROM node:22-slim
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
COPY --from=builder /app/migrations ./migrations

EXPOSE 3000
USER node
# 서버 시작 전에 마이그레이션 적용 (멱등 — 적용할 게 없으면 바로 통과)
CMD ["sh", "-c", "npm run migrate:up && exec node dist/src/index.js"]