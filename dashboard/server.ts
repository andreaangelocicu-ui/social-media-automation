#!/usr/bin/env bun

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')
const PORT = Number(process.env.DASHBOARD_PORT || 4317)
const HOST = '127.0.0.1'
const STATE_PATH = join(import.meta.dir, 'state.json')
const WORKFLOWS_DIR = join(ROOT, 'workflows')
const SETTINGS_PATH = join(import.meta.dir, 'settings.json')
const SETTINGS_HISTORY_DIR = join(import.meta.dir, 'settings-history')
const PROJECTS_DIR = join(homedir(), '.claude', 'projects')
const SESSION_DIRS = [
  join(PROJECTS_DIR, ROOT.replace(/[\/ ]/g, '-')),
  join(PROJECTS_DIR, '-Users-flits-Documents-Codex-2026-08-21-this-is-what-we-have-here-locoagent'),
]

type EventItem = { id: string; ts: string; kind: string; title: string; detail?: string }
type ManagedProcess = ReturnType<typeof Bun.spawn>
let agentProcess: ManagedProcess | null = null
let browserProcess: ManagedProcess | null = null
let processStartedAt: string | null = null
const runtimeEvents: EventItem[] = []

const defaultSettings = {
  icpRoles: 'RevOps, Operations, Marketing Ops, Sales Ops, CRM owners, Business Systems leaders, founders',
  icpCompanies: 'B2B software and technology-enabled companies with growing internal-tool and automation needs',
  icpPains: 'Fragmented knowledge and business logic; infrastructure burden; permissions and governance; maintenance and ownership; non-technical teams blocked from building',
  excludedAudiences: 'Students, consumer-only creators, engagement bait, direct competitors, accounts with no clear business context',
  postTopics: 'Shared company knowledge, reusable business logic, governed internal software, infrastructure handled by default, proactive maintenance',
  postTone: 'Specific, calm, practical, credible, concise, never hype-driven',
  ctaStyle: 'Use a soft invitation only when relevant; prioritize a useful point of view over asking for a demo',
  prohibitedClaims: 'No invented customer results, metrics, integrations, security certifications, or capabilities',
  commentApproach: 'Lead with a specific observation about the post. Add one useful insight. Connect to Biscuit only when it follows naturally from the problem.',
  commentTone: 'Peer-to-peer, thoughtful, direct, non-salesy, no generic praise',
  promotionLevel: 'subtle',
  commentRules: 'Do not repeat the post. Do not use canned compliments. Do not force Biscuit into weak-fit conversations. Avoid hashtags and excessive emojis.',
  approvalMode: 'approval_required',
  xLimit: 20,
  linkedinLimit: 8,
  minEngagement: 30,
  lookbackDays: 3,
}

function readJSON<T>(path: string, fallback: T): T {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T } catch { return fallback }
}
function loadSettings(): typeof defaultSettings { return { ...defaultSettings, ...readJSON<Partial<typeof defaultSettings>>(SETTINGS_PATH, {}) } }
function clampNumber(value: unknown, fallback: number, max: number): number { const parsed = Number(value); return Number.isFinite(parsed) ? Math.max(0, Math.min(max, Math.round(parsed))) : fallback }
function normalizeSettings(input: any): typeof defaultSettings {
  const current = loadSettings()
  const text = (key: keyof typeof defaultSettings) => sanitize(input?.[key] ?? current[key]).slice(0, 4000)
  const promotionLevel = ['none', 'subtle', 'direct'].includes(input?.promotionLevel) ? input.promotionLevel : current.promotionLevel
  const approvalMode = ['draft_only', 'approval_required', 'auto_post'].includes(input?.approvalMode) ? input.approvalMode : current.approvalMode
  return { icpRoles: text('icpRoles'), icpCompanies: text('icpCompanies'), icpPains: text('icpPains'), excludedAudiences: text('excludedAudiences'), postTopics: text('postTopics'), postTone: text('postTone'), ctaStyle: text('ctaStyle'), prohibitedClaims: text('prohibitedClaims'), commentApproach: text('commentApproach'), commentTone: text('commentTone'), promotionLevel, commentRules: text('commentRules'), approvalMode, xLimit: clampNumber(input?.xLimit, current.xLimit, 100), linkedinLimit: clampNumber(input?.linkedinLimit, current.linkedinLimit, 100), minEngagement: clampNumber(input?.minEngagement, current.minEngagement, 1000000), lookbackDays: clampNumber(input?.lookbackDays, current.lookbackDays, 90) }
}
function updateManagedBlock(path: string, heading: string, content: string): void {
  const start = '<!-- DASHBOARD_SETTINGS_START -->'; const end = '<!-- DASHBOARD_SETTINGS_END -->'
  const block = `${start}\n# ${heading}\n\nThese are the latest dashboard-managed instructions and override conflicting guidance above.\n\n${content.trim()}\n${end}`
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const pattern = new RegExp(`${start}[\\s\\S]*?${end}`, 'm')
  writeFileSync(path, (pattern.test(existing) ? existing.replace(pattern, block) : `${existing.trim()}\n\n---\n\n${block}`).trim() + '\n')
}
function applySettings(settings: typeof defaultSettings): void {
  updateManagedBlock(join(ROOT, 'persona', 'persona.md'), 'Dashboard Strategy Settings', `## Ideal customer profile\n- Roles: ${settings.icpRoles}\n- Company profile: ${settings.icpCompanies}\n- Priority pains: ${settings.icpPains}\n- Exclude: ${settings.excludedAudiences}\n\n## Posting strategy\n- Topics: ${settings.postTopics}\n- Tone: ${settings.postTone}\n- CTA approach: ${settings.ctaStyle}\n- Prohibited claims: ${settings.prohibitedClaims}\n\n## Commenting approach\n- Method: ${settings.commentApproach}\n- Tone: ${settings.commentTone}\n- Promotion level: ${settings.promotionLevel}\n- Rules: ${settings.commentRules}`)
  const approval = settings.approvalMode === 'draft_only' ? 'DRAFT ONLY: never submit a post or comment.' : settings.approvalMode === 'approval_required' ? 'APPROVAL REQUIRED: prepare drafts and wait for explicit user approval before submitting.' : 'AUTO POST: posting is allowed within the limits and rules below.'
  updateManagedBlock(join(ROOT, 'persona', 'tasks.md'), 'Dashboard Execution Settings', `## Publishing mode\n${approval}\n\n## Current limits\n- X replies per session: ${settings.xLimit}\n- LinkedIn comments per session: ${settings.linkedinLimit}\n- Minimum likes/reactions: ${settings.minEngagement}\n- Default lookback window: ${settings.lookbackDays} days\n\nThe ICP, posting strategy, and commenting approach are defined in the dashboard-managed section of persona.md.`)
}
function saveSettings(input: any): typeof defaultSettings {
  const settings = normalizeSettings(input)
  mkdirSync(SETTINGS_HISTORY_DIR, { recursive: true })
  if (existsSync(SETTINGS_PATH)) writeFileSync(join(SETTINGS_HISTORY_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`), readFileSync(SETTINGS_PATH))
  writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2) + '\n'); applySettings(settings); addEvent('control', 'Strategy settings updated', `Publishing mode: ${settings.approvalMode}`); return settings
}
function isBlocked(): boolean { return readJSON<{ blocked?: boolean }>(STATE_PATH, {}).blocked === true }
function setBlocked(blocked: boolean): void { writeFileSync(STATE_PATH, JSON.stringify({ blocked, changedAt: new Date().toISOString() }, null, 2) + '\n') }
function sanitize(value: unknown): string {
  return String(value ?? '').replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-…redacted').replace(/sk-[A-Za-z0-9_-]{12,}/g, 'sk-…redacted').replace(/(API_KEY\s*[=:]\s*)\S+/gi, '$1…redacted').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim()
}
function addEvent(kind: string, title: string, detail?: string): void {
  runtimeEvents.push({ id: crypto.randomUUID(), ts: new Date().toISOString(), kind, title, detail: detail ? sanitize(detail).slice(0, 1200) : undefined })
  if (runtimeEvents.length > 250) runtimeEvents.splice(0, runtimeEvents.length - 250)
}
async function capture(stream: ReadableStream<Uint8Array> | null, kind: string): Promise<void> {
  if (!stream) return
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  while (true) {
    const { value, done } = await reader.read(); if (done) break
    pending += value
    const lines = pending.split(/\r?\n/); pending = lines.pop() ?? ''
    for (const line of lines) if (sanitize(line)) addEvent(kind, kind === 'error' ? 'Process warning' : 'Process output', line)
  }
}
function spawnCaptured(command: string[], kind: string): ManagedProcess {
  const child = Bun.spawn(command, { cwd: ROOT, env: { ...process.env, BUN_INSTALL: join(homedir(), '.bun'), PATH: `${join(homedir(), '.bun/bin')}:${join(homedir(), '.local/node-v24.19.0/bin')}:${process.env.PATH ?? ''}` }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  capture(child.stdout as ReadableStream<Uint8Array>, kind).catch(() => {})
  capture(child.stderr as ReadableStream<Uint8Array>, 'error').catch(() => {})
  return child
}
function stopAgent(): boolean {
  if (!agentProcess) return false
  try { agentProcess.kill('SIGTERM') } catch {}
  agentProcess = null; processStartedAt = null; addEvent('control', 'Agent stopped from dashboard'); return true
}
function collectSessionFiles(dir: string, depth = 0): string[] {
  if (!existsSync(dir) || depth > 4) return []
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(path)
    if (entry.isDirectory()) files.push(...collectSessionFiles(path, depth + 1))
  }
  return files
}
function sessionFiles(): string[] {
  return SESSION_DIRS.flatMap(dir => collectSessionFiles(dir)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
}
function latestSessionPath(): string | null { return sessionFiles()[0] ?? null }
function latestSessionEvents(): EventItem[] {
  const events: EventItem[] = []
  for (const path of sessionFiles().slice(0, 10)) {
    const raw = readFileSync(path, 'utf8'); const subagent = path.includes('/subagents/')
    for (const line of raw.slice(Math.max(0, raw.length - 450_000)).split('\n').slice(-160)) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line) as any; const ts = entry.timestamp || new Date(statSync(path).mtimeMs).toISOString()
        if (entry.type === 'queue-operation' && entry.operation === 'enqueue') events.push({ id: entry.uuid || crypto.randomUUID(), ts, kind: 'task', title: 'New task', detail: sanitize(entry.content).slice(0, 1800) })
        if (entry.type === 'assistant' && Array.isArray(entry.message?.content)) for (const block of entry.message.content) {
          if (block.type === 'text' && block.text) events.push({ id: `${entry.uuid || crypto.randomUUID()}-text`, ts, kind: 'agent', title: subagent ? 'Sub-agent comment' : 'Agent comment', detail: sanitize(block.text).slice(0, 2200) })
          if (block.type === 'tool_use' && !['TaskCreate', 'TaskUpdate', 'TodoWrite'].includes(block.name)) events.push({ id: `${entry.uuid || crypto.randomUUID()}-${block.id || block.name}`, ts, kind: 'tool', title: `${subagent ? 'Sub-agent' : 'Tool'} · ${sanitize(block.name)}`, detail: sanitize(block.name === 'Bash' ? block.input?.command : JSON.stringify(block.input || {})).slice(0, 900) })
        }
        if (entry.type === 'user' && !entry.isMeta && Array.isArray(entry.message?.content)) for (const block of entry.message.content) if (block.type === 'tool_result') {
          const result = typeof block.content === 'string' ? block.content : JSON.stringify(block.content || '')
          events.push({ id: `${entry.uuid || crypto.randomUUID()}-result`, ts, kind: 'result', title: subagent ? 'Sub-agent result' : 'Tool result', detail: sanitize(result).slice(0, 1000) })
        }
      } catch {}
    }
  }
  return events.sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime()).slice(-180)
}
function latestPlan(): Array<{ content: string; status: string }> {
  const path = sessionFiles().find(file => !file.includes('/subagents/'))
  if (!path) return []
  const tasks = new Map<string, { content: string; status: string }>()
  let todoPlan: Array<{ content: string; status: string }> = []
  for (const line of readFileSync(path, 'utf8').slice(-900_000).split('\n')) {
    if (!line.trim()) continue
    try {
      const entry = JSON.parse(line) as any
      if (entry.toolUseResult?.task?.id) tasks.set(String(entry.toolUseResult.task.id), { content: sanitize(entry.toolUseResult.task.subject), status: tasks.get(String(entry.toolUseResult.task.id))?.status || 'pending' })
      if (entry.type === 'assistant' && Array.isArray(entry.message?.content)) for (const block of entry.message.content) {
        if (block.type === 'tool_use' && block.name === 'TodoWrite' && Array.isArray(block.input?.todos)) todoPlan = block.input.todos.slice(0, 20).map((todo: any) => ({ content: sanitize(todo.content).slice(0, 500), status: ['completed', 'in_progress', 'pending'].includes(todo.status) ? todo.status : 'pending' }))
        if (block.type === 'tool_use' && block.name === 'TaskUpdate' && block.input?.taskId) { const id = String(block.input.taskId); const existing = tasks.get(id); if (existing) tasks.set(id, { ...existing, status: ['completed', 'in_progress', 'pending'].includes(block.input.status) ? block.input.status : existing.status }) }
      }
    } catch {}
  }
  if (todoPlan.length) return todoPlan
  return [...tasks.entries()].sort(([a], [b]) => Number(a) - Number(b)).map(([, task]) => task)
}
function operations() { const data = readJSON<{ operations?: any[] }>(join(ROOT, 'persona', 'operation-log.json'), {}); return Array.isArray(data.operations) ? data.operations : [] }
function workflowSnapshot() {
  const state = readJSON<any>(join(WORKFLOWS_DIR, 'state.json'), { workflows: {} })
  return readdirSync(WORKFLOWS_DIR).filter(f => f.endsWith('.json') && f !== 'state.json').map(f => readJSON<any>(join(WORKFLOWS_DIR, f), null)).filter(Boolean).map(def => ({ id: def.id, name: def.name, platform: def.platform || '—', schedule: def.schedule || 'manual', status: state.workflows?.[def.id]?.status || 'idle', runCount: state.workflows?.[def.id]?.runCount || 0, lastRun: state.workflows?.[def.id]?.lastRun || null }))
}
function envSummary() {
  const env = existsSync(join(ROOT, '.env')) ? readFileSync(join(ROOT, '.env'), 'utf8') : ''
  const get = (key: string) => env.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1]?.trim() || 'unset'
  return { provider: get('LLM_PROVIDER'), model: get('LLM_MODEL'), keyConfigured: !['unset', ''].includes(get('LLM_API_KEY')) }
}
async function browsers() {
  const registry = readJSON<any>(join(ROOT, 'config', 'browser-targets.json'), { targets: {} })
  return Promise.all(Object.entries<any>(registry.targets || {}).map(async ([platform, target]) => { let online = false; try { online = (await fetch(`http://127.0.0.1:${target.cdpPort}/json/version`, { signal: AbortSignal.timeout(650) })).ok } catch {}; return { platform, port: target.cdpPort, online } }))
}
async function snapshot() {
  const ops = operations(); const recent = ops.filter((op: any) => new Date(op.ts).getTime() >= Date.now() - 86_400_000); const successful = recent.filter((op: any) => op.status === 'success').length; const workflows = workflowSnapshot()
  const sessionEvents = latestSessionEvents()
  const files = sessionFiles()
  const sessionPath = files[0] ?? null
  const sessionUpdatedAt = sessionPath ? new Date(statSync(sessionPath).mtimeMs).toISOString() : null
  const activeSessionFiles = files.filter(path => Date.now() - statSync(path).mtimeMs < 5 * 60_000)
  const externallyActive = activeSessionFiles.length > 0
  const events = [...sessionEvents, ...runtimeEvents].sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime()).slice(-180).reverse()
  const currentTask = [...sessionEvents].reverse().find(event => event.kind === 'task')?.detail ?? null
  const latestStep = externallyActive ? [...sessionEvents].reverse()[0] ?? null : events[0] ?? null
  return { now: new Date().toISOString(), blocked: isBlocked(), agent: { running: Boolean(agentProcess) || externallyActive, managed: Boolean(agentProcess), source: agentProcess ? 'dashboard' : externallyActive ? 'external' : 'idle', activeAgents: activeSessionFiles.length, startedAt: processStartedAt, lastActivityAt: sessionUpdatedAt ?? latestStep?.ts, currentTask, latestStep }, plan: latestPlan(), env: envSummary(), settings: loadSettings(), browsers: await browsers(), workflows, stats: { operations24h: recent.length, successful24h: successful, successRate: recent.length ? Math.round(successful / recent.length * 100) : 0, totalOperations: ops.length, activeWorkflows: workflows.filter(w => w.status === 'running').length }, operations: ops.slice(-12).reverse(), events }
}
async function stopActiveWorkflows(): Promise<void> { for (const workflow of workflowSnapshot().filter(w => w.status === 'running')) await spawnCaptured(['bun', 'run', 'workflow', 'stop', '--id', workflow.id], 'control').exited }
async function handleAction(req: Request): Promise<Response> {
  const origin = req.headers.get('origin') || ''
  if (origin && origin !== `http://${HOST}:${PORT}` && origin !== `http://localhost:${PORT}`) return Response.json({ ok: false, error: 'Origin rejected' }, { status: 403 })
  let body: any = {}; try { body = await req.json() } catch { return Response.json({ ok: false, error: 'Invalid request' }, { status: 400 }) }
  const action = String(body.action || '')
  if (action === 'block') { setBlocked(true); stopAgent(); await stopActiveWorkflows(); await spawnCaptured(['agent-browser', 'close', '--all'], 'control').exited; addEvent('block', 'Emergency block enabled', 'New runs are disabled and browser automation was disconnected.'); return Response.json({ ok: true }) }
  if (action === 'unblock') { setBlocked(false); addEvent('control', 'Emergency block cleared'); return Response.json({ ok: true }) }
  if (action === 'save-settings') return Response.json({ ok: true, settings: saveSettings(body.settings) })
  if (action === 'reset-settings') return Response.json({ ok: true, settings: saveSettings(defaultSettings) })
  if (isBlocked()) return Response.json({ ok: false, error: 'Dashboard is blocked. Unblock before starting anything.' }, { status: 423 })
  if (action === 'start-agent') {
    if (agentProcess) return Response.json({ ok: false, error: 'An agent task is already running.' }, { status: 409 })
    const task = sanitize(body.task).slice(0, 4000); if (!task) return Response.json({ ok: false, error: 'Enter a task first.' }, { status: 400 })
    agentProcess = spawnCaptured(['bun', 'start', '-p', task, '--output-format', 'stream-json', '--verbose'], 'agent'); processStartedAt = new Date().toISOString(); addEvent('control', 'Agent task started', task)
    agentProcess.exited.then(code => { addEvent(code === 0 ? 'result' : 'error', `Agent process exited (${code})`); agentProcess = null; processStartedAt = null }); return Response.json({ ok: true })
  }
  if (action === 'stop-agent') return Response.json({ ok: stopAgent() })
  if (action === 'start-browser') { if (browserProcess) return Response.json({ ok: false, error: 'Browser setup is already running.' }, { status: 409 }); browserProcess = spawnCaptured(['bun', 'run', 'setup-chrome'], 'browser'); addEvent('control', 'Browser setup requested'); browserProcess.exited.then(code => { addEvent(code === 0 ? 'result' : 'error', `Browser setup exited (${code})`); browserProcess = null }); return Response.json({ ok: true }) }
  if (action === 'workflow') { const id = String(body.id || ''); const command = body.command === 'stop' ? 'stop' : 'start'; if (!workflowSnapshot().some(w => w.id === id)) return Response.json({ ok: false, error: 'Unknown workflow' }, { status: 404 }); await spawnCaptured(['bun', 'run', 'workflow', command, '--id', id], 'workflow').exited; return Response.json({ ok: true }) }
  return Response.json({ ok: false, error: 'Unknown action' }, { status: 400 })
}
const staticFiles: Record<string, [string, string]> = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/styles.css': ['styles.css', 'text/css; charset=utf-8'], '/monitor.css': ['monitor.css', 'text/css; charset=utf-8'], '/settings.css': ['settings.css', 'text/css; charset=utf-8'] }
const server = Bun.serve({ hostname: HOST, port: PORT, async fetch(req) { const url = new URL(req.url); if (req.method === 'GET' && url.pathname === '/api/snapshot') return Response.json(await snapshot(), { headers: { 'Cache-Control': 'no-store' } }); if (req.method === 'POST' && url.pathname === '/api/action') return handleAction(req); if (req.method === 'GET' && staticFiles[url.pathname]) { const [name, type] = staticFiles[url.pathname]!; return new Response(Bun.file(join(import.meta.dir, name)), { headers: { 'Content-Type': type, 'Cache-Control': 'no-store' } }) }; return new Response('Not found', { status: 404 }) } })
addEvent('control', 'Dashboard server started', `Local only · ${server.url}`)
console.log(`Social Control Room: http://${HOST}:${PORT}`)
process.on('SIGINT', () => { stopAgent(); server.stop(); process.exit(0) })
process.on('SIGTERM', () => { stopAgent(); server.stop(); process.exit(0) })
