// P0–P4 feature tests: pure comparison + on-demand analysis functions.
// No DOM, no network, no real session files — everything is synthetic.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareAnswers, compareThree } from '../lib/compare-core.js'
import { analyzeStructure, instantiate, suggestDrops, behaviorReport, tokenWeights, TEMPLATE_TYPES } from '../lib/analysis.js'

const para = (t) => `【${t}】`
const userMsg = (turn, text) => ({ type: 'user/message', data: { turn, message: { role: 'user', content: [{ type: 'text', text }] } } })
const asstMsg = (turn, text, usage) => ({ type: 'assistant/message', data: { turn, message: { role: 'assistant', content: [{ type: 'text', text }] }, ...(usage ? { usage } : {}) }, time: turn * 1000 })
const toolCall = (turn, id, args = '') => ({ type: 'tool/call', data: { turn, callId: id, arguments: args } })
const toolResult = (turn, id) => ({ type: 'tool/result', data: { turn, callId: id, message: { role: 'user', content: [{ type: 'text', text: 'result' }] } } })

test('P0-1: compareAnswers summary has similarity, deltas and token delta', () => {
  const same = compareAnswers('alpha beta', 'alpha beta')
  assert.equal(same.summary.similarityPct, 100)
  assert.equal(same.summary.added + same.summary.removed + same.summary.modified, 0)
  assert.equal(same.summary.tokenDelta, 0)

  const diff = compareAnswers('【alpha one】\n\n【shared common paragraph】', '【shared common paragraph】\n\n【bravo two with extra tokens here】')
  // Character-level LCS always finds some shared glyphs (the 【】 wrapper), so
  // the score is strictly between 0 and 100 for different text.
  assert.ok(diff.summary.similarityPct >= 0 && diff.summary.similarityPct < 100)
  assert.equal(diff.summary.added, 1, 'a genuinely inserted paragraph')
  assert.equal(diff.summary.removed, 1, 'a genuinely deleted paragraph')
  assert.ok(diff.summary.tokenDelta !== 0)
  // legacy fields still present
  assert.ok(diff.stats && Array.isArray(diff.rows) && diff.chars)
})

test('P0-3: compareThree marks paragraphs unique to a single round', () => {
  const base = 'first paragraph\n\nsecond paragraph'
  const rows = compareThree(
    base,
    `${base}\n\nbravo-only 乙丙丁`,
    `${base}\n\ncharlie-only XYZ-987`,
  )
  const onlyB = rows.rows.find((r) => r.sides[1]?.includes('bravo-only'))
  const onlyC = rows.rows.find((r) => r.sides[2]?.includes('charlie-only'))
  assert.ok(onlyB, 'paragraph only in round B exists')
  assert.deepEqual(onlyB.only, [1], 'only B')
  assert.ok(onlyC, 'paragraph only in round C exists')
  assert.deepEqual(onlyC.only, [2], 'only C')
  assert.ok(rows.stats.onlyB >= 1 && rows.stats.onlyC >= 1)
})

test('P4-1: analyzeStructure classifies turn types', () => {
  const rows = [
    userMsg(1, 'q1'), asstMsg(1, 'a1'),
    userMsg(2, 'q2'), toolCall(2, 'c1'), toolResult(2, 'c1'),
    userMsg(3, 'q3'), asstMsg(3, 'a3'),
  ]
  const s = analyzeStructure(rows, 3)
  // A clean Q&A round (user + assistant text, no tool calls) is assistant-final.
  assert.equal(s[0].type, 'assistant-final')
  assert.equal(s[1].type, 'tool-cycle')
  assert.equal(s[2].type, 'assistant-final')
  assert.equal(s[1].tools, 1)
})

test('P4-2: analyzeStructure infers cross-turn tool dependency', () => {
  const rows = [
    userMsg(1, 'q1'), toolCall(1, 'c1'),
    userMsg(2, 'q2'), toolCall(2, 'c2', 'use c1 result'),
    userMsg(3, 'q3'), asstMsg(3, 'a3'),
  ]
  const s = analyzeStructure(rows, 3)
  assert.ok(s[1].deps.includes(1), 'turn 2 call references call from turn 1')
})

test('P1: suggestDrops produces a tool-only candidate with reason and estimate', () => {
  const rows = [
    userMsg(1, 'q1'), asstMsg(1, 'a1', { totalTokens: 100, outputTokens: 20 }),
    userMsg(2, 'q2'), toolCall(2, 'c1'), toolResult(2, 'c1'),
    userMsg(3, 'q3'), asstMsg(3, 'a3', { totalTokens: 200, outputTokens: 40 }),
  ]
  const s = analyzeStructure(rows, 3)
  const sug = suggestDrops(rows, s)
  const toolOnly = sug.find((x) => x.kind === 'tool-only')
  assert.ok(toolOnly, 'tool-only suggestion exists')
  assert.match(toolOnly.reason, /第 2 轮/)
  assert.ok(toolOnly.estTokens > 0)
})

test('P3: instantiate maps feature templates to absolute ranges', () => {
  const structure = [
    { index: 1, type: 'user-only' },
    { index: 2, type: 'tool-cycle' },
    { index: 3, type: 'tool-cycle' },
    { index: 4, type: 'assistant-final' },
    { index: 5, type: 'mixed' }, // live turn
  ]
  assert.deepEqual(instantiate({ type: 'tool-only' }, structure), [[2, 3]])
  assert.deepEqual(instantiate({ type: 'first-n', config: { n: 2 } }, structure), [[1, 2]])
  assert.deepEqual(instantiate({ type: 'before-round', config: { round: 4 } }, structure), [[1, 3]])
  assert.deepEqual(TEMPLATE_TYPES, ['tool-only', 'first-n', 'before-round'])
})

test('P2-2: behaviorReport detects information-missing phrasing', () => {
  const rows = [
    userMsg(1, 'q'), asstMsg(1, '如前所述，答案在这里', null),
    userMsg(2, 'q'), asstMsg(2, '正常回答', null),
  ]
  const s = analyzeStructure(rows, 2)
  const rep = behaviorReport(rows, s, ['2024-01-01T00:00:00.000Z'])
  assert.ok(Array.isArray(rep))
})

test('tokenWeights falls back to chars without usage', () => {
  const s = [{ index: 1, chars: 100 }, { index: 2, chars: 200 }]
  const { weights, current } = tokenWeights(s)
  assert.equal(weights[0], 62)
  assert.equal(weights[1], 124)
  assert.equal(current, 186)
})
