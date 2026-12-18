// dsh-scalpel — host half.
// Two jobs live on the client side (compare, pick turns). This half only does
// the one thing a client plugin cannot: rewrite the messages that go to the
// model, per session, every turn. Nothing here touches the session file.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzeStructure, behaviorReport, instantiate, suggestDrops, tokenWeights } from './analysis.js'
import { decodeSessionFile, extractTurns, findSessions, resolveSession } from './session.js'

export const name = 'dsh-scalpel'

const HOME = os.homedir()
const RULES_PATH = path.join(HOME, '.dsh', 'scalpel-drop.json')
const PROBE_PATH = path.join(HOME, '.dsh', 'scalpel-probe.json')
const AUDIT_PATH = path.join(HOME, '.dsh', 'scalpel-audit.jsonl')
const COMPARE_LOG = path.join(HOME, '.dsh', 'scalpel-compare.jsonl')
const TEMPLATES_PATH = path.join(HOME, '.dsh', 'scalpel-templates.json')

let probeWritten = false

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}

function appendJsonl(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(value) + '\n', 'utf8')
  } catch {
    /* audit is best-effort */
  }
}

// --- rules -----------------------------------------------------------------

function readRules() {
  const raw = readJson(RULES_PATH, {})
  const sessions = raw?.sessions
  return sessions && typeof sessions === 'object' ? sessions : {}
}

function writeRules(sessions) {
  return writeJson(RULES_PATH, { version: 1, sessions })
}

// P3: templates are feature-based (tool-only / first-n / before-round) and
// stored separately from the concrete drop rules. Backward compatible: a
// missing/invalid file simply means "no templates yet".
function readTemplates() {
  const raw = readJson(TEMPLATES_PATH, {})
  return Array.isArray(raw?.templates) ? raw.templates : []
}

function writeTemplates(templates) {
  return writeJson(TEMPLATES_PATH, { version: 1, templates })
}

// Load the session log behind a session id for the on-demand analysis routes.
// Never called from the pre-step hot path — only from panel-initiated GETs.
function sessionStructure(key) {
  const bare = normalizeKey(key)
  const ref = findSessions(500).find((s) => s.id === bare) ?? resolveSession(bare)
  const rows = decodeSessionFile(ref.file)
  const turns = extractTurns(rows)
  const structure = analyzeStructure(rows, turns.length)
  // Attach real per-turn usage where the log has it, for token estimates.
  const usageByTurn = new Map()
  for (const r of rows) {
    if (r.type === 'assistant/message' && r.data?.turn != null && r.data?.usage?.totalTokens != null) {
      usageByTurn.set(r.data.turn, r.data.usage)
    }
  }
  for (const t of structure) t.usage = usageByTurn.get(t.index) ?? null
  return { structure, rows, turns }
}

// --- session identity ------------------------------------------------------
// The exact field is not documented; the probe records which candidate hit so
// we can pin it down on the first turn after install.

function sessionKeyOf(agent) {
  if (!agent || typeof agent !== 'object') return { key: undefined, via: 'no-agent' }
  const candidates = [
    ['agent.sessionId', agent.sessionId],
    ['agent.session.id', agent.session?.id],
    ['agent.id', agent.id],
    ['agent.session.sessionId', agent.session?.sessionId],
  ]
  for (const [via, value] of candidates) {
    if (typeof value === 'string' && value.length > 0) return { key: normalizeKey(value), via }
  }
  return { key: undefined, via: 'none' }
}

// Hosts hand us `session-<uuid>` while every CLI/user-facing id is the bare uuid.
// Accept either on both sides so a rule written by CLI always matches.
function normalizeKey(key) {
  return String(key ?? '').replace(/^session-/, '')
}

function lookupRule(rules, key) {
  if (!key) return undefined
  const bare = normalizeKey(key)
  if (rules[key]) return rules[key]
  if (rules[bare]) return rules[bare]
  for (const [stored, entry] of Object.entries(rules)) {
    if (normalizeKey(stored) === bare) return entry
  }
  return undefined
}

// --- turn segmentation -----------------------------------------------------
// A turn starts at each user message. Instructions and system blocks before the
// first user message belong to no turn and are never dropped.

const USER_ROLES = new Set(['user'])

// Tool results also arrive with role "user"; they must stay glued to their turn,
// otherwise turn numbers drift from what the CLI and the panel show.
function isToolReply(message) {
  const content = message?.content
  return Array.isArray(content) && content.length > 0 && content.every((block) => block?.type === 'tool_result')
}

function isUser(message) {
  return Boolean(message) && typeof message === 'object' && USER_ROLES.has(message.role) && !isToolReply(message)
}

function turnOf(message, turn) {
  return isUser(message) ? turn + 1 : turn
}

function planDrop(messages, ranges) {
  if (!Array.isArray(messages) || messages.length === 0) return null
  if (!Array.isArray(ranges) || ranges.length === 0) return null

  const perMessage = []
  let turn = 0
  for (const message of messages) {
    turn = turnOf(message, turn)
    perMessage.push(turn)
  }
  const totalTurns = turn
  if (totalTurns === 0) return null

  // Never drop the turn being answered right now.
  const liveTurn = totalTurns
  const drop = new Set()
  for (const range of ranges) {
    const [from, to] = Array.isArray(range) ? range : [range, range]
    const lo = Number(from)
    const hi = Number(to ?? from)
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue
    const start = Math.max(1, Math.min(lo, hi))
    const end = Math.min(Math.max(lo, hi), liveTurn - 1)
    // a range that starts at the live turn is a no-op, not "drop the turn before it"
    if (start > end) continue
    for (let t = start; t <= end; t += 1) drop.add(t)
  }
  if (drop.size === 0) return null

  const kept = []
  const removed = []
  for (let i = 0; i < messages.length; i += 1) {
    if (drop.has(perMessage[i])) removed.push(i)
    else kept.push(messages[i])
  }
  if (removed.length === 0) return null
  return { messages: kept, removed, drop: [...drop].sort((a, b) => a - b), totalTurns }
}

// Remove one turn slice from a rule list, splitting a wider range when the
// slice sits inside it. Lets a per-turn "restore" work even under [1,5].
function subtractRange(ranges, from, to) {
  const out = []
  for (const range of Array.isArray(ranges) ? ranges : []) {
    if (!Array.isArray(range) || range.length < 2) continue
    const lo = Number(range[0])
    const hi = Number(range[1])
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue
    const start = Math.min(lo, hi)
    const end = Math.max(lo, hi)
    if (to < start || from > end) {
      out.push([start, end])
      continue
    }
    if (start < from) out.push([start, Math.min(end, from - 1)])
    if (end > to) out.push([Math.max(start, to + 1), end])
  }
  return out.sort((a, b) => a[0] - b[0])
}

function charCount(messages) {
  let n = 0
  for (const message of messages) {
    const content = message?.content
    if (typeof content === 'string') n += content.length
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block?.text === 'string') n += block.text.length
        else if (typeof block?.content === 'string') n += block.content.length
      }
    }
  }
  return n
}

// --- probe -----------------------------------------------------------------

function writeProbe(payload, decision, sessionInfo) {
  if (probeWritten) return
  probeWritten = true
  const messages = Array.isArray(decision?.messages) ? decision.messages : []
  const roles = {}
  for (const message of messages) {
    const role = String(message?.role ?? '??')
    roles[role] = (roles[role] ?? 0) + 1
  }
  const firstUser = messages.find(isUser)
  writeJson(PROBE_PATH, {
    time: new Date().toISOString(),
    payloadKeys: Object.keys(payload ?? {}),
    agentKeys: payload?.agent && typeof payload.agent === 'object' ? Object.keys(payload.agent) : null,
    agentSessionKeys: payload?.agent?.session && typeof payload.agent.session === 'object' ? Object.keys(payload.agent.session) : null,
    decisionKeys: Object.keys(decision ?? {}),
    decisionKind: decision?.kind ?? null,
    session: sessionInfo,
    messageCount: messages.length,
    roles,
    firstUserShape: firstUser
      ? {
          keys: Object.keys(firstUser),
          contentType: typeof firstUser.content === 'string' ? 'string' : Array.isArray(firstUser.content) ? 'array' : typeof firstUser.content,
          blockTypes: Array.isArray(firstUser.content)
            ? [...new Set(firstUser.content.map((b) => String(b?.type ?? '??')))]
            : null,
        }
      : null,
    sampleBlockTypes: Array.isArray(messages.at(-1)?.content)
      ? [...new Set(messages.at(-1).content.map((b) => String(b?.type ?? '??')))]
      : null,
  })
}

// --- client <-> host bridge -------------------------------------------------
// The browser half cannot touch the filesystem; these three exact routes are
// what the compare panel calls to read, apply and undo drop rules.

const BRIDGE = '/dsh-scalpel/api'

function sendJson(res, status, value) {
  const body = JSON.stringify(value ?? null)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        resolve(null)
        try {
          req.destroy()
        } catch {
          /* ignore */
        }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

function originAllowed(req) {
  const origin = req.headers?.origin
  if (!origin || origin === 'null') return true
  if (origin.startsWith('dsh-app://')) return true
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

function storedKeyOf(sessions, key) {
  for (const stored of Object.keys(sessions)) {
    if (normalizeKey(stored) === key) return stored
  }
  return undefined
}

async function handleGetRules(req, res) {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET only' })
  const url = new URL(req.url ?? '/', 'http://scalpel.local')
  const key = normalizeKey(String(url.searchParams.get('session') ?? '').trim())
  if (!key) return sendJson(res, 400, { error: 'session required' })
  const entry = lookupRule(readRules(), key)
  sendJson(res, 200, { session: key, dropTurns: entry?.dropTurns ?? [], dryRun: entry?.dryRun === true })
}

async function handleDrop(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
  const body = await readJsonBody(req)
  const key = normalizeKey(String(body?.session ?? '').trim())
  const from = Number(body?.from)
  const to = Number(body?.to ?? body?.from)
  if (!key) return sendJson(res, 400, { error: 'session required' })
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to > 100000) {
    return sendJson(res, 400, { error: 'bad range' })
  }
  const sessions = readRules()
  const entry = lookupRule(sessions, key) ?? { dropTurns: [], dryRun: false }
  if (!Array.isArray(entry.dropTurns)) entry.dropTurns = []
  if (!entry.dropTurns.some((r) => Array.isArray(r) && r[0] === from && r[1] === to)) {
    entry.dropTurns.push([from, to])
    // P2-2: remember when this rule was applied so the panel can show the
    // before/after behaviour window. New fields are ignored by older readers.
    entry.appliedAt = new Date().toISOString()
    if (!Array.isArray(entry.appliedHistory)) entry.appliedHistory = []
    entry.appliedHistory.push({ time: entry.appliedAt, range: [from, to] })
  }
  entry.dropTurns = entry.dropTurns.filter((r) => Array.isArray(r) && r.length >= 2).sort((a, b) => a[0] - b[0])
  sessions[storedKeyOf(sessions, key) ?? key] = entry
  if (!writeRules(sessions)) return sendJson(res, 500, { error: 'cannot write rules' })
  appendJsonl(AUDIT_PATH, { time: new Date().toISOString(), event: 'drop.add', via: 'ui', session: key, range: [from, to] })
  sendJson(res, 200, { session: key, dropTurns: entry.dropTurns, dryRun: entry.dryRun === true })
}

async function handleUndrop(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
  const body = await readJsonBody(req)
  const key = normalizeKey(String(body?.session ?? '').trim())
  if (!key) return sendJson(res, 400, { error: 'session required' })
  const sessions = readRules()
  const stored = storedKeyOf(sessions, key)
  if (stored === undefined) return sendJson(res, 200, { session: key, dropTurns: [] })
  let range = null
  if (body?.all === true) {
    delete sessions[stored]
  } else {
    const from = Number(body?.from)
    const to = Number(body?.to ?? body?.from)
    if (!Number.isInteger(from) || !Number.isInteger(to)) return sendJson(res, 400, { error: 'bad range' })
    range = from <= to ? [from, to] : [to, from]
    const entry = sessions[stored]
    entry.dropTurns = subtractRange(entry?.dropTurns ?? [], Math.min(from, to), Math.max(from, to))
    if (!entry.dropTurns.length) delete sessions[stored]
    else sessions[stored] = entry
  }
  if (!writeRules(sessions)) return sendJson(res, 500, { error: 'cannot write rules' })
  appendJsonl(AUDIT_PATH, {
    time: new Date().toISOString(),
    event: 'drop.clear',
    via: 'ui',
    session: key,
    all: body?.all === true,
    ...(range ? { range } : {}),
  })
  const after = lookupRule(readRules(), key)
  sendJson(res, 200, { session: key, dropTurns: after?.dropTurns ?? [], dryRun: after?.dryRun === true })
}

// P2-1: cache cold-start estimate. The prefix before the earliest newly
// dropped turn is what has to be re-sent uncached on the next request. Labeled
// "估算" in the panel — it is a rough token count, never a price promise.
function cacheCostOf(sessionKey, from) {
  try {
    const { structure } = sessionStructure(sessionKey)
    const { weights } = tokenWeights(structure)
    const before = Math.max(0, Math.min(Number(from) - 1, weights.length))
    const prefixTokens = weights.slice(0, before).reduce((a, b) => a + b, 0)
    return { prefixTokens, note: '估算：下次请求将重建缓存前缀' }
  } catch {
    return { prefixTokens: null, note: '估算：会话不可读，无法估算' }
  }
}

function sessionOfReq(req) {
  try {
    return normalizeKey(new URL(req.url, 'http://localhost').searchParams.get('session') ?? '')
  } catch {
    return ''
  }
}

async function handleCacheCost(req, res) {
  const key = sessionOfReq(req)
  let from = 0
  try {
    from = Number(new URL(req.url, 'http://localhost').searchParams.get('from'))
  } catch {
    /* ignore */
  }
  if (!key || !from) return sendJson(res, 400, { error: 'session and from required' })
  sendJson(res, 200, { session: key, from, ...cacheCostOf(key, from) })
}

// P0-2 compare history: the panel reads the same jsonl the CLI writes.
function handleHistory(req, res) {
  let rows = []
  try {
    if (fs.existsSync(COMPARE_LOG)) {
      const sid = sessionOfReq(req)
      rows = fs.readFileSync(COMPARE_LOG, 'utf8').split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l) } catch { return null }
      }).filter(Boolean)
      if (sid) rows = rows.filter((e) => normalizeKey(e.session) === sid)
      rows = rows.slice(-100).reverse()
    }
  } catch {
    rows = []
  }
  sendJson(res, 200, { entries: rows })
}

// P1/P2/P4: all analyses in one on-demand payload. Never runs on pre-step.
function handleAnalyze(req, res) {
  const key = sessionOfReq(req)
  if (!key) return sendJson(res, 400, { error: 'session required' })
  let structure = []
  let suggestions = []
  let behavior = []
  let error = null
  try {
    const loaded = sessionStructure(key)
    structure = loaded.structure.map(({ assistantText, ...t }) => t) // keep payload small
    suggestions = suggestDrops(loaded.rows, loaded.structure)
    const dropTimes = (readRules()[key]?.appliedAt ? [readRules()[key].appliedAt] : [])
      .concat((readRules()[key]?.appliedHistory ?? []).map((a) => a.time))
    behavior = behaviorReport(loaded.rows, loaded.structure, dropTimes)
  } catch (err) {
    error = String(err?.message ?? err)
  }
  sendJson(res, 200, { session: key, structure, suggestions, behavior, error })
}

// P3: template CRUD + instantiation preview, both feature-based.
function handleTemplatesGet(req, res) {
  sendJson(res, 200, { templates: readTemplates() })
}

async function handleTemplatesWrite(req, res) {
  const body = await readJsonBody(req)
  if (!body) return sendJson(res, 400, { error: 'bad body' })
  const op = String(body?.op ?? '')
  if (op === 'replace') {
    if (!Array.isArray(body.templates)) return sendJson(res, 400, { error: 'templates must be an array' })
    if (!writeTemplates(body.templates)) return sendJson(res, 500, { error: 'cannot write templates' })
    return sendJson(res, 200, { templates: readTemplates() })
  }
  if (op === 'add') {
    const t = body.template
    if (!t || typeof t !== 'object' || !t.id || !t.type) return sendJson(res, 400, { error: 'template needs id and type' })
    const all = readTemplates().filter((x) => x.id !== t.id)
    all.push(t)
    if (!writeTemplates(all)) return sendJson(res, 500, { error: 'cannot write templates' })
    return sendJson(res, 200, { templates: all })
  }
  if (op === 'remove') {
    const all = readTemplates().filter((x) => x.id !== body.id)
    if (!writeTemplates(all)) return sendJson(res, 500, { error: 'cannot write templates' })
    return sendJson(res, 200, { templates: all })
  }
  return sendJson(res, 400, { error: 'unknown op' })
}

async function handleInstantiate(req, res) {
  const body = await readJsonBody(req)
  const key = normalizeKey(String(body?.session ?? '').trim())
  if (!key || !body?.template) return sendJson(res, 400, { error: 'session and template required' })
  try {
    const { structure } = sessionStructure(key)
    const ranges = instantiate(body.template, structure)
    const { weights } = tokenWeights(structure)
    const estTokens = ranges.reduce((n, [from, to]) => n + weights.slice(Math.max(0, from - 1), to).reduce((a, b) => a + b, 0), 0)
    sendJson(res, 200, { session: key, ranges, estTokens, note: '估算' })
  } catch (err) {
    sendJson(res, 200, { session: key, ranges: [], estTokens: null, note: '估算', error: String(err?.message ?? err) })
  }
}

function mountUiBridge(ctx) {
  if (typeof ctx.inject !== 'function') return
  try {
    ctx.inject(['webServer'], (webCtx) => {
      try {
        webCtx.effect(() => {
          const wrap = (fn) => async (req, res) => {
            if (!originAllowed(req)) return sendJson(res, 403, { error: 'origin not allowed' })
            try {
              await fn(req, res)
            } catch (err) {
              sendJson(res, 500, { error: String(err?.message ?? err) })
            }
          }
          const routes = [
            { kind: 'exact', path: `${BRIDGE}/rules`, handler: wrap(handleGetRules) },
            { kind: 'exact', path: `${BRIDGE}/drop`, handler: wrap(handleDrop) },
            { kind: 'exact', path: `${BRIDGE}/undrop`, handler: wrap(handleUndrop) },
            { kind: 'exact', path: `${BRIDGE}/history`, handler: wrap(handleHistory) },
            { kind: 'exact', path: `${BRIDGE}/analyze`, handler: wrap(handleAnalyze) },
            { kind: 'exact', path: `${BRIDGE}/cache-cost`, handler: wrap(handleCacheCost) },
            { kind: 'exact', path: `${BRIDGE}/templates`, handler: wrap(handleTemplatesGet) },
            { kind: 'exact', path: `${BRIDGE}/templates/write`, handler: wrap(handleTemplatesWrite) },
            { kind: 'exact', path: `${BRIDGE}/instantiate`, handler: wrap(handleInstantiate) },
          ]
          const disposers = routes.map((route) => webCtx.webServer.register(route))
          return () => {
            for (const dispose of disposers) {
              try {
                dispose?.()
              } catch {
                /* ignore */
              }
            }
          }
        }, 'scalpel: client bridge')
      } catch (err) {
        try {
          ctx.logger?.warn?.(`[scalpel] bridge routes not mounted: ${err?.message ?? err}`)
        } catch {
          /* ignore */
        }
      }
    })
  } catch {
    /* host without a webServer service */
  }
}

// --- plugin ----------------------------------------------------------------

export function apply(ctx) {
  const log = (message) => {
    try {
      ctx.logger?.info?.(`[scalpel] ${message}`)
    } catch {
      /* ignore */
    }
  }

  ctx.effect(() => {
    try {
      writeRules(readRules())
      log(`rules at ${RULES_PATH}`)
    } catch {
      /* never let setup take the host down */
    }
  }, 'scalpel:init')

  // Tool so the model (or the user, via /scalpel drop) can manage rules without
  // the client UI. Registered lazily below when the host exposes a tool seam.
  const registerTool = () => {
    try {
      const tools = ctx.get?.('tools')
      if (!tools?.register) return
    } catch {
      /* no seam on this build */
    }
  }
  registerTool()
  mountUiBridge(ctx)

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    const messages = Array.isArray(decision.messages) ? decision.messages : null

    const sessionInfo = sessionKeyOf(payload?.agent)
    writeProbe(payload, decision, sessionInfo)

    if (!messages || messages.length === 0) return decision
    const rules = readRules()
    const entry = lookupRule(rules, sessionInfo.key)
    const plan = planDrop(messages, entry?.dropTurns)
    if (!plan) return decision

    const before = charCount(messages)
    const after = charCount(plan.messages)
    appendJsonl(AUDIT_PATH, {
      time: new Date().toISOString(),
      session: sessionInfo.key,
      via: sessionInfo.via,
      turns: plan.drop,
      totalTurns: plan.totalTurns,
      removedMessages: plan.removed.length,
      keptMessages: plan.messages.length,
      charsBefore: before,
      charsAfter: after,
      dryRun: entry?.dryRun === true,
    })
    log(`dropped turns ${plan.drop.join(',')} of ${plan.totalTurns} (${plan.removed.length} msgs, ${before} → ${after} chars)${entry?.dryRun === true ? ' [dry-run]' : ''}`)

    if (entry?.dryRun === true) return decision
    return { ...decision, messages: plan.messages }
  })

  ctx.on('llm/stream', (options, next) => {
    // sessionId is documented here by the honey-guard probe; keep it for audit
    // correlation when pre-step's agent does not expose one.
    if (options?.sessionId !== undefined) {
      try {
        const rules = readRules()
        const entry = lookupRule(rules, options.sessionId)
        if (entry && Array.isArray(entry.dropTurns) && entry.dropTurns.length > 0) {
          appendJsonl(AUDIT_PATH, {
            time: new Date().toISOString(),
            event: 'dispatch',
            session: String(options.sessionId),
            purpose: options?.purpose ?? 'chat',
            messages: Array.isArray(options?.messages) ? options.messages.length : null,
          })
        }
      } catch {
        /* ignore */
      }
    }
    return next()
  })
}
