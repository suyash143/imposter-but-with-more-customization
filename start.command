#!/bin/bash
# Double-click this file (or run ./start.command) to start the game.
# If ngrok is installed, it also opens a public tunnel and shows the link in the Host panel.
cd "$(dirname "$0")" || exit 1
PORT="${PORT:-3000}"

if ! command -v python3 >/dev/null 2>&1; then
  echo "Python 3 is not installed. Install it with:  xcode-select --install   (or: brew install python)"
  read -r -p "Press Enter to close..."
  exit 1
fi

if command -v ngrok >/dev/null 2>&1; then
  echo "Starting ngrok tunnel on port $PORT..."
  ngrok http "$PORT" --log=stdout > ngrok.log 2>&1 &
  NGROK_PID=$!
  trap 'kill $NGROK_PID 2>/dev/null' EXIT INT TERM
else
  echo "(ngrok not found — install with: brew install ngrok — friends on your Wi-Fi can still join.)"
fi

PORT="$PORT" python3 server.py
