#!/usr/bin/env node
/**
 * The one runnable check for the correction pass.
 *
 * Inputs are real sentences taken from voice_hotkey.history.txt, so a
 * regression here means the thing the user actually complained about is back.
 *
 *   node test_corrections.mjs
 */
import assert from 'node:assert/strict'
import { applyCorrections, DEFAULT_CORRECTIONS, DEFAULT_HOTWORDS } from './corrections.js'

// Real mis-transcriptions from the history file.
assert.equal(
  applyCorrections('我看批 four 里没有 bloom 相关的'),
  '我看p4 里没有 bloom 相关的',
)
assert.equal(applyCorrections('帮我查一下，呃 p four 的改动'), '帮我查一下，呃 p4 的改动')
assert.equal(
  applyCorrections('需要把 Uber shad 的结构体给改一下'),
  '需要把 Uber Shader 的结构体给改一下',
)
assert.equal(applyCorrections('往那个 PBRD 靠里加的话会很复杂'), '往那个 PBR Decal里加的话会很复杂')
assert.equal(applyCorrections('嗯，这个逐离子投影'), '嗯，这个逐粒子投影')
assert.equal(applyCorrections('把 Skyline 的上限设成 960'), '把 scanline 的上限设成 960')

// A replacement's output must not be re-matched by another key.
assert.equal(applyCorrections('scanline'), 'scanline')

// Longest key wins: "批 four" must not be partially eaten by a shorter key.
assert.equal(applyCorrections('批 four', { '批 four': 'p4', four: '4' }), 'p4')

// Untouched text survives byte-for-byte.
const untouched = '这段话里没有任何需要修正的词，包括 decal 和 shader 本身。'
assert.equal(applyCorrections(untouched), untouched)

// Empty / missing input must not throw.
assert.equal(applyCorrections(''), '')
assert.equal(applyCorrections(undefined), '')
assert.equal(applyCorrections('abc', {}), 'abc')

// Ambiguous everyday words are deliberately NOT corrected.
for (const ambiguous of ['抵抗', '主播', '荷兰', '攻略']) {
  assert.ok(!(ambiguous in DEFAULT_CORRECTIONS), `${ambiguous} must stay out of the default map`)
}
assert.equal(applyCorrections('他的抵抗力很强'), '他的抵抗力很强')

assert.ok(DEFAULT_HOTWORDS.includes('decal') && DEFAULT_HOTWORDS.includes('shader'))

// --- stream reframing -------------------------------------------------------
import { reframe, resolveSetup, ENGINES } from './transcribe.mjs'

async function collect(pieces, bytes) {
  const out = []
  for await (const frame of reframe((async function* () {
    yield* pieces
  })(), bytes)) {
    out.push(Buffer.from(frame))
  }
  return out
}

// Ragged input is re-cut into fixed frames; the short tail still comes out.
const frames = await collect([Buffer.alloc(5), Buffer.alloc(5), Buffer.alloc(4)], 4)
assert.deepEqual(frames.map((frame) => frame.length), [4, 4, 4, 2])

// Total bytes are preserved, so no audio is dropped.
const total = (await collect([Buffer.alloc(3200), Buffer.alloc(1500)], 3200))
  .reduce((sum, frame) => sum + frame.length, 0)
assert.equal(total, 4700)

// An odd trailing byte is dropped rather than splitting a 16-bit sample.
assert.deepEqual((await collect([Buffer.alloc(7)], 4)).map((f) => f.length), [4, 2])

// --- engine selection -------------------------------------------------------
assert.equal(resolveSetup({}, {}, undefined).name, 'doubao') // default
assert.equal(resolveSetup({ engine: 'deepgram' }, {}).name, 'deepgram')
assert.equal(resolveSetup({ engine: 'doubao' }, {}, 'elevenlabs').name, 'elevenlabs') // argv wins
assert.throws(() => resolveSetup({ engine: 'whisper' }, {}), /未知的识别引擎/)

// Legacy flat credentials.json must keep working for doubao, and must not leak
// into another engine's credential block.
const legacy = { appKey: 'A', accessKey: 'B' }
assert.equal(resolveSetup({ engine: 'doubao' }, legacy).credentials.appKey, 'A')
assert.deepEqual(resolveSetup({ engine: 'deepgram' }, legacy).credentials, {})

// Per-engine config blocks are handed to the right engine.
assert.equal(resolveSetup({ engine: 'deepgram', deepgram: { model: 'nova-2' } }, {}).config.model, 'nova-2')

// Every advertised engine actually resolves to a module exporting transcribe.
for (const name of Object.keys(ENGINES)) {
  const engine = await import(ENGINES[name])
  assert.equal(typeof engine.transcribe, 'function', `${name} must export transcribe()`)
}

console.log('ok — corrections, reframe, engine selection')
