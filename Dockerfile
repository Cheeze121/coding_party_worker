FROM node:22-bookworm-slim

# 채점용 컴파일러/런타임: C, C++, Python, Java
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      gcc g++ python3 default-jdk-headless openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY prisma ./prisma
RUN npm install --no-audit --no-fund
COPY . .

ENV NODE_ENV=production \
    JUDGE_BACKEND=local \
    PYTHON_BIN=python3

# 채점 코드는 비root 사용자로 실행
RUN useradd -m judge && chown -R judge:judge /app
USER judge

EXPOSE 8000
CMD ["npx", "tsx", "worker/index.ts"]
