#!/usr/bin/env bun
/**
 * Reply Bot dashboard — a small control room for the social reply agent (X + LinkedIn).
 *
 *   bun run dashboard            → http://127.0.0.1:4317
 *
 * Modes
 *   manual : runs scout posts and draft replies / compose original posts → you approve/edit/reject in the inbox
 *   auto   : reply sweeps run on a timer and original posts go out at scheduled slots, without review
 *
 * Every run spawns the LocoAgent CLI in --print mode with a generated prompt, one platform at a
 * time. The agent drives the platform's isolated Chrome (see config/browser-targets.json) and
 * writes its results to dashboard/runs/<id>.json, which this server reads back on exit.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')
// Bind to 127.0.0.1 by default. On a headless Mac mini set DASHBOARD_HOST=0.0.0.0 only behind a
// firewall / Tailscale — the dashboard has no auth. An SSH tunnel is the safer default (see docs/mac-mini-deploy.md).
const HOST = process.env.DASHBOARD_HOST || '127.0.0.1'
const PORT = Number(process.env.DASHBOARD_PORT || 4317)
const MEMORY_PATH = join(ROOT, 'persona', 'memory.md')
const CONTEXT_DIR = join(ROOT, 'persona', 'context')   // operator-uploaded background files (gitignored with persona/)
// The agent CLI writes a session transcript here; tailing it gives a live activity feed during --print runs.
const SESSION_DIR = join(homedir(), '.claude', 'projects', ROOT.replace(/[\/ ]/g, '-'))
const RUN_FILE_RETENTION_MS = 14 * 24 * 60 * 60_000
const STATE_PATH = join(import.meta.dir, 'state.json')
const RUNS_DIR = join(import.meta.dir, 'runs')
const RUN_TIMEOUT_MS = 25 * 60_000

// ── Platforms ────────────────────────────────────────────────────────────────
type Platform = 'x' | 'linkedin'
const PLATFORMS: Platform[] = ['x', 'linkedin']
const PLATFORM_META: Record<Platform, { label: string; replyNoun: string; maxChars: number; maxPostChars: number; homeLabel: string }> = {
  x: { label: 'X', replyNoun: 'reply', maxChars: 280, maxPostChars: 280, homeLabel: 'Home timeline' },
  linkedin: { label: 'LinkedIn', replyNoun: 'comment', maxChars: 1250, maxPostChars: 3000, homeLabel: 'Home feed' },
}

// ── State ────────────────────────────────────────────────────────────────────
type DraftStatus = 'pending' | 'posting' | 'posted' | 'rejected' | 'failed' | 'deleted'
// kind 'reply': a reply/comment to tweetUrl by author. kind 'post': an original post — tweetUrl/replyUrl become
// the published post's own URL, tweetText holds the idea/topic it was written from.
type DraftKind = 'reply' | 'post'
interface Draft { id: string; kind: DraftKind; platform: Platform; tweetUrl: string; author: string; tweetText: string; reply: string; originalReply?: string; idea?: string; status: DraftStatus; createdAt: string; postedAt?: string; error?: string; replyUrl?: string }
interface ReplyMetrics { likes: number; replies: number; reposts: number; views: number; updatedAt: string; hidden?: boolean }
interface Metrics { snapshots: { ts: string; platform: Platform; followers: number; following: number }[]; replies: Record<string, ReplyMetrics>; lastRunAt: string | null; intervalHours: number; model: string }
const STATS_DEFAULT_MODEL = 'claude-haiku-4-5'   // counting likes does not need a frontier model
interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }
type RunType = 'scout' | 'post' | 'metrics' | 'compose'   // scout = find+draft replies, compose = write original posts, post = publish one approved draft
interface Run { id: string; platform: Platform; type: RunType; mode: 'manual' | 'auto'; startedAt: string; endedAt?: string; status: 'running' | 'done' | 'failed' | 'stopped'; summary?: string; draftsFound?: number; log: string[]; steps?: number; lastActivityAt?: string; usage?: Usage; model?: string; costUsd?: number | null }
interface CostEntry { ts: string; runId: string; platform: Platform; type: Run['type']; model: string; usd: number | null; tokens: number }
// maxReplies = drafts per manual run, autoMaxReplies = replies actually posted per auto sweep
// posts: original-post settings — times are local "HH:MM" slots (auto mode publishes one post per slot),
// perRun = drafts per manual "Draft posts" run, ideas = operator one-liners consumed first.
interface PostConfig { enabled: boolean; prompt: string; topics: string; ideas: string[]; times: string[]; perRun: number }
interface PlatformConfig { enabled: boolean; maxReplies: number; autoMaxReplies: number; prompt: string; sources: { timeline: boolean; keywords: string[]; accounts: string[] }; posts: PostConfig }
interface State {
  mode: 'manual' | 'auto'
  intervalMinutes: number
  model: string            // '' = use the model from .env
  avoid: string            // operator "don'ts" — hard rules injected into every scout prompt
  platforms: Record<Platform, PlatformConfig>
  drafts: Draft[]
  runs: Run[]
  nextRunAt: string | null
  lastComposeAt: Record<Platform, string | null>   // last scheduled post slot that fired, per platform
  metrics: Metrics
  costs: CostEntry[]
}

const DEFAULT_PROMPTS: Record<Platform, string> = {
  x: `You are a witty, friendly person on X. Write replies that are genuinely funny or add a sharp observation — never generic, never sycophantic, never "great post!". One or two sentences, under 200 characters. No hashtags, no emojis. Match the language and tone of the tweet. If the tweet is about something sad or serious, be kind instead of funny.`,
  linkedin: `You are a sharp, likeable professional on LinkedIn. Write comments that add a genuine insight, a concrete example, or a light touch of humour that fits a professional feed — never "Great post!", never corporate fluff, never lecture. Two to four sentences, under 400 characters. No hashtags, no emojis. Match the language of the post.`,
}
const DEFAULT_POST_PROMPTS: Record<Platform, string> = {
  x: `Write like a sharp, curious builder talking to peers — one clear idea per post, a concrete detail or number, an opinion you would defend. Plain sentences, no hashtags, no emojis, no "thread 🧵", no engagement bait. Under 240 characters.`,
  linkedin: `Write like a founder sharing something they actually learned this week: a short hook line, two to five tight sentences with one concrete example, and a clear takeaway. No hashtags, no emojis, no "I'm humbled", no corporate fluff. Under 900 characters, line breaks between thoughts.`,
}
const defaultPosts = (p: Platform): PostConfig => ({ enabled: false, prompt: DEFAULT_POST_PROMPTS[p], topics: '', ideas: [], times: ['09:30'], perRun: 2 })
const defaultPlatform = (p: Platform): PlatformConfig => ({ enabled: p === 'x', maxReplies: 3, autoMaxReplies: 2, prompt: DEFAULT_PROMPTS[p], sources: { timeline: true, keywords: [], accounts: [] }, posts: defaultPosts(p) })
const defaults = (): State => ({ mode: 'manual', intervalMinutes: 60, model: '', avoid: '', platforms: { x: defaultPlatform('x'), linkedin: defaultPlatform('linkedin') }, drafts: [], runs: [], nextRunAt: null, lastComposeAt: { x: null, linkedin: null }, metrics: { snapshots: [], replies: {}, lastRunAt: null, intervalHours: 24, model: STATS_DEFAULT_MODEL }, costs: [] })

function loadState(): State {
  const s = defaults()
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, 'utf-8'))
    Object.assign(s, { mode: raw.mode ?? s.mode, intervalMinutes: raw.intervalMinutes ?? s.intervalMinutes, model: typeof raw.model === 'string' ? raw.model : '', avoid: typeof raw.avoid === 'string' ? raw.avoid : '', drafts: raw.drafts ?? [], runs: raw.runs ?? [], nextRunAt: raw.nextRunAt ?? null, metrics: { ...s.metrics, ...(raw.metrics ?? {}) }, costs: Array.isArray(raw.costs) ? raw.costs : [] })
    for (const p of PLATFORMS) if (raw.platforms?.[p]) {
      s.platforms[p] = { ...s.platforms[p], ...raw.platforms[p], sources: { ...s.platforms[p].sources, ...raw.platforms[p].sources }, posts: { ...defaultPosts(p), ...(raw.platforms[p].posts ?? {}) } }
      if (!Number.isFinite(raw.platforms[p].autoMaxReplies)) s.platforms[p].autoMaxReplies = s.platforms[p].maxReplies   // pre-autoMaxReplies state files
      if (raw.lastComposeAt?.[p]) s.lastComposeAt[p] = raw.lastComposeAt[p]
    }
    // migrate from the single-platform (X-only) layout
    if (!raw.platforms && raw.prompt) s.platforms.x = { ...s.platforms.x, prompt: raw.prompt, maxReplies: raw.maxReplies ?? 3, sources: { ...s.platforms.x.sources, ...raw.sources } }
    for (const d of s.drafts) { d.platform ||= 'x'; d.kind ||= 'reply'; if (d.status === 'posting') d.status = 'pending' }
    for (const r of s.runs) { r.platform ||= 'x'; if (r.status === 'running') { r.status = 'failed'; r.endedAt = r.endedAt ?? new Date().toISOString(); r.summary = 'interrupted — dashboard restarted while the agent was running' } }
  } catch {}
  return s
}
const state = loadState()
function save() { writeFileSync(STATE_PATH, JSON.stringify(state, null, 2)) }

// ── Helpers ──────────────────────────────────────────────────────────────────
const nowIso = () => new Date().toISOString()
const uid = () => crypto.randomUUID().slice(0, 8)
function readEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  try { for (const line of readFileSync(join(ROOT, '.env'), 'utf-8').split('\n')) { const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)$/); if (m) out[m[1]!] = m[2]!.trim() } } catch {}
  return out
}
function targets(): Record<string, { cdpPort: number; account?: string }> {
  try { return JSON.parse(readFileSync(join(ROOT, 'config/browser-targets.json'), 'utf-8')).targets ?? {} } catch { return {} }
}
const cdpPort = (p: Platform) => targets()[p]?.cdpPort ?? (p === 'x' ? 9222 : 9223)
const account = (p: Platform) => targets()[p]?.account ?? ''
const envFile = readEnv()
const envDefault = { provider: (envFile.LLM_PROVIDER || (envFile.ANTHROPIC_API_KEY ? 'anthropic' : envFile.OPENAI_BASE_URL ? 'custom' : '')).toLowerCase(), model: envFile.LLM_MODEL || envFile.ANTHROPIC_MODEL || envFile.OPENAI_MODEL || 'provider default', keyConfigured: Boolean(envFile.LLM_API_KEY || envFile.ANTHROPIC_API_KEY || envFile.OPENAI_API_KEY) }
async function cdpUp(port: number): Promise<boolean> {
  try { return (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(600) })).ok } catch { return false }
}

// ── Persistent memory ────────────────────────────────────────────────────────
// persona/memory.md is a plain markdown file: operator-written guidance at the top, then a dated
// "## Agent notes" log the agent appends to after every run. It survives restarts and is read
// into every scout prompt, so the bot carries what it learned from one run to the next.
const MEMORY_TEMPLATE = `# Reply Bot memory

Operator notes (edit freely — the agent reads this before every run):
- (add things like: accounts worth engaging, topics to avoid, tone reminders)

## Agent notes
`
function readMemory(): string {
  try { return readFileSync(MEMORY_PATH, 'utf-8') } catch { return MEMORY_TEMPLATE }
}
function writeMemory(text: string) { mkdirSync(join(ROOT, 'persona'), { recursive: true }); writeFileSync(MEMORY_PATH, text) }
function appendMemory(platform: Platform, notes: string[]) {
  const clean = notes.map(n => String(n).replace(/\s+/g, ' ').trim()).filter(n => n.length > 3 && n.length < 400).slice(0, 8)
  if (!clean.length) return
  let text = readMemory()
  if (!text.includes('## Agent notes')) text = text.trimEnd() + '\n\n## Agent notes\n'
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
  text = text.trimEnd() + '\n' + clean.map(n => `- [${stamp} ${PLATFORM_META[platform].label}] ${n}`).join('\n') + '\n'
  // keep the file bounded: operator section intact, agent notes trimmed to the newest ~150 lines
  const [head, tail = ''] = text.split('## Agent notes')
  const lines = tail.split('\n').filter(Boolean)
  writeMemory(head + '## Agent notes\n' + lines.slice(-150).join('\n') + '\n')
}
function memoryForPrompt(): string {
  const text = readMemory()
  const [head, tail = ''] = text.split('## Agent notes')
  const notes = tail.split('\n').filter(Boolean).slice(-60).join('\n')
  return `${head.trim()}\n\n## Agent notes (most recent last)\n${notes || '(none yet)'}`
}

// ── Context library ──────────────────────────────────────────────────────────
// Files the operator uploads (bio, product sheets, brand guide, photos…) live in persona/context/
// and persist across restarts. Small text files are inlined into every scout prompt; PDFs, images
// and long documents are listed by path for the agent to open with its Read tool.
const CONTEXT_MAX_BYTES = 25 * 1024 * 1024
const CONTEXT_TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.csv', '.json'])
const CONTEXT_EXT = new Set([...CONTEXT_TEXT_EXT, '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp'])
const CONTEXT_INLINE_CHARS = 6000, CONTEXT_INLINE_TOTAL = 24000
const safeName = (name: string) => name.split(/[\\/]/).pop()!.replace(/[^\w.\- ()]/g, '_').replace(/^\.+/, '').slice(0, 120)
interface ContextFile { name: string; size: number; kind: 'text' | 'pdf' | 'image'; addedAt: string }
const contextKind = (name: string): ContextFile['kind'] => { const e = extname(name).toLowerCase(); return CONTEXT_TEXT_EXT.has(e) ? 'text' : e === '.pdf' ? 'pdf' : 'image' }
function listContext(): ContextFile[] {
  try {
    return readdirSync(CONTEXT_DIR).filter(f => CONTEXT_EXT.has(extname(f).toLowerCase())).map(f => { const st = statSync(join(CONTEXT_DIR, f)); return { name: f, size: st.size, kind: contextKind(f), addedAt: st.mtime.toISOString() } }).sort((a, b) => a.name.localeCompare(b.name))
  } catch { return [] }
}
function contextForPrompt(): string {
  const files = listContext(); if (!files.length) return ''
  const out: string[] = []; let inlined = 0
  for (const f of files) {
    const path = join(CONTEXT_DIR, f.name)
    if (f.kind === 'text' && inlined < CONTEXT_INLINE_TOTAL) {
      let text = ''; try { text = readFileSync(path, 'utf-8').trim() } catch {}
      const cut = text.length > CONTEXT_INLINE_CHARS
      text = text.slice(0, CONTEXT_INLINE_CHARS); inlined += text.length
      out.push(`### ${f.name}\n${text}${cut ? `\n(truncated — the full file is at ${path}, open it with the Read tool if you need more)` : ''}`)
    } else out.push(`### ${f.name} (${f.kind}, ${Math.round(f.size / 1024)} KB) — open it with the Read tool: ${path}`)
  }
  return out.join('\n\n')
}
async function handleUpload(req: Request): Promise<Response> {
  if (!originOk(req)) return fail('Origin rejected', 403)
  let fd: FormData; try { fd = await req.formData() } catch { return fail('Invalid upload') }
  mkdirSync(CONTEXT_DIR, { recursive: true })
  const saved: string[] = [], skipped: string[] = []
  for (const v of fd.getAll('files')) {
    if (!(v instanceof File)) continue
    const name = safeName(v.name)
    if (!name || !CONTEXT_EXT.has(extname(name).toLowerCase())) { skipped.push(`${v.name}: unsupported type (use txt, md, csv, json, pdf or images)`); continue }
    if (v.size > CONTEXT_MAX_BYTES) { skipped.push(`${v.name}: over ${CONTEXT_MAX_BYTES / 1048576} MB`); continue }
    await Bun.write(join(CONTEXT_DIR, name), v)
    saved.push(name)
  }
  return json({ ok: true, saved, skipped })
}

// ── Operator review feedback ─────────────────────────────────────────────────
// What the operator did with earlier drafts in manual mode — rewrote, rejected, or approved as-is —
// is the most direct signal of the voice they want. It is fed into every scout prompt, so the
// judgement given during manual review carries over when the bot is switched to auto.
const FEEDBACK_EDITED = 5, FEEDBACK_REJECTED = 6, FEEDBACK_APPROVED = 3, RECENT_POSTED = 12
const clip = (v: unknown, n = 220) => { const t = String(v ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t }
const wasEdited = (d: Draft) => Boolean(d.originalReply && d.originalReply !== d.reply)
function reviewFeedback(p: Platform, kind: DraftKind = 'reply'): string {
  const noun = kind === 'post' ? 'post' : PLATFORM_META[p].replyNoun
  const mine = state.drafts.filter(d => d.platform === p && (d.kind ?? 'reply') === kind)   // newest first
  const to = (d: Draft) => kind === 'post' ? `(${clip(d.tweetText, 50) || 'no topic'})` : `${p === 'x' ? '@' : ''}${d.author}`
  const edited = mine.filter(d => d.status === 'posted' && wasEdited(d)).slice(0, FEEDBACK_EDITED)
  const rejected = mine.filter(d => d.status === 'rejected').slice(0, FEEDBACK_REJECTED)
  const approved = mine.filter(d => d.status === 'posted' && !wasEdited(d)).slice(0, FEEDBACK_APPROVED)
  const parts: string[] = []
  const Plural = noun === 'reply' ? 'Replies' : noun === 'comment' ? 'Comments' : 'Posts'
  const lead = (d: Draft) => kind === 'post' ? `- ${to(d)}` : `- to ${to(d)}`
  if (edited.length) parts.push(`${Plural} the operator rewrote before posting — the rewrite is the voice they want, learn from the difference:\n${edited.map(d => `${lead(d)}: you wrote "${clip(d.originalReply)}" → operator changed it to "${clip(d.reply)}"`).join('\n')}`)
  if (rejected.length) parts.push(`Drafts the operator rejected (${kind === 'post' ? 'wrong topic, tone or angle' : `the post was a poor target or the ${noun} missed the mark`} — do not produce more like these):\n${rejected.map(d => `${lead(d)}${kind === 'post' ? '' : ` on "${clip(d.tweetText, 90)}"`}: "${clip(d.reply)}"`).join('\n')}`)
  if (approved.length) parts.push(`${Plural} the operator approved unchanged:\n${approved.map(d => `${lead(d)}: "${clip(d.reply)}"`).join('\n')}`)
  return parts.join('\n\n')
}
// The agent starts every run blank, so without this it happily reuses the same joke ten times.
function recentPosted(p: Platform, kind: DraftKind = 'reply'): string {
  return state.drafts.filter(d => d.platform === p && (d.kind ?? 'reply') === kind && d.status === 'posted').slice(0, RECENT_POSTED).map(d => `- "${clip(d.reply, kind === 'post' ? 400 : 200)}"`).join('\n')
}

// ── Browser self-healing ─────────────────────────────────────────────────────
// On a headless box Chrome may not be up after a reboot; launch the platform's isolated profile
// via setup-chrome and wait for CDP before handing the run to the agent.
async function ensureBrowser(p: Platform, run: Run): Promise<boolean> {
  if (await cdpUp(cdpPort(p))) return true
  appendLog(run, `[dashboard] ${PLATFORM_META[p].label} browser is offline — launching Chrome (bun run setup-chrome --target ${p})`)
  try {
    const proc = Bun.spawn(['bun', 'run', 'setup-chrome', '--target', p], { cwd: ROOT, env: { ...process.env, PATH: `${join(homedir(), '.bun/bin')}:${process.env.PATH ?? ''}` }, stdout: 'ignore', stderr: 'pipe', stdin: 'ignore' })
    pipe(proc.stderr as ReadableStream<Uint8Array>, run).catch(() => {})
    await Promise.race([proc.exited, new Promise(r => setTimeout(r, 45_000))])
  } catch (e) { appendLog(run, `[dashboard] setup-chrome failed: ${(e as Error).message}`) }
  for (let i = 0; i < 10 && !(await cdpUp(cdpPort(p))); i++) await new Promise(r => setTimeout(r, 1000))
  const ok = await cdpUp(cdpPort(p))
  appendLog(run, ok ? `[dashboard] browser ready on ${cdpPort(p)}` : `[dashboard] browser still offline on ${cdpPort(p)} — the agent will report the failure`)
  return ok
}

// ── LLM cost accounting ──────────────────────────────────────────────────────
// USD per 1M tokens (Anthropic list prices, Jun 2026). Cache reads bill at 0.1× input, cache writes at 1.25×.
// Unknown models (OpenAI-compatible providers etc.) get tokens counted but no dollar figure.
const PRICES: [RegExp, { in: number; out: number }][] = [
  [/fable-5|mythos/, { in: 10, out: 50 }],
  [/opus-(5|4-8|4-7|4-6)/, { in: 5, out: 25 }],
  [/sonnet-5/, Date.now() < Date.parse('2026-09-01') ? { in: 2, out: 10 } : { in: 3, out: 15 }],
  [/sonnet-4/, { in: 3, out: 15 }],
  [/haiku-4-5/, { in: 1, out: 5 }],
]
function costOf(model: string, u: Usage): number | null {
  const p = PRICES.find(([re]) => re.test(model))?.[1]; if (!p) return null
  return (u.input * p.in + u.cacheRead * p.in * 0.1 + u.cacheWrite * p.in * 1.25 + u.output * p.out) / 1e6
}
function addUsage(run: Run, model: string | undefined, u: any) {
  if (!u) return
  const acc = run.usage ?? (run.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  acc.input += u.input_tokens || 0; acc.output += u.output_tokens || 0; acc.cacheRead += u.cache_read_input_tokens || 0; acc.cacheWrite += u.cache_creation_input_tokens || 0
  if (model) run.model = model
  run.costUsd = run.model ? costOf(run.model, acc) : null
}
function recordCost(run: Run) {
  if (!run.usage) return
  const u = run.usage
  state.costs.push({ ts: run.endedAt ?? nowIso(), runId: run.id, platform: run.platform, type: run.type, model: run.model ?? 'unknown', usd: run.costUsd ?? null, tokens: u.input + u.output + u.cacheRead + u.cacheWrite })
  state.costs.splice(0, Math.max(0, state.costs.length - 5000))
}

// ── Live activity feed (tails the agent's session transcript) ────────────────
let tailer: { file: string | null; offset: number; carry: string } = { file: null, offset: 0, carry: '' }
function describeTool(name: string, input: any): string {
  if (name === 'Bash' && typeof input?.command === 'string') {
    const cmd = input.command.replace(/\s+/g, ' ').trim()
    const ab = cmd.match(/agent-browser(?:\s+--cdp\s+\d+)?(?:\s+--session\s+\S+)?\s+(.*)$/)
    if (ab) return `🌐 ${ab[1]!.slice(0, 150)}`
    if (cmd.includes('log-operation.ts check')) return `🔎 dedup check ${(cmd.match(/--url\s+"?([^"\s]+)/)?.[1] ?? '').slice(0, 90)}`
    if (cmd.includes('log-operation.ts add')) return `📝 logged ${(cmd.match(/--action\s+(\S+)/)?.[1] ?? 'operation')}`
    if (/cat\s*>\s*"?\S*runs\//.test(cmd)) return '💾 writing results file'
    return `$ ${cmd.slice(0, 150)}`
  }
  return `⚙ ${name} ${JSON.stringify(input ?? {}).slice(0, 120)}`
}
function ingestTranscriptText(run: Run, chunk: string) {
  const text = tailer.carry + chunk
  const lines = text.split('\n'); tailer.carry = lines.pop() ?? ''
  for (const line of lines) {
    let o: any; try { o = JSON.parse(line) } catch { continue }
    const content = o?.message?.content
    if (o?.type !== 'assistant' || !Array.isArray(content)) continue
    addUsage(run, o.message?.model, o.message?.usage)
    for (const b of content) {
      if (b?.type === 'tool_use') { appendLog(run, describeTool(b.name, b.input)); run.steps = (run.steps ?? 0) + 1 }
      else if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) appendLog(run, `💬 ${b.text.replace(/\s+/g, ' ').trim().slice(0, 200)}`)
    }
    run.lastActivityAt = nowIso()
  }
}
// Final synchronous catch-up when a run ends, so the last usage/tool lines are not lost.
function drainTranscript(run: Run) {
  try { if (!tailer.file) return; const st = statSync(tailer.file); if (st.size > tailer.offset) { const fd = Bun.file(tailer.file); const buf = readFileSync(tailer.file); ingestTranscriptText(run, buf.subarray(tailer.offset, st.size).toString('utf-8')); tailer.offset = st.size; void fd } } catch {}
}
function pollTranscript() {
  if (!current || !current.proc) return
  const run = current.run
  try {
    if (!tailer.file) {
      const started = new Date(run.startedAt).getTime() - 5_000
      const cands = readdirSync(SESSION_DIR).filter(f => f.endsWith('.jsonl')).map(f => ({ f: join(SESSION_DIR, f), st: statSync(join(SESSION_DIR, f)) })).filter(x => x.st.birthtimeMs >= started).sort((a, b) => b.st.birthtimeMs - a.st.birthtimeMs)
      if (!cands.length) return
      tailer = { file: cands[0]!.f, offset: 0, carry: '' }
    }
    const st = statSync(tailer.file)
    if (st.size <= tailer.offset) return
    const fd = Bun.file(tailer.file).slice(tailer.offset, st.size)
    const from = tailer.offset; tailer.offset = st.size
    fd.text().then(chunk => ingestTranscriptText(run, chunk)).catch(() => { tailer.offset = from })
  } catch {}
}
setInterval(pollTranscript, 1500)

// Monitor for manual CLI runs and add them to the dashboard
let trackedSessions = new Map<string, { path: string; size: number; staleCount: number }>()
setInterval(() => {
  if (!existsSync(SESSION_DIR)) return
  try {
    const files = readdirSync(SESSION_DIR).filter(f => f.endsWith('.jsonl')).map(f => ({ f, mtime: statSync(join(SESSION_DIR, f)).mtimeMs })).sort((a, b) => b.mtime - a.mtime).map(x => x.f)
    const activeFiles = new Set(files.slice(0, 5))

    // Check for new/active sessions
    for (const f of files.slice(0, 5)) {
      const path = join(SESSION_DIR, f)
      const st = statSync(path)
      const isActive = Date.now() - st.mtimeMs < 60_000 // written to within last 60s
      if (!isActive) continue

      const sessionId = f.replace('.jsonl', '')
      const existing = state.runs.find(r => r.id === sessionId)
      if (!existing && !trackedSessions.has(f)) {
        trackedSessions.set(f, { path, size: st.size, staleCount: 0 })
        // Create a virtual run for this manual session
        const run: Run = { id: sessionId, platform: 'x', type: 'scout', mode: state.mode, startedAt: new Date(st.birthtimeMs).toISOString(), status: 'running', log: ['[dashboard] detected manual CLI run'] }
        state.runs.unshift(run)
        save()
        tailer = { file: path, offset: 0, carry: '' }
      } else if (trackedSessions.has(f)) {
        // Update tracked session size
        const tracked = trackedSessions.get(f)!
        tracked.size = st.size
        tracked.staleCount = 0
      }
    }

    // Mark stale sessions as finished
    for (const [f, tracked] of trackedSessions.entries()) {
      if (!activeFiles.has(f)) {
        tracked.staleCount++
        if (tracked.staleCount >= 3) {
          // Session hasn't been updated in 3 checks (6+ seconds) — mark as done
          const sessionId = f.replace('.jsonl', '')
          const run = state.runs.find(r => r.id === sessionId)
          if (run && run.status === 'running') {
            run.status = 'done'
            run.endedAt = nowIso()
            run.summary = 'manual CLI run completed'
          }
          trackedSessions.delete(f)
          save()
        }
      }
    }
  } catch {}
}, 2000)

function pruneRunFiles() {
  try { for (const f of readdirSync(RUNS_DIR)) { const fp = join(RUNS_DIR, f); if (Date.now() - statSync(fp).mtimeMs > RUN_FILE_RETENTION_MS) unlinkSync(fp) } } catch {}
}

// ── Prompt builders ──────────────────────────────────────────────────────────
// agent-browser's config pin points at X; every other platform must be addressed explicitly.
const abPrefix = (p: Platform) => p === 'x' ? 'agent-browser' : `agent-browser --cdp ${cdpPort(p)} --session ${p}`

function platformGuide(p: Platform): string {
  if (p === 'x') return `PLATFORM: X.com. Use the /x-com skill for every browser action (Chrome CDP on port ${cdpPort('x')}).
- Home timeline: /x-com 1.1. Keyword search on the Latest tab: /x-com 1.3. Profiles: /x-com 1.4 (skip the pinned post).
- Always capture the canonical tweet URL (https://x.com/<user>/status/<id>) — open the tweet to get it if needed.
- Replying: /x-com 3.3 (open the tweet page, fill the inline reply box, click the submit "Reply" button, verify the reply appears).
- Skip ads/promoted posts, polls, and posts with no real text.
- If X shows a login page, stop immediately and report it.`
  return `PLATFORM: LinkedIn. Drive it with agent-browser, ALWAYS prefixed exactly like this (separate Chrome on port ${cdpPort('linkedin')}):
    ${abPrefix('linkedin')} <command>
  e.g. \`${abPrefix('linkedin')} open "https://www.linkedin.com/feed/"\`, \`${abPrefix('linkedin')} snapshot -i -c\`, \`${abPrefix('linkedin')} fill <ref> "text"\`, \`${abPrefix('linkedin')} click <ref>\`, \`${abPrefix('linkedin')} wait --load networkidle\`.
- Home feed: https://www.linkedin.com/feed/ — scroll to load more posts.
- Keyword search (newest first): https://www.linkedin.com/search/results/content/?keywords=<urlencoded>&origin=SWITCH_SEARCH_VERTICAL&sortBy=%22date_posted%22
- A person's recent posts: https://www.linkedin.com/in/<handle>/recent-activity/all/
- Post URLs are NOT links in the DOM. To get a post's URL: click its button "Open control menu for post by <Name>", then click menuitem "Copy link to post", then run \`${abPrefix('linkedin')} clipboard read\`. Press Escape to close the menu if needed.
- Read a post's full text by opening its URL and taking a snapshot (click "…more" if the text is truncated).
- Commenting: open the post URL; the comment box is textbox "Text editor for creating comment" (always present on the post page). Use \`fill\` on it (contenteditable). Then click the submit button "Comment" that sits next to button "Show Emoji Picker" / "Share photo" — NOT the engagement-bar "Comment" button, which only expands the section. Verify your comment appears below.
- Skip promoted posts, job ads, polls, and reposts without commentary.
- If LinkedIn shows a login page, stop immediately and report it.`
}

function scoutPrompt(p: Platform, outFile: string, post: boolean): string {
  const cfg = state.platforms[p]; const meta = PLATFORM_META[p]
  const s = cfg.sources
  const sources: string[] = []
  if (s.timeline) sources.push(`- The ${meta.homeLabel.toLowerCase()}. Scroll a few times to load candidates.`)
  for (const k of s.keywords) sources.push(`- Keyword search for "${k}" (newest first).`)
  for (const a of s.accounts) sources.push(`- Recent posts by ${p === 'x' ? '@' : ''}${a}.`)
  const me = account(p)
  const noun = meta.replyNoun
  const limit = post ? cfg.autoMaxReplies : cfg.maxReplies
  const plural = noun === 'reply' ? 'replies' : 'comments'
  const feedback = reviewFeedback(p)
  const recent = recentPosted(p)
  const avoid = state.avoid.trim()
  const context = contextForPrompt()
  return `You are running an automated ${meta.label} ${noun} session. Work autonomously, do not ask questions, and finish.

${platformGuide(p)}

GOAL: find exactly ${limit} posts worth ${noun === 'reply' ? 'replying' : 'commenting'} on, draft a ${noun} for each${post ? `, then post the ${plural}. HARD CAP: post at most ${limit} ${plural} in this run — STOP IMMEDIATELY after you have posted exactly ${limit}` : ` (DO NOT post anything — draft only). Collect exactly ${limit} and stop.`}.

⚠️ The dashboard will also cap the output to ${limit}${post ? ` posted ${plural}` : ` ${plural}`}, but you should respect this limit yourself and stop searching once you reach it.

WHERE TO LOOK:
${sources.join('\n') || `- The ${meta.homeLabel.toLowerCase()}.`}

SELECTION RULES:
${me ? `- Skip posts by ${me} (that is this account).\n` : ''}- Skip any post you have already ${noun === 'reply' ? 'replied' : 'commented'} on. Before choosing a post run:
    bun run scripts/log-operation.ts check --platform ${p} --action ${noun} --url "<post url>"
  exit code 0 means already done → skip it. Exit 1 means it is new.
- Prefer recent posts with real engagement where a ${noun} would actually land.

${noun.toUpperCase()} STYLE (written by the operator — follow it closely):
"""
${cfg.prompt}
"""
Hard limits: plain text, under ${p === 'x' ? 240 : 600} characters, no links.
${avoid ? `
DON'TS — hard rules from the operator. These override the style prompt, the memory, and your own taste. Re-read them before every ${noun} you write:
"""
${avoid}
"""
` : ''}${recent ? `
YOUR RECENT ${plural.toUpperCase()} (already posted, newest first). Do NOT reuse a joke, metaphor, angle, opening or sentence structure from these — every new ${noun} must feel like a different thought:
${recent}
` : ''}${feedback ? `
OPERATOR REVIEW FEEDBACK (what the operator did with your earlier ${plural} — treat it as style guidance that outranks your own taste):
"""
${feedback}
"""
` : ''}
MEMORY (persistent across runs — use it, and add to it):
"""
${memoryForPrompt()}
"""
${context ? `
BACKGROUND CONTEXT uploaded by the operator (who you are posting as, products, brand, style references — draw on it whenever it makes a ${noun} more specific or credible; never paste it verbatim):
"""
${context}
"""
` : ''}${post ? `
POSTING: for each draft, open the post URL and publish the ${noun} as described above. After a successful post run:
    bun run scripts/log-operation.ts add --platform ${p} --action ${noun} --url "<post url>" --status success --note "<${noun} text>"
Then try to capture the permalink of YOUR OWN ${noun} (${replyUrlHint(p)}) and include it as "replyUrl" (null if you cannot get it in one attempt).
If posting fails for a post, record it with "posted": false and an "error" field and move on.
` : ''}
OUTPUT (required): when done, write a JSON file to ${outFile} using Bash, e.g.
    cat > "${outFile}" <<'EOF'
    {"drafts":[{"tweetUrl":"<post url>","author":"<author name or handle>","tweetText":"<post text, trimmed>","reply":"<your ${noun}>","posted":${post}${post ? ',"replyUrl":"<permalink of your own ' + noun + ' or null>"' : ''}}],
     "memory":["<0-3 short notes worth remembering for future runs: accounts that post good material, topics that were saturated, UI quirks you hit, anything the operator should know>"]}
    EOF
Write the file even if you found nothing ({"drafts":[],"memory":[]}). Then finish with a one-line summary of what you did.`
}

// How to publish an original post on each platform (replies are covered by platformGuide).
function composeGuide(p: Platform): string {
  if (p === 'x') return `PUBLISHING A POST ON X: follow /x-com 3.1 — open https://x.com/home, fill the inline compose textbox "Post text", click the enabled "Post" button, then confirm the post appears at the top of your profile (/x-com 1.4 — it is the first non-pinned post). Its permalink is the timestamp link on that post (https://x.com/<you>/status/<id>).`
  return `PUBLISHING A POST ON LINKEDIN: open https://www.linkedin.com/feed/, click the button "Start a post", fill the textbox "Text editor for creating content" (contenteditable — use \`${abPrefix('linkedin')} fill <ref> "text"\`; keep line breaks), then click the "Post" button in the dialog footer (NOT "Schedule"). Confirm the post appears at the top of https://www.linkedin.com/in/me/recent-activity/all/ and get its URL via its "…" control menu → "Copy link to post" → \`${abPrefix('linkedin')} clipboard read\`.`
}
function postUrlHint(p: Platform): string {
  return p === 'x' ? 'timestamp link on the post → https://x.com/<you>/status/<id>' : '"…" menu on the post → "Copy link to post" → `' + abPrefix('linkedin') + ' clipboard read`'
}
function composePrompt(p: Platform, outFile: string, publish: boolean, count: number): string {
  const cfg = state.platforms[p].posts; const meta = PLATFORM_META[p]
  const ideas = cfg.ideas.filter(Boolean)
  const avoid = state.avoid.trim(), feedback = reviewFeedback(p, 'post'), recent = recentPosted(p, 'post'), context = contextForPrompt()
  return `You are running an automated ${meta.label} posting session: write ${count} original post${count === 1 ? '' : 's'}${publish ? ' and publish them' : ' as DRAFTS (do not publish anything)'}. Work autonomously, do not ask questions, and finish.

${platformGuide(p)}

${composeGuide(p)}

GOAL: ${count} original post${count === 1 ? '' : 's'}, each a distinct idea. ${publish ? `HARD CAP: publish at most ${count} in this run.` : ''}

WHAT TO WRITE ABOUT (in this order of preference):
${ideas.length ? `1. The operator's IDEAS INBOX — take ideas from the top, one per post, and quote the exact line you used in "idea":
${ideas.map(i => `   - ${i}`).join('\n')}
2. ` : '1. '}Topics / content pillars: ${cfg.topics.trim() || '(none given — use the background context and recent news in the operator\'s field)'}
${ideas.length ? '3' : '2'}. The background context below (products, story, expertise). Never invent facts, numbers, customers or events that are not in the context or the idea.
You may open ${meta.label} or the web briefly for a concrete, current hook, but do not spend more than a few minutes researching.

VOICE (written by the operator — follow it closely):
"""
${cfg.prompt}
"""
Hard limits: plain text, under ${p === 'x' ? 270 : 1200} characters, no links unless the idea explicitly contains one, no hashtags.
${avoid ? `
DON'TS — hard rules from the operator. These override the voice prompt, the memory, and your own taste. Re-read them before every post you write:
"""
${avoid}
"""
` : ''}${recent ? `
YOUR RECENT POSTS (already published, newest first). Do NOT reuse an idea, hook, metaphor, structure or opening from these — every new post must be a different thought:
${recent}
` : ''}${feedback ? `
OPERATOR REVIEW FEEDBACK (what the operator did with your earlier posts — treat it as style guidance that outranks your own taste):
"""
${feedback}
"""
` : ''}
MEMORY (persistent across runs — use it, and add to it):
"""
${memoryForPrompt()}
"""
${context ? `
BACKGROUND CONTEXT uploaded by the operator (who you are posting as, products, brand, style references — this is your raw material; never paste it verbatim):
"""
${context}
"""
` : ''}${publish ? `
PUBLISHING: publish each post as described above. After each successful post run:
    bun run scripts/log-operation.ts add --platform ${p} --action post --url "<post url>" --status success --note "<first 60 chars of the post>"
and capture the post's own URL (${postUrlHint(p)}) as "postUrl" (null if you cannot get it in one attempt). If publishing fails, record "posted": false with an "error" and move on.
` : ''}
OUTPUT (required): when done, write a JSON file to ${outFile} using Bash, e.g.
    cat > "${outFile}" <<'EOF'
    {"posts":[{"text":"<the post, exactly as ${publish ? 'published' : 'drafted'}>","idea":"<the ideas-inbox line you used, verbatim, or null>","posted":${publish}${publish ? ',"postUrl":"<url or null>"' : ''}}],
     "memory":["<0-3 short notes worth remembering for future posting runs>"]}
    EOF
Write the file even if you produced nothing ({"posts":[],"memory":[]}). Then finish with a one-line summary of what you did.`
}

function postPrompt(d: Draft, outFile: string): string {
  if (d.kind === 'post') return `Work autonomously and do not ask questions.

${platformGuide(d.platform)}

${composeGuide(d.platform)}

TASK: publish a new post on ${PLATFORM_META[d.platform].label} with EXACTLY this text (do not change a single character; keep the line breaks):
"""
${d.reply}
"""
Verify the post appears on your profile. Then run:
    bun run scripts/log-operation.ts add --platform ${d.platform} --action post --url "<post url>" --status success --note "dashboard approved"
Capture the post's own URL (${postUrlHint(d.platform)}).
Finally write ${outFile} with Bash: {"posted":true,"postUrl":"<url or null>"} on success, or {"posted":false,"error":"<why>"} on failure. Finish with a one-line summary.`
  const noun = PLATFORM_META[d.platform].replyNoun
  return `Work autonomously and do not ask questions.

${platformGuide(d.platform)}

TASK: ${noun === 'reply' ? 'reply to' : 'comment on'} the post ${d.tweetUrl} with EXACTLY this text (do not change a single character):
"""
${d.reply}
"""
Verify the ${noun} appears under the post. Then run:
    bun run scripts/log-operation.ts add --platform ${d.platform} --action ${noun} --url "${d.tweetUrl}" --status success --note "dashboard approved"
Then try to capture the permalink of YOUR OWN ${noun} (${replyUrlHint(d.platform)}).
Finally write ${outFile} with Bash: {"posted":true,"replyUrl":"<permalink or null>"} on success, or {"posted":false,"error":"<why>"} on failure. Finish with a one-line summary.`
}

function replyUrlHint(p: Platform): string {
  return p === 'x'
    ? 'click the timestamp link on your reply; the URL becomes https://x.com/<you>/status/<id>'
    : 'open the "…" menu on your comment → "Copy link to comment" → `' + abPrefix('linkedin') + ' clipboard read`'
}

// ── Metrics collection prompt ────────────────────────────────────────────────
// Which posted replies to re-measure: everything from the last 14 days, plus the all-time top 10 by
// engagement among older ones (so winners keep being tracked without the run growing unbounded).
const METRICS_RECENT_DAYS = 14, METRICS_TOP_N = 10, METRICS_MAX = 40
const engagementOf = (id: string) => { const m = state.metrics.replies[id]; return m ? (m.likes || 0) + (m.replies || 0) + (m.reposts || 0) : 0 }
function metricsTargets(p: Platform): Draft[] {
  const cutoff = Date.now() - METRICS_RECENT_DAYS * 86_400_000
  const posted = state.drafts.filter(d => d.platform === p && d.status === 'posted')
  const recent = posted.filter(d => new Date(d.postedAt ?? d.createdAt).getTime() >= cutoff)
  const older = posted.filter(d => !recent.includes(d)).sort((a, b) => engagementOf(b.id) - engagementOf(a.id)).slice(0, METRICS_TOP_N)
  return [...recent, ...older].slice(0, METRICS_MAX)
}
// Always measure the account that is actually logged in, never a configured handle (which may be stale).
function profileUrl(p: Platform): string {
  if (p === 'x') return 'https://x.com/home and click the "Profile" link in the left navigation (the logged-in account)'
  return 'https://www.linkedin.com/in/me/ (redirects to the logged-in profile)'
}
function metricsPrompt(p: Platform, outFile: string): string {
  const meta = PLATFORM_META[p]; const noun = meta.replyNoun
  const posted = metricsTargets(p)
  const list = posted.map(d => d.kind === 'post' ? `- id=${d.id} · YOUR OWN POST: ${d.replyUrl || d.tweetUrl || '(url unknown — find it on your profile)'} · starts with: "${d.reply.slice(0, 70).replace(/"/g, "'")}" (read the counts on the post itself)` : `- id=${d.id} · ${d.replyUrl ? `OWN ${noun.toUpperCase()} URL: ${d.replyUrl}` : `parent post: ${d.tweetUrl}`} · your ${noun} starts with: "${d.reply.slice(0, 70).replace(/"/g, "'")}"`).join('\n')
  const fields = p === 'x' ? '"likes","replies","reposts","views"' : '"likes" (reactions),"replies" (comments)'
  return `You are collecting engagement statistics. READ ONLY — do not like, reply, follow, or post anything. Work autonomously and finish.

${platformGuide(p)}

STEP 1 — profile counts: open ${profileUrl(p)} and read the follower and following counts (${p === 'x' ? 'links like "1,234 Followers" / "56 Following"' : 'the "N followers" / "N connections" lines on the profile; use connections as "following" if following is not shown'}). Convert "1.2K" → 1200, "3.4M" → 3400000.

STEP 2 — per-${noun} engagement for these ${posted.length} ${noun}s you posted earlier (all from the last ${METRICS_RECENT_DAYS} days plus your all-time top ${METRICS_TOP_N}):
${list || '(none yet — skip this step)'}
For each: open the OWN ${noun.toUpperCase()} URL when given; otherwise open the parent post, scroll to find YOUR ${noun} (match the text start) and, if possible, capture its permalink (${replyUrlHint(p)}). Read the counts on YOUR ${noun} — ${p === 'x' ? 'the "N Likes", "N Reply", "N reposts" buttons and the "N Views" link' : 'the reaction count and the reply count shown on the comment'}. Use 0 when a count is not shown.

EFFORT LIMIT: spend at most ~2 minutes per ${noun}. Open the page, wait for it to load, scroll at most 3 times, and check the profile's ${p === 'x' ? '"Replies" tab' : 'recent activity → comments'} once. NEVER intercept network/API responses, read internal JSON, or run scroll experiments. If YOUR ${noun} is simply not visible after that (new accounts often have replies hidden by the platform's quality filter), report {"id":"<id>","status":"hidden"} and move on — that is a valid, expected result, not a failure.

DELETED DETECTION (be strict): report {"id":"<id>","status":"deleted"} ONLY when the page itself shows an explicit removal message — ${p === 'x' ? 'X: "Hmm...this page doesn\'t exist", "This post was deleted by the post author", "This post is unavailable", or an account-suspended/doesn\'t-exist notice' : 'LinkedIn: "This post is no longer available", "This content isn\'t available", "Page not found", or a removed-comment notice'} — and quote that message in a "note" field. If you merely cannot locate your ${noun} in a long thread, the page fails to load, you hit a login wall, or anything else is ambiguous, do NOT mark it deleted — just omit it.

OUTPUT (required): write a JSON file to ${outFile} using Bash:
    cat > "${outFile}" <<'EOF'
    {"followers":1234,"following":56,"replies":[{"id":"<id from the list>",${fields},"replyUrl":"<permalink or null>"},{"id":"<id>","status":"deleted","note":"<exact message seen>"},{"id":"<id>","status":"hidden"}]}
    EOF
Write the file even if something failed (use null for unknown numbers). Then finish with a one-line summary.`
}

// ── Agent process management ─────────────────────────────────────────────────
let current: { run: Run; proc: ReturnType<typeof Bun.spawn> | null; outFile: string; draftId?: string; timer: ReturnType<typeof setTimeout> } | null = null
// Runs are one platform at a time; a sweep queues one item per platform and finishRun starts the next.
type QueueItem = { type: 'scout' | 'metrics' | 'compose'; platform: Platform; publish?: boolean; count?: number }
let queue: QueueItem[] = []
// High-level operation queue: operations waiting to be started (when current finishes, we dequeue the next operation)
type Operation = { type: 'sweep'; platforms?: Platform[] } | { type: 'compose'; platforms: Platform[]; publish: boolean } | { type: 'metrics' }
let operationQueue: Operation[] = []
const METRICS_RETRY_MS = 60 * 60_000
let metricsRetryAt = 0            // a failed stats run backs off instead of retrying every minute

function appendLog(run: Run, chunk: string) {
  for (const line of chunk.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n')) { const t = line.trimEnd(); if (t) run.log.push(t) }
  if (run.log.length > 400) run.log.splice(0, run.log.length - 400)
}
async function pipe(stream: ReadableStream<Uint8Array> | null, run: Run) {
  if (!stream) return
  const dec = new TextDecoder(); for await (const c of stream) appendLog(run, dec.decode(c))
}

function startRun(platform: Platform, type: Run['type'], buildPrompt: (outFile: string) => string, draftId?: string): Run {
  if (current) throw new Error('A run is already in progress.')
  mkdirSync(RUNS_DIR, { recursive: true })
  const run: Run = { id: uid(), platform, type, mode: state.mode, startedAt: nowIso(), status: 'running', log: [] }
  const outFile = join(RUNS_DIR, `${run.id}.json`)
  const prompt = buildPrompt(outFile)
  const env: Record<string, string> = { ...process.env as Record<string, string>, SKIP_PERMISSIONS: '1', PATH: `${join(homedir(), '.bun/bin')}:${process.env.PATH ?? ''}` }
  // .env never overrides an existing variable (stubs/globals.ts), so an explicit LLM_MODEL here wins.
  const model = type === 'metrics' ? (state.metrics.model || state.model) : state.model
  if (model) { env.LLM_MODEL = model; delete env.ANTHROPIC_MODEL; delete env.OPENAI_MODEL }
  // Haiku requests are rejected by the API (400 "cache_control.scope: global is only valid when every
  // preceding block is also globally scoped") with the CLI's experimental cache betas on; the kill
  // switch keeps plain prompt caching and makes Haiku work again. Frontier models are unaffected.
  if (/haiku/i.test(model || envDefault.model)) env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1'
  appendLog(run, `[dashboard] ${type} run on ${platform} · model ${model || envDefault.model + ' (.env)'}`)
  const timer = setTimeout(() => { appendLog(run, `[dashboard] run exceeded ${RUN_TIMEOUT_MS / 60000} min — killing`); try { current?.proc?.kill() } catch {} }, RUN_TIMEOUT_MS)
  current = { run, proc: null, outFile, draftId, timer }
  tailer = { file: null, offset: 0, carry: '' }
  state.runs.unshift(run); state.runs.splice(40)
  save()
  pruneRunFiles()
  ;(async () => {
    await ensureBrowser(platform, run)
    if (current?.run !== run) return                     // stopped while Chrome was starting
    const proc = Bun.spawn(['bun', 'run', '--preload', './stubs/globals.ts', './src/entrypoints/cli.tsx', '--print', prompt], { cwd: ROOT, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    current.proc = proc
    pipe(proc.stdout as ReadableStream<Uint8Array>, run).catch(() => {})
    pipe(proc.stderr as ReadableStream<Uint8Array>, run).catch(() => {})
    proc.exited.then(code => finishRun(code)).catch(() => finishRun(1))
  })().catch(e => { appendLog(run, `[dashboard] launch failed: ${(e as Error).message}`); finishRun(1) })
  return run
}

function finishRun(code: number) {
  if (!current) return
  const { run, outFile, draftId, timer } = current
  clearTimeout(timer)
  drainTranscript(run)
  current = null
  run.endedAt = nowIso()
  recordCost(run)
  let result: any = null
  try { if (existsSync(outFile)) result = JSON.parse(readFileSync(outFile, 'utf-8')) } catch (e) { appendLog(run, `[dashboard] could not parse ${outFile}: ${(e as Error).message}`) }
  const lastWords = run.log.filter(l => !l.startsWith('[dashboard]')).slice(-1)[0]?.replace(/[*_`#]/g, '').slice(0, 200)

  if (run.type === 'scout') {
    const found = Array.isArray(result?.drafts) ? result.drafts : []
    const known = new Set(state.drafts.filter(d => d.kind !== 'post').map(d => d.tweetUrl))
    const cfg = state.platforms[run.platform]
    const limit = run.mode === 'auto' ? cfg.autoMaxReplies : cfg.maxReplies
    let added = 0
    for (const f of found) {
      if (added >= limit) break
      if (!f?.tweetUrl || !f?.reply || known.has(f.tweetUrl)) continue
      state.drafts.unshift({ id: uid(), kind: 'reply', platform: run.platform, tweetUrl: String(f.tweetUrl), author: String(f.author ?? '').replace(/^@/, ''), tweetText: String(f.tweetText ?? ''), reply: String(f.reply), status: f.posted ? 'posted' : f.error ? 'failed' : 'pending', createdAt: nowIso(), postedAt: f.posted ? nowIso() : undefined, error: f.error ? String(f.error) : undefined, replyUrl: typeof f.replyUrl === 'string' && /^https?:/.test(f.replyUrl) ? f.replyUrl : undefined })
      added++
    }
    run.draftsFound = added
    if (added < found.length) appendLog(run, `[dashboard] capped ${found.length} drafts to limit of ${limit}`)
    if (Array.isArray(result?.memory)) appendMemory(run.platform, result.memory)
    if (run.status === 'running') run.status = code === 0 || result ? 'done' : 'failed'
    const noun = PLATFORM_META[run.platform].replyNoun
    const plural = added === 1 ? noun : noun === 'reply' ? 'replies' : 'comments'
    const what = run.mode === 'auto' ? `${plural} posted` : `draft${added === 1 ? '' : 's'}`
    run.summary = !result ? `agent exited (${code}) without writing results${lastWords ? ' — ' + lastWords : ''}` : added ? `${added} new ${what}` : `nothing found${lastWords ? ' — ' + lastWords : ''}`
  } else if (run.type === 'compose') {
    const found = Array.isArray(result?.posts) ? result.posts : []
    let drafted = 0, published = 0
    for (const f of found) {
      if (!f?.text || typeof f.text !== 'string') continue
      const url = typeof f.postUrl === 'string' && /^https?:/.test(f.postUrl) ? f.postUrl : undefined
      const idea = typeof f.idea === 'string' && f.idea.trim() ? f.idea.trim() : undefined
      state.drafts.unshift({ id: uid(), kind: 'post', platform: run.platform, tweetUrl: url ?? '', author: '', tweetText: idea ?? '', reply: f.text.trim().slice(0, PLATFORM_META[run.platform].maxPostChars), idea, status: f.posted ? 'posted' : f.error ? 'failed' : 'pending', createdAt: nowIso(), postedAt: f.posted ? nowIso() : undefined, error: f.error ? String(f.error) : undefined, replyUrl: url })
      if (f.posted) { published++; if (idea) consumeIdea(run.platform, idea) } else drafted++
    }
    run.draftsFound = drafted + published
    if (Array.isArray(result?.memory)) appendMemory(run.platform, result.memory)
    if (run.status === 'running') run.status = code === 0 || result ? 'done' : 'failed'
    run.summary = !result ? `agent exited (${code}) without writing results${lastWords ? ' — ' + lastWords : ''}` : published || drafted ? [published && `${published} post${published === 1 ? '' : 's'} published`, drafted && `${drafted} post draft${drafted === 1 ? '' : 's'}`].filter(Boolean).join(', ') : `no post written${lastWords ? ' — ' + lastWords : ''}`
  } else if (run.type === 'metrics') {
    const num = (v: unknown) => { const n = typeof v === 'string' ? Number(v.replace(/[^0-9.]/g, '')) : Number(v); return Number.isFinite(n) ? Math.round(n) : null }
    const followers = num(result?.followers), following = num(result?.following)
    if (followers !== null) state.metrics.snapshots.push({ ts: nowIso(), platform: run.platform, followers, following: following ?? 0 })
    state.metrics.snapshots.splice(0, Math.max(0, state.metrics.snapshots.length - 2000))
    let updated = 0, removed = 0, hidden = 0
    for (const r of Array.isArray(result?.replies) ? result.replies : []) {
      const d = state.drafts.find(x => x.id === r?.id && x.platform === run.platform); if (!d) continue
      if (r.status === 'hidden') { state.metrics.replies[d.id] = { ...(state.metrics.replies[d.id] ?? { likes: 0, replies: 0, reposts: 0, views: 0 }), hidden: true, updatedAt: nowIso() }; hidden++; continue }
      if (r.status === 'deleted') {
        if (typeof r.note === 'string' && r.note.trim()) { d.status = 'deleted'; d.error = `removed — ${r.note.trim().slice(0, 160)}`; delete state.metrics.replies[d.id]; removed++; appendLog(run, `[dashboard] ${d.id} marked deleted: ${r.note.trim().slice(0, 120)}`) }
        else appendLog(run, `[dashboard] ${d.id} reported deleted without quoting a message — ignored`)
        continue
      }
      state.metrics.replies[d.id] = { likes: num(r.likes) ?? 0, replies: num(r.replies) ?? 0, reposts: num(r.reposts) ?? 0, views: num(r.views) ?? 0, updatedAt: nowIso(), hidden: false }
      if (typeof r.replyUrl === 'string' && /^https?:/.test(r.replyUrl)) d.replyUrl = r.replyUrl
      updated++
    }
    if (result) state.metrics.lastRunAt = nowIso()
    else { metricsRetryAt = Date.now() + METRICS_RETRY_MS; appendLog(run, `[dashboard] stats run produced no results — next automatic attempt in ${METRICS_RETRY_MS / 60000} min`) }
    if (run.status === 'running') run.status = result ? 'done' : 'failed'
    run.summary = !result ? `agent exited (${code}) without writing results${lastWords ? ' — ' + lastWords : ''}` : `${followers !== null ? followers.toLocaleString() + ' followers' : 'followers unknown'} · ${updated} ${PLATFORM_META[run.platform].replyNoun}${updated === 1 ? '' : PLATFORM_META[run.platform].replyNoun === 'reply' ? 'ies' : 's'} measured${removed ? ` · ${removed} removed (deleted on ${PLATFORM_META[run.platform].label})` : ''}${hidden ? ` · ${hidden} hidden by platform filter` : ''}`.replace('replyies', 'replies')
  } else {
    const d = state.drafts.find(x => x.id === draftId)
    if (d) {
      if (result?.posted) {
        d.status = 'posted'; d.postedAt = nowIso()
        const url = [result.postUrl, result.replyUrl].find(u => typeof u === 'string' && /^https?:/.test(u)) as string | undefined
        if (url) { d.replyUrl = url; if (d.kind === 'post') d.tweetUrl = url }
        if (d.kind === 'post' && d.idea) consumeIdea(d.platform, d.idea)
      }
      else if (d.status === 'posting') { d.status = 'failed'; d.error = result?.error ? String(result.error) : `agent exited (${code}) without confirming` }
      run.summary = d.status === 'posted' ? (d.kind === 'post' ? 'post published' : `posted to ${d.author}`) : `failed: ${d.error ?? 'stopped'}`
    }
    if (run.status === 'running') run.status = result?.posted ? 'done' : 'failed'
  }
  state.drafts.splice(300)
  save()
  // continue the sweep with the next queued platform, or schedule the next auto sweep
  if (run.status !== 'stopped' && queue.length) { startNext(); return }
  queue = []
  if (state.mode === 'auto' && run.type === 'scout') scheduleNext()
  // process the next queued operation (sweep, compose, or metrics)
  processNextOperation()
}

function processNextOperation() {
  if (current || !operationQueue.length) return
  const op = operationQueue.shift()
  if (!op) return
  try {
    if (op.type === 'sweep') startSweep(op.platforms)
    else if (op.type === 'compose') startCompose(op.platforms, op.publish)
    else if (op.type === 'metrics') startMetricsSweep()
  } catch (e) {
    appendLog({ id: 'queue', platform: 'x', type: 'scout', mode: state.mode, startedAt: nowIso(), status: 'failed', log: [(e as Error).message] } as Run, `[queue] failed to start queued operation: ${(e as Error).message}`)
  }
}
// An ideas-inbox line is used up once a post written from it is actually published.
function consumeIdea(p: Platform, idea: string) {
  const key = idea.trim().toLowerCase()
  const ideas = state.platforms[p].posts.ideas
  const i = ideas.findIndex(x => x.trim().toLowerCase() === key || x.toLowerCase().includes(key) || key.includes(x.trim().toLowerCase()))
  if (i >= 0) ideas.splice(i, 1)
}

function startNext(): Run | null {
  const q = queue.shift(); if (!q) return null
  try {
    if (q.type === 'scout') return startRun(q.platform, 'scout', out => scoutPrompt(q.platform, out, state.mode === 'auto'))
    if (q.type === 'metrics') return startRun(q.platform, 'metrics', out => metricsPrompt(q.platform, out))
    return startRun(q.platform, 'compose', out => composePrompt(q.platform, out, q.publish ?? false, q.count ?? 1))
  } catch { return null }
}
function startMetricsSweep(): Run {
  if (current) {
    operationQueue.push({ type: 'metrics' })
    throw new Error('Queued. Will run after current operation finishes.')
  }
  queue = PLATFORMS.filter(p => state.platforms[p].enabled && (account(p) || state.drafts.some(d => d.platform === p && d.status === 'posted'))).map(p => ({ type: 'metrics' as const, platform: p }))
  if (!queue.length) throw new Error('Nothing to measure yet — post a reply first (or set your account handle in config/browser-targets.json).')
  return startNext()!
}
function enabledPlatforms(): Platform[] { return PLATFORMS.filter(p => state.platforms[p].enabled) }
function startSweep(platforms = enabledPlatforms()): Run {
  if (current) {
    operationQueue.push({ type: 'sweep', platforms })
    throw new Error('Queued. Will run after current operation finishes.')
  }
  queue = platforms.filter(p => state.platforms[p].enabled).map(p => ({ type: 'scout' as const, platform: p }))
  if (!queue.length) throw new Error('No platform is enabled — tick one in the header.')
  return startNext()!
}
// Manual mode drafts posts.perRun posts per platform for the inbox; auto mode publishes one.
function startCompose(platforms: Platform[], publish: boolean): Run {
  if (current) {
    const ps = platforms.filter(p => state.platforms[p].enabled && state.platforms[p].posts.enabled)
    if (ps.length) operationQueue.push({ type: 'compose', platforms: ps, publish })
    throw new Error(ps.length ? 'Queued. Will run after current operation finishes.' : 'Original posts are off — enable them for a platform in Setup › Posts.')
  }
  const ps = platforms.filter(p => state.platforms[p].enabled && state.platforms[p].posts.enabled)
  if (!ps.length) throw new Error('Original posts are off — enable them for a platform in Setup › Posts.')
  queue = ps.map(p => ({ type: 'compose' as const, platform: p, publish, count: publish ? 1 : state.platforms[p].posts.perRun }))
  return startNext()!
}

function stopRun(): boolean {
  if (!current) return false
  queue = []
  current.run.status = 'stopped'; appendLog(current.run, '[dashboard] stopped by operator')
  if (current.draftId) { const d = state.drafts.find(x => x.id === current!.draftId); if (d && d.status === 'posting') d.status = 'pending' }
  const c = current
  try { c.proc?.kill() } catch {}
  if (!c.proc) finishRun(1)          // nothing spawned yet (still waiting on Chrome) → close out now
  return true
}

// ── Scheduler ────────────────────────────────────────────────────────────────
function scheduleNext(fromNow = state.intervalMinutes * 60_000) { state.nextRunAt = new Date(Date.now() + fromNow).toISOString(); save() }
setInterval(() => {
  if (state.mode !== 'auto' || current || !state.nextRunAt) return
  if (new Date(state.nextRunAt).getTime() > Date.now()) return
  try { startSweep() } catch { scheduleNext() }
}, 5_000)
setInterval(() => {
  const m = state.metrics
  if (current || !m.intervalHours || Date.now() < metricsRetryAt) return
  if (m.lastRunAt && Date.now() - new Date(m.lastRunAt).getTime() < m.intervalHours * 3_600_000) return
  if (!m.lastRunAt && !state.drafts.some(d => d.status === 'posted')) return   // nothing to measure yet
  try { startMetricsSweep() } catch { m.lastRunAt = nowIso(); save() }        // retry after the interval
}, 60_000)

// ── Post schedule ────────────────────────────────────────────────────────────
// Each platform's posts.times are local "HH:MM" slots. In auto mode a slot that has passed within
// the last 3 h (so a dashboard that was down overnight does not post at 4 am) and has not fired yet
// triggers one published post. The slot is stamped before the run starts, so a failed run waits for
// the next slot instead of retrying every tick. Switching to auto stamps "now" — only future slots fire.
const SLOT_GRACE_MS = 3 * 3_600_000
const slotTimes = (p: Platform, dayOffset: number, now: number): number[] => state.platforms[p].posts.times.map(t => { const m = t.match(/^(\d{1,2}):(\d{2})$/); if (!m) return NaN; const d = new Date(now); d.setDate(d.getDate() + dayOffset); d.setHours(+m[1]!, +m[2]!, 0, 0); return d.getTime() }).filter(Number.isFinite)
const postsOn = (p: Platform) => state.platforms[p].enabled && state.platforms[p].posts.enabled && state.platforms[p].posts.times.length > 0
function dueSlot(p: Platform, now = Date.now()): number | null {
  if (!postsOn(p)) return null
  const last = state.lastComposeAt[p] ? new Date(state.lastComposeAt[p]!).getTime() : 0
  const due = [...slotTimes(p, 0, now), ...slotTimes(p, -1, now)].filter(ts => ts <= now && ts > last && now - ts <= SLOT_GRACE_MS)
  return due.length ? Math.max(...due) : null
}
function nextSlot(p: Platform, now = Date.now()): string | null {
  if (!postsOn(p)) return null
  const next = [...slotTimes(p, 0, now), ...slotTimes(p, 1, now)].filter(ts => ts > now)
  return next.length ? new Date(Math.min(...next)).toISOString() : null
}
setInterval(() => {
  if (state.mode !== 'auto' || current) return
  for (const p of PLATFORMS) {
    if (dueSlot(p) === null) continue
    state.lastComposeAt[p] = nowIso(); save()
    try { startCompose([p], true) } catch {}
    return
  }
}, 20_000)

// ── HTTP ─────────────────────────────────────────────────────────────────────
async function snapshot() {
  const online = Object.fromEntries(await Promise.all(PLATFORMS.map(async p => [p, await cdpUp(cdpPort(p))])))
  return {
    now: nowIso(),
    mode: state.mode, intervalMinutes: state.intervalMinutes, model: state.model, avoid: state.avoid,
    platforms: Object.fromEntries(PLATFORMS.map(p => [p, { ...state.platforms[p], label: PLATFORM_META[p].label, maxChars: PLATFORM_META[p].maxChars, maxPostChars: PLATFORM_META[p].maxPostChars, replyNoun: PLATFORM_META[p].replyNoun, homeLabel: PLATFORM_META[p].homeLabel, account: account(p), cdpPort: cdpPort(p), online: online[p] }])),
    nextRunAt: state.nextRunAt,
    nextPostAt: Object.fromEntries(PLATFORMS.map(p => [p, nextSlot(p)])),
    running: current ? { id: current.run.id, platform: current.run.platform, type: current.run.type, startedAt: current.run.startedAt, log: current.run.log.slice(-80), queued: queue.map(q => ({ type: q.type, platform: q.platform })), steps: current.run.steps ?? 0, lastActivityAt: current.run.lastActivityAt ?? null, launching: !current.proc, costUsd: current.run.costUsd ?? null, tokens: current.run.usage ? current.run.usage.input + current.run.usage.output + current.run.usage.cacheRead + current.run.usage.cacheWrite : 0 } : null,
    drafts: state.drafts,
    runs: state.runs.slice(0, 20).map(r => ({ ...r, log: undefined })),
    memory: readMemory(),
    context: listContext(),
    metrics: { lastRunAt: state.metrics.lastRunAt, intervalHours: state.metrics.intervalHours, model: state.metrics.model },
    health: { ...envDefault, activeModel: state.model || envDefault.model },
  }
}

function json(data: unknown, status = 200) { return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } }) }
function fail(error: string, status = 400) { return json({ ok: false, error }, status) }
const isPlatform = (v: unknown): v is Platform => PLATFORMS.includes(v as Platform)
// Operator edits keep the agent's original wording so the diff can be fed back as style guidance.
function setReply(d: Draft, reply: unknown) {
  if (typeof reply !== 'string' || !reply.trim()) return
  const v = reply.trim().slice(0, PLATFORM_META[d.platform].maxChars)
  if (v === d.reply) return
  d.originalReply ??= d.reply
  d.reply = v
}

function originOk(req: Request): boolean {
  const origin = req.headers.get('origin'); if (!origin) return true
  try { const o = new URL(origin); return o.port === String(PORT) && (HOST !== '127.0.0.1' || ['127.0.0.1', 'localhost'].includes(o.hostname)) } catch { return false }
}
async function handleAction(req: Request): Promise<Response> {
  if (!originOk(req)) return fail('Origin rejected', 403)
  let body: any; try { body = await req.json() } catch { return fail('Invalid JSON') }
  const a = String(body.action || '')
  try {
    switch (a) {
      case 'set-mode': {
        const mode = body.mode === 'auto' ? 'auto' : 'manual'
        state.mode = mode
        if (mode === 'auto') { scheduleNext(current ? state.intervalMinutes * 60_000 : 0); for (const p of PLATFORMS) state.lastComposeAt[p] = nowIso() }
        else state.nextRunAt = null
        save(); return json({ ok: true })
      }
      case 'save-settings': {
        const prevInterval = state.intervalMinutes
        const n = Number(body.intervalMinutes); if (Number.isFinite(n) && n >= 5 && n <= 1440) state.intervalMinutes = Math.round(n)
        if (typeof body.model === 'string') state.model = body.model.trim().slice(0, 120)
        if (typeof body.avoid === 'string') state.avoid = body.avoid.slice(0, 4000)
        const mh = Number(body.metricsIntervalHours); if (Number.isFinite(mh) && mh >= 0 && mh <= 168) state.metrics.intervalHours = mh
        if (typeof body.metricsModel === 'string') state.metrics.model = body.metricsModel.trim().slice(0, 120)
        if (body.platforms && typeof body.platforms === 'object') {
          for (const p of PLATFORMS) {
            const inc = body.platforms[p]; if (!inc) continue
            const cfg = state.platforms[p]
            if (typeof inc.enabled === 'boolean') cfg.enabled = inc.enabled
            const m = Number(inc.maxReplies); if (Number.isFinite(m) && m >= 1 && m <= 20) cfg.maxReplies = Math.round(m)
            const am = Number(inc.autoMaxReplies); if (Number.isFinite(am) && am >= 1 && am <= 20) cfg.autoMaxReplies = Math.round(am)
            if (typeof inc.prompt === 'string' && inc.prompt.trim()) cfg.prompt = inc.prompt.trim().slice(0, 4000)
            if (inc.sources) {
              const list = (v: unknown) => Array.isArray(v) ? v.map(x => String(x).trim().replace(/^@/, '')).filter(Boolean).slice(0, 20) : []
              cfg.sources = { timeline: Boolean(inc.sources.timeline), keywords: list(inc.sources.keywords), accounts: list(inc.sources.accounts) }
            }
            const ip = inc.posts
            if (ip && typeof ip === 'object') {
              const ps = cfg.posts
              if (typeof ip.enabled === 'boolean') ps.enabled = ip.enabled
              if (typeof ip.prompt === 'string' && ip.prompt.trim()) ps.prompt = ip.prompt.trim().slice(0, 4000)
              if (typeof ip.topics === 'string') ps.topics = ip.topics.trim().slice(0, 4000)
              if (Array.isArray(ip.ideas)) ps.ideas = ip.ideas.map((x: unknown) => String(x).trim()).filter(Boolean).slice(0, 100)
              if (Array.isArray(ip.times)) ps.times = [...new Set(ip.times.map((x: unknown) => String(x).trim()).filter((x: string) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(x)).map((x: string) => x.padStart(5, '0')))].sort().slice(0, 12)
              const n = Number(ip.perRun); if (Number.isFinite(n) && n >= 1 && n <= 10) ps.perRun = Math.round(n)
            }
          }
        }
        // only an interval change moves the next sweep (autosave fires on every keystroke — it must not keep pushing it out)
        if (state.mode === 'auto' && state.nextRunAt && state.intervalMinutes !== prevInterval) { const last = state.runs.find(r => r.type === 'scout')?.startedAt; scheduleNext(Math.max(0, (last ? new Date(last).getTime() : Date.now()) + state.intervalMinutes * 60_000 - Date.now())) }
        save(); return json({ ok: true })
      }
      case 'run-now': {
        try {
          const run = startSweep(isPlatform(body.platform) ? [body.platform] : undefined)
          return json({ ok: true, runId: run.id })
        } catch (e) {
          if ((e as Error).message?.includes('Queued')) return json({ ok: true, queued: true, message: (e as Error).message })
          throw e
        }
      }
      case 'compose-now': {
        try {
          const run = startCompose(isPlatform(body.platform) ? [body.platform] : PLATFORMS, state.mode === 'auto')
          return json({ ok: true, runId: run.id })
        } catch (e) {
          if ((e as Error).message?.includes('Queued')) return json({ ok: true, queued: true, message: (e as Error).message })
          throw e
        }
      }
      case 'stop': return stopRun() ? json({ ok: true }) : fail('Nothing is running')
      case 'draft-update': {
        const d = state.drafts.find(x => x.id === body.id); if (!d) return fail('Unknown draft', 404)
        setReply(d, body.reply)
        save(); return json({ ok: true })
      }
      case 'draft-reject': { const d = state.drafts.find(x => x.id === body.id); if (!d) return fail('Unknown draft', 404); d.status = 'rejected'; save(); return json({ ok: true }) }
      case 'draft-approve': {
        const d = state.drafts.find(x => x.id === body.id); if (!d) return fail('Unknown draft', 404)
        if (d.status !== 'pending' && d.status !== 'failed') return fail('Draft is not pending')
        setReply(d, body.reply)
        if (current) return fail('Wait for the current run to finish', 409)
        d.status = 'posting'; d.error = undefined
        const run = startRun(d.platform, 'post', out => postPrompt(d, out), d.id); save()
        return json({ ok: true, runId: run.id })
      }
      case 'refresh-stats': { const run = startMetricsSweep(); return json({ ok: true, runId: run.id }) }
      case 'save-memory': { if (typeof body.text !== 'string') return fail('Missing text'); writeMemory(body.text.slice(0, 40000)); return json({ ok: true }) }
      case 'context-delete': { const name = safeName(String(body.name || '')); const fp = join(CONTEXT_DIR, name); if (!name || !existsSync(fp)) return fail('Unknown file', 404); unlinkSync(fp); return json({ ok: true }) }
      case 'run-log': { const r = state.runs.find(x => x.id === body.id); return r ? json({ ok: true, log: r.log }) : fail('Unknown run', 404) }
      default: return fail('Unknown action')
    }
  } catch (e) { return fail((e as Error).message, 409) }
}

function statsPayload() {
  const posted = state.drafts.filter(d => d.status === 'posted').map(d => ({ id: d.id, kind: d.kind ?? 'reply', platform: d.platform, author: d.author, reply: d.reply, tweetText: d.tweetText, tweetUrl: d.tweetUrl, replyUrl: d.replyUrl ?? null, postedAt: d.postedAt ?? d.createdAt, metrics: state.metrics.replies[d.id] ?? null }))
  return { now: nowIso(), platforms: Object.fromEntries(PLATFORMS.map(p => [p, { label: PLATFORM_META[p].label, replyNoun: PLATFORM_META[p].replyNoun, enabled: state.platforms[p].enabled, account: account(p) }])), snapshots: state.metrics.snapshots, posted, costs: state.costs, lastRunAt: state.metrics.lastRunAt, intervalHours: state.metrics.intervalHours, model: state.metrics.model || state.model || envDefault.model, running: current ? { type: current.run.type, platform: current.run.platform, startedAt: current.run.startedAt, queued: queue.filter(q => q.type === 'metrics').map(q => q.platform) } : null, counts: { drafted: state.drafts.length, rejected: state.drafts.filter(d => d.status === 'rejected').length, failed: state.drafts.filter(d => d.status === 'failed').length, deleted: state.drafts.filter(d => d.status === 'deleted').length } }
}
const INDEX = join(import.meta.dir, 'index.html')
Bun.serve({
  hostname: HOST, port: PORT,
  async fetch(req) {
    const url = new URL(req.url)
    if (req.method === 'GET' && url.pathname === '/api/snapshot') return json(await snapshot())
    if (req.method === 'POST' && url.pathname === '/api/action') return handleAction(req)
    if (req.method === 'POST' && url.pathname === '/api/upload') return handleUpload(req)
    if (req.method === 'GET' && url.pathname.startsWith('/api/context/')) {
      const name = safeName(decodeURIComponent(url.pathname.slice('/api/context/'.length))); const fp = join(CONTEXT_DIR, name)
      return name && existsSync(fp) ? new Response(Bun.file(fp), { headers: { 'Content-Disposition': `inline; filename="${name}"`, 'Cache-Control': 'no-store' } }) : new Response('Not found', { status: 404 })
    }
    if (req.method === 'GET' && url.pathname === '/api/stats') return json(statsPayload())
    if (req.method === 'GET' && url.pathname === '/') return new Response(Bun.file(INDEX), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } })
    if (req.method === 'GET' && url.pathname === '/stats') return Response.redirect('/#stats', 302)   // old bookmark → stats page of the app
    return new Response('Not found', { status: 404 })
  },
})
console.log(`Reply Bot dashboard: http://${HOST}:${PORT}  (mode: ${state.mode}, platforms: ${enabledPlatforms().join(', ') || 'none enabled'}, memory: ${MEMORY_PATH}, context files: ${listContext().length})`)
if (state.mode === 'auto' && state.nextRunAt && new Date(state.nextRunAt).getTime() < Date.now()) console.log('Auto mode: a sweep was due while the dashboard was down — starting it now.')
