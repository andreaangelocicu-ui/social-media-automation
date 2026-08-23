# Running Reply Bot on a Mac mini

Goal: the dashboard and the agent run unattended, start on boot, survive crashes, and keep their
memory and schedule across reboots.

## One-time setup on the mini

```bash
# 1. Runtime
curl -fsSL https://bun.sh/install | bash && exec /bin/zsh
bun install
npm i -g agent-browser        # or: bun add -g agent-browser (needs node on PATH)

# 2. Config
cp .env.example .env          # set LLM_PROVIDER / LLM_API_KEY / LLM_MODEL, SKIP_PERMISSIONS=1
#    config/browser-targets.json → put YOUR handles in "account" for x / linkedin
bun run doctor

# 3. Browsers — log in once per platform; the isolated profiles persist on disk
bun run setup-chrome --target x          # log into x.com in the window that opens
bun run setup-chrome --target linkedin   # log into linkedin.com

# 4. Install the dashboard as a login service (auto-start + auto-restart)
./scripts/install-service.sh
```

## macOS settings that matter for a headless box

- **System Settings → Users & Groups → automatically log in** as this user (launchd *user* agents
  only start after login), and **Lock Screen → never require password after sleep**.
- **Energy → prevent automatic sleeping**; tick *Start up automatically after a power failure*.
- Keep Chrome from updating itself mid-run: open Chrome once, `chrome://settings/help`, let it update,
  then leave it.
- The agent needs a real display session for Chrome; a logged-in desktop (even with the screen off)
  is enough. Screen Sharing / Remote Desktop to the mini works fine alongside it.

## What persists where

| Thing | Location | Notes |
|---|---|---|
| Mode, interval, voices, sources, post schedule & ideas, don'ts, model | `dashboard/state.json` | restored on restart; an overdue auto sweep starts immediately, post slots missed by more than 3 h are skipped |
| Review queue, history, recent runs | `dashboard/state.json` | |
| Agent memory (lessons, notes) | `persona/memory.md` | editable in the dashboard; agent appends after every run |
| Context library (uploaded bio, docs, photos) | `persona/context/` | uploaded from the dashboard; every scout run reads it |
| Dedup log (every reply/comment made) | `persona/operation-log.json` | checked before every candidate post |
| Run artifacts | `dashboard/runs/*.json` | pruned after 14 days |
| Chrome profiles / logins | `~/Library/Application Support/locoagent-chrome-profile*` | |
| Service logs | `~/Library/Logs/locoagent/` | |

If the dashboard finds a platform's Chrome offline before a run it launches it itself
(`setup-chrome --target <platform>`), so a reboot doesn't need manual attention — as long as the
profile is still logged in.

## Reaching the dashboard from your laptop

The dashboard has no authentication, so keep it bound to `127.0.0.1` (the default) and tunnel:

```bash
ssh -N -L 4317:127.0.0.1:4317 you@mac-mini.local     # then open http://127.0.0.1:4317 locally
```

On a Tailscale network you can instead install with `DASHBOARD_HOST=0.0.0.0 ./scripts/install-service.sh`
and open `http://<tailscale-ip>:4317` — only do this when the mini is not reachable from the open internet.

## Day-to-day

```bash
tail -f ~/Library/Logs/locoagent/dashboard.log        # service output
launchctl kickstart -k gui/$(id -u)/com.locoagent.dashboard   # restart
./scripts/install-service.sh uninstall                 # remove the service
```
