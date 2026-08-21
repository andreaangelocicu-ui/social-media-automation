---
description: "Show all available LocoAgent commands and shortcuts"
allowed-tools:
  - Bash
user-invocable: true
---

# LocoAgent Commands

When the user invokes `/commands`, display this reference clearly.

---

## Start

| Command | What it does |
|---------|-------------|
| `bun run setup-chrome --all` | Launch all browsers (X + LinkedIn) |
| `bun run run-tasks` | Run daily Biscuit prospecting (search + reply) |
| `bun run run-tasks -- --platform x` | X only |
| `bun run run-tasks -- --platform linkedin` | LinkedIn only |

## Monitor

| Command | What it does |
|---------|-------------|
| `bun run tail` | Watch agent actions live (open in second terminal) |
| `bun run scripts/log-operation.ts recent --limit 20` | What was posted recently |
| `cat persona/logs/$(date +%Y-%m-%d).log` | Today's full log |
| `bun run doctor --check-cdp` | Check if browsers are running |

## Stop

| Command | What it does |
|---------|-------------|
| `Ctrl+C` | Stop the running session |
| `launchctl unload ~/Library/LaunchAgents/com.locoremind.locoagent.daily.plist` | Disable daily 10 AM auto-run |
| `launchctl load ~/Library/LaunchAgents/com.locoremind.locoagent.daily.plist` | Re-enable daily 10 AM auto-run |
