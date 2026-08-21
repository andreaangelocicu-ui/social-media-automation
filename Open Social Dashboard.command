#!/bin/zsh
export BUN_INSTALL="$HOME/.bun"
export NODE_INSTALL="$HOME/.local/node-v24.19.0"
export PATH="$BUN_INSTALL/bin:$NODE_INSTALL/bin:$PATH"
cd "/Users/flits/Documents/Social media authomazation" || exit 1
clear
echo "Opening Social Control Room at http://127.0.0.1:4317"
echo "Keep this window open while using the dashboard."
bun run dashboard &
dashboard_pid=$!
sleep 1
open "http://127.0.0.1:4317"
wait "$dashboard_pid"
