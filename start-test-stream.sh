#!/bin/bash
# 测试用 RTSP 流启动脚本
# 将本地屏幕 capture 转换为 RTSP 流供测试使用

# 使用 ffmpeg 将屏幕捕获推送到 RTMP 服务器
# 注意：需要先启动 Docker 容器中的 node-media-server

echo "📺 启动测试用屏幕捕获流..."

ffmpeg -f avfoundation -i "1" \
  -c:v libx264 -preset ultrafast -tune zerolatency \
  -c:a aac \
  -f flv \
  rtmp://localhost:1935/live/screen_test

echo "流已停止"
