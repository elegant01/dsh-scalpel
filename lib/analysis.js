// dsh-scalpel — on-demand analysis (pure functions, no DOM / no fs).
// Everything here is computed by the host bridge only when the panel asks for
// it. Nothing in this file runs on the agent/pre-step hot path.
import { normalize, similarity } from './compare-core.js'

const SAME = 0.82
const MISSING_RE = /根据之前|如前所述|上文提到|刚才提到|你之前|前面提到|之前的内容|前面说过|上文说过|刚才说的/

export function groupByTurn(rows) {
  const map = new Map()
  for (const r of rows) {
    const t = r.data?.turn
    if (t == null) continue
    const list = map.get(t) ?? []
    list.push(r)
    map.set(t, list)
  }
  return map
}

const textOfRow = (r) =>
  (r?.data?.message?.content ?? r?.data?.content ?? [])
    .filter((b) => b && (b.type === 'text' || b.kind === 'text') && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')

function turnChars(list) {
  let n = 0
  for (const r of list) {
    n += textOfRow(r).length
    if (r.type === 'tool/call') n += String(r.data?.arguments ?? '').length
  }
  return n
}

// P4-1 + P4-2: classify every turn and infer cross-turn tool dependencies from
// tool/call.callId → tool/result.callId references. Purely local.
export function analyzeStructure(rows, turnCount) {
  const byTurn = groupByTurn(rows)
  const callOwner = new Map()
  for (const [turn, list] of byTurn) {
    for (const r of list) if (r.type === 'tool/call' && r.data?.callId) callOwner.set(String(r.data.callId), turn)
  }
  const turns = []
  for (let t = 1; t <= turnCount; t += 1) {
    const list = byTurn.get(t) ?? []
    const calls = list.filter((r) => r.type === 'tool/call')
    const results = list.filter((r) => r.type === 'tool/result')
    const assistantText = list.filter((r) => r.type === 'assistant/message').map(textOfRow).join('\n').trim()
    const question = list.filter((r) => r.type === 'user/message' && (!r.data?.source?.kind || r.data.source.kind === 'user')).map(textOfRow).join('\n').trim()
    let type = 'mixed'
    if (calls.length && results.length) type = 'tool-cycle'
    else if (assistantText && !calls.length) type = 'assistant-final'
    else if (!assistantText && !calls.length) type = 'user-only'
    // dependency: a tool call in this turn references a callId from an earlier
    // turn, or a tool result here closes a call opened earlier.
    const deps = new Set()
    for (const r of calls) {
      const args = String(r.data?.arguments ?? '')
      for (const [id, owner] of callOwner) {
        if (owner >= t) continue
        if (id && (args.includes(id) || args.includes('tool_use_' + id))) deps.add(owner)
      }
    }
    for (const r of results) {
      const id = String(r.data?.callId ?? '')
      const owner = callOwner.get(id)
      if (owner != null && owner < t) deps.add(owner)
    }
    const time = list.find((r) => r.type === 'turn/start')?.time ?? null
    turns.push({ index: t, type, question, chars: turnChars(list), tools: calls.length, deps: [...deps].sort((a, b) => a - b), time, assistantText })
  }
  return turns
}

// Per-turn token weights: prefer adjacent prompt deltas from real usage, fall
// back to chars × 0.62. Mirrors the client's planTokens so estimates agree.
export function tokenWeights(turns) {
  // Callers attach a real `usage` to structure turns when available; otherwise
  // the char-based fallback keeps the estimate in the same ballpark.
  let prevPrompt = 0
  let lastPrompt = null
  let lastOut = 0
  const weights = []
  for (const t of turns) {
    const u = t.usage
    if (u && u.totalTokens != null) {
      const prompt = Math.max(0, (u.totalTokens ?? 0) - (u.outputTokens ?? 0))
      weights.push(Math.max(0, prompt - prevPrompt))
      prevPrompt = prompt
      lastPrompt = prompt
      lastOut = u.outputTokens ?? 0
    } else {
      weights.push(Math.round((t.chars ?? 0) * 0.62))
    }
  }
  const current = lastPrompt != null ? lastPrompt + lastOut : weights.reduce((a, b) => a + b, 0)
  return { weights, current }
}

// P1: candidate drop ranges with a reason and an estimated saving. Everything
// is heuristic and never applied automatically — the panel shows an "应用"
// button that writes through the existing drop route.
export function suggestDrops(rows, structure) {
  const byTurn = groupByTurn(rows)
  const { weights } = tokenWeights(structure)
  const totalChars = structure.reduce((n, t) => n + t.chars, 0) || 1
  const totalTokens = weights.reduce((a, b) => a + b, 0) || 1
  const live = structure.length
  const candidates = []
  for (const t of structure) {
    if (t.index >= live) continue
    const est = weights[t.index - 1] ?? 0
    const list = byTurn.get(t.index) ?? []
    // (a) tool-only round: calls + results but no user-visible answer
    if (t.type === 'tool-cycle' && !t.assistantText) {
      candidates.push({ turn: t.index, kind: 'tool-only', est, reason: `第 ${t.index} 轮为纯工具调用返回，无用户可见输出，预计省 ~${est} tok` })
      continue
    }
    // (b) a single very large pasted block
    let maxBlock = 0
    for (const r of list) {
      for (const b of r?.data?.message?.content ?? r?.data?.content ?? []) {
        if (typeof b?.text === 'string') maxBlock = Math.max(maxBlock, b.text.length)
      }
    }
    const share = Math.round((maxBlock / totalChars) * 100)
    if (maxBlock > 2000 && share >= 12) {
      candidates.push({ turn: t.index, kind: 'large-paste', est, reason: `第 ${t.index} 轮包含大段文件内容粘贴，占会话约 ${share}%，预计省 ~${est} tok` })
      continue
    }
    // (c) semantic redundancy with the earlier round's final answer
    const prev = structure[t.index - 2]
    if (prev && prev.assistantText && t.assistantText && similarity(normalize(prev.assistantText), normalize(t.assistantText)) >= SAME) {
      candidates.push({ turn: t.index - 1, kind: 'redundant', est: weights[t.index - 2] ?? 0, reason: `第 ${t.index - 1}–${t.index} 轮语义重复度高，可只留后一轮，预计省 ~${weights[t.index - 2] ?? 0} tok` })
    }
  }
  // collapse consecutive same-kind turns into a single range suggestion
  const byKind = new Map()
  for (const c of candidates) {
    const list = byKind.get(c.kind) ?? []
    list.push(c)
    byKind.set(c.kind, list)
  }
  const out = []
  for (const [kind, list] of byKind) {
    list.sort((a, b) => a.turn - b.turn)
    let start = list[0].turn
    let end = start
    let est = list[0].est
    let reason = list[0].reason
    for (let i = 1; i < list.length; i += 1) {
      const c = list[i]
      if (c.turn === end + 1) {
        end = c.turn
        est += c.est
      } else {
        out.push({ kind, from: start, to: end, estTokens: est, reason, range: [start, end] })
        start = c.turn
        end = c.turn
        est = c.est
        reason = c.reason
      }
    }
    out.push({ kind, from: start, to: end, estTokens: est, reason, range: [start, end] })
  }
  return out.sort((a, b) => a.from - b.from)
}

// P2-2: before/after behaviour around each rule application, read back from
// the session log (answer length, tool calls, "information missing" phrases).
export function behaviorReport(rows, structure, dropTimes) {
  const reports = []
  for (const appliedAt of dropTimes) {
    const at = new Date(appliedAt).getTime()
    if (!Number.isFinite(at)) continue
    const timed = structure.filter((t) => t.time != null)
    const before = timed.filter((t) => t.time <= at).slice(-3)
    const after = timed.filter((t) => t.time > at).slice(0, 3)
    const observe = (t) => ({
      turn: t.index,
      chars: t.assistantText.length,
      tools: t.tools,
      missing: MISSING_RE.test(t.assistantText),
    })
    reports.push({ appliedAt, before: before.map(observe), after: after.map(observe) })
  }
  return reports
}

export const TEMPLATE_TYPES = ['tool-only', 'first-n', 'before-round']

// P3: instantiate a feature-based template into concrete absolute turn ranges.
// Never includes the live turn; existing matching logic stays untouched.
export function instantiate(template, structure) {
  const live = structure.length
  const maxDrop = Math.max(0, live - 1)
  const type = template?.type
  if (type === 'tool-only') {
    const turns = structure.filter((t) => t.type === 'tool-cycle' && t.index <= maxDrop).map((t) => t.index)
    return groupRanges(turns)
  }
  if (type === 'first-n') {
    const n = Math.max(0, Math.min(Number(template?.config?.n) || 0, maxDrop))
    return n ? [[1, n]] : []
  }
  if (type === 'before-round') {
    const r = Math.min(Number(template?.config?.round) || 0, live)
    return r > 1 ? [[1, r - 1]] : []
  }
  return []
}

function groupRanges(turns) {
  const out = []
  let start = null
  let prev = null
  for (const t of [...turns].sort((a, b) => a - b)) {
    if (start == null) {
      start = t
    } else if (t !== prev + 1) {
      out.push([start, prev])
      start = t
    }
    prev = t
  }
  if (start != null) out.push([start, prev])
  return out
}
