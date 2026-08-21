# AGENT.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

LocoAgent is an AI-powered social-media agent that autonomously operates real accounts through genuine browser automation (Chrome CDP via `agent-browser`). It is a fork of the Claude Code CLI source tree, re-purposed for social automation: the agentic loop, tools, slash commands, and Ink/React terminal UI live in `src/` (treat as vendored dependency), with a thin LocoAgent-specific layer (skills, workflows, persona, operation log) layered on top outside `src/`.

## Common Commands

```bash
# Start interactive REPL
bun start

# Single headless task
bun start -p "open X.com and like the first post about AI agents"

# Type checking (no unit test suite — this is the primary validation)
bun run typecheck

# Platform-layer unit tests only
bun test scripts

# Run a single test file
bun test scripts/lib/config.test.ts

# Health check
bun run doctor
bun run doctor --check-cdp    # also probe CDP ports

# Chrome setup (isolated persistent profile, never your everyday Chrome)
bun run setup-chrome           # default target (x:9222)
bun run setup-chrome --all     # all platforms
bun run setup-chrome --target linkedin

# Workflow engine
bun run workflow list
bun run workflow run --id <id>       # blocking
bun run workflow start --id <id>     # background
bun run workflow daemon --id <id>    # repeating
bun run workflow stop --id <id>
bun run workflow reset --id <id>

# Task scheduling
bun run run-tasks
bun run run-tasks:dry          # preview prompt without running

# Trajectory monitor (live agent watching, run in second terminal)
bun run tail

# Operation log
bun run scripts/log-operation.ts check --platform x --action like --url <url>
bun run scripts/log-operation.ts add --platform x --action like --url <url> --status success
```

## Architecture

### Two Layers

1. **`src/`** — Vendored Claude Code CLI. Treat as a dependency. Contains the agentic loop (`query.ts`), ~40 tools, ~90 slash commands, Ink/React terminal UI, multi-provider LLM shim (`src/services/api/openaiShim.ts`), and MCP support. Entry point: `src/entrypoints/cli.tsx`.

2. **Everything outside `src/`** — The LocoAgent-specific layer:
   - `scripts/` — Setup, health check, operation log, task scheduler, workflow engine, trajectory monitor, and `scripts/lib/` platform abstraction (host/device/config/target-lock)
   - `skills/<platform>/SKILL.md` — Platform operation playbooks loaded as slash commands (e.g., `/x-com`)
   - `workflows/` — Deterministic browser-automation pipelines (JSON definitions + TypeScript executors)
   - `config/browser-targets.json` — Single source of truth for per-platform CDP ports, proxy, and profile
   - `persona/` — Gitignored directory for persona definition, tasks, and operation log
   - `stubs/globals.ts` — Bun preload: loads `.env`, translates `LLM_*` vars to internal vars, pins `agent-browser` to CDP config, injects `--dangerously-skip-permissions` when `SKIP_PERMISSIONS=1`

### The Seam: `src/constants/prompts.ts`

This is the integration point between the two layers. It shells out at session start to inject persona, tasks, operation-log summary, and workflow status into the system prompt. When modifying what the agent "knows" at startup, this is the file to edit.

### Browser Automation Model

- One isolated Chrome per platform, each on its own CDP port (defined in `config/browser-targets.json`)
- `agent-browser` is always called with `--cdp <port>` in workflows; the project-level `agent-browser.json` pins the default to port 9222 for interactive use
- Same-platform workflows run serially (per-platform file lock in `workflows/.locks/`); different platforms run in parallel
- Never automate login — users log in manually in the isolated Chrome window once

### Workflow Executor Contract

Executors in `workflows/executors/` must:
- Accept `--config <json>` CLI argument (engine injects `cdpPort`, `profile`, `proxy`, `device` from browser-targets)
- Log to **stderr** (`console.error`)
- Emit a single JSON object `{stepsCompleted, stepsTotal}` as the **last line of stdout** (`console.log`)
- Always use `agent-browser --cdp ${config.cdpPort}` — never bare `agent-browser`

### Operation Log Deduplication

The agent checks `persona/operation-log.json` before every action and records after. The 30-day summary is injected into the system prompt. Workflows maintain their own dedup stores in `workflows/.tmp/` (e.g., `posted-papers.json`, `replied-posts.json`).

## Tech Stack

- **Runtime:** Bun (not Node)
- **Language:** TypeScript (TSX for UI components)
- **UI:** React + Ink (terminal renderer)
- **Browser:** agent-browser + Chrome CDP
- **LLM:** Anthropic SDK + OpenAI-compatible shim (DeepSeek, OpenRouter, OpenAI, Ollama, etc.)
- **Config:** `.env` auto-loaded via `stubs/globals.ts` preload (configured in `bunfig.toml`)

## Key Conventions

- `LLM_*` env vars are the user-facing front door; they map to legacy `OPENAI_*` / `ANTHROPIC_*` vars in `stubs/globals.ts`
- Commit messages use conventional format: `feat:`, `fix:`, `docs:`, `refactor:`, `chore:`
- No unit test suite for most code — validate with `bun run typecheck` and real `bun start -p "..."` runs; `bun test scripts` covers platform-layer utilities
- Skills auto-discover at startup from `skills/<platform>/SKILL.md` with YAML frontmatter
- Workflow definitions auto-discover from `workflows/*.json` (excluding `state.json`)
- `persona/` is gitignored and optional — the agent runs without it
- `workflows/state.json` and `workflows/.tmp/` are gitignored runtime state
