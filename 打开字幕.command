#!/bin/bash
# 双击运行：在本机起一个只对自己开放的小服务器，并用 Chrome 打开字幕页。
# 关掉这个终端窗口，服务器就停了。
# 默认用 8765 端口；它被别的服务占着时依次试 8766 到 8775。
# 浏览器按端口分开保存设置，换了端口要重新填一次 API key。
cd "$(dirname "$0")"
port=""
for p in $(seq 8765 8775); do
  if ! lsof -iTCP:$p -sTCP:LISTEN >/dev/null 2>&1; then
    python3 -m http.server $p --bind 127.0.0.1 >/dev/null 2>&1 &
    sleep 0.5
    port=$p; break
  fi
  # 端口上已经是这个字幕页（比如上次没关的窗口），直接用它
  if curl -s --max-time 2 "http://127.0.0.1:$p/" | grep -q "<title>同传字幕</title>"; then
    port=$p; break
  fi
done
if [ -z "$port" ]; then echo "8765 到 8775 的端口都被占用了，关掉一些本地服务后再试。"; exit 1; fi
open -a "Google Chrome" "http://127.0.0.1:$port/" 2>/dev/null || open "http://127.0.0.1:$port/"
wait
