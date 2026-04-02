# RTSP to FLV 流媒体转换服务
FROM node:20-alpine

WORKDIR /app

# 安装系统依赖：
#   ffmpeg          - 视频转码
#   python3 + make + g++ - better-sqlite3 原生模块编译
#   sqlite          - SQLite 运行时库
RUN apk add --no-cache \
    ffmpeg \
    python3 \
    make \
    g++ \
    sqlite

# 先复制 package.json，利用 Docker 层缓存
COPY package*.json ./

# 安装 Node 依赖（含原生模块编译）
RUN npm install --production

# 再复制源码
COPY . ./

# 创建媒体目录和数据目录
RUN mkdir -p /app/media /app/data

# 声明匿名卷，防止外部挂载覆盖 node_modules
VOLUME ["/app/media"]

EXPOSE 3000 1935 8080

CMD ["node", "index.js"]
