#!/bin/zsh

export BUN_INSTALL="$HOME/.bun"
export NODE_INSTALL="$HOME/.local/node-v24.19.0"
export PATH="$BUN_INSTALL/bin:$NODE_INSTALL/bin:$PATH"

cd "/Users/flits/Documents/Social media authomazation" || exit 1
clear
echo "Starting LocoAgent with Anthropic Claude Opus 4.6..."
echo
if ! bun run setup-chrome; then
  echo
  echo "Chrome automation did not start; LocoAgent will open without browser control."
  echo
fi
bun start

echo
echo "LocoAgent stopped. Press any key to close this window."
read -k 1
