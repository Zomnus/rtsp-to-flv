# 逍遥派 nginx-rtmp 镜像
# 使用预编译的 nginx + rtmp 模块
FROM tipresys/nginx-rtmp:latest

# 复制配置
COPY nginx.conf /etc/nginx/nginx.conf

# 创建目录
RUN mkdir -p /usr/share/nginx/html /var/recordings

EXPOSE 1935 8080

CMD ["nginx", "-g", "daemon off;"]
