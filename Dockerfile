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

# PORT: health endpoint. JUDGE_UID/GID: the user submissions run as. The worker
# itself stays root so submissions can't read its DATABASE_URL through /proc.
# TSX cache is off because it lives in /tmp, which submissions can write to.
ENV NODE_ENV=production \
    JUDGE_BACKEND=local \
    PYTHON_BIN=python3 \
    PORT=8000 \
    JUDGE_UID=1001 \
    JUDGE_GID=1001 \
    TSX_DISABLE_CACHE=1

RUN groupadd -g 1001 judge && useradd -u 1001 -g 1001 -M -s /usr/sbin/nologin judge

EXPOSE 8000
CMD ["npx", "tsx", "worker/index.ts"]
