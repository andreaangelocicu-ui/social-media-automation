#!/bin/bash
# daily-run.sh — launched by macOS launchd every day at 10:00
# Starts the isolated Chrome(s), then runs the Biscuit prospecting session.

set -euo pipefail

export PATH="/Users/flits/.bun/bin:$PATH"
cd "/Users/flits/Documents/Social media authomazation"

LOG_DIR="persona/logs"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/$(date +%Y-%m-%d).log"

echo "=== Daily run started: $(date) ===" >> "$LOG_FILE"

# Ensure Chrome instances are up (idempotent — reconnects if already running)
bun run setup-chrome >> "$LOG_FILE" 2>&1 || true
bun run setup-chrome --target linkedin >> "$LOG_FILE" 2>&1 || true

# Wait a few seconds for CDP to stabilize
sleep 3

# Run the prospecting session
bun run run-tasks >> "$LOG_FILE" 2>&1

echo "=== Daily run finished: $(date) ===" >> "$LOG_FILE"
