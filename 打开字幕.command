#!/bin/bash
# 双击运行：在本机 8765 端口起一个只对自己开放的小服务器，并用 Chrome 打开字幕页。
# 关掉这个终端窗口，服务器就停了。
cd "$(dirname "$0")"
if ! lsof -iTCP:8765 -sTCP:LISTEN >/dev/null 2>&1; then
  python3 -m http.server 8765 --bind 127.0.0.1 >/dev/null 2>&1 &
  sleep 0.5
fi
open -a "Google Chrome" "http://127.0.0.1:8765/" 2>/dev/null || open "http://127.0.0.1:8765/"
wait
