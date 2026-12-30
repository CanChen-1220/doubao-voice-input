#!/usr/bin/env node
/**
 * Run one fixed recording through every configured engine and print a table.
 *
 * This is the A/B harness: same audio, same hot words, same correction pass, so
 * the only variable left is the engine. Audio is fed at wall-clock speed, which
 * is both what the live path does and the only way "time to first word" means
 * anything.
 *
 *   node bench.mjs clip.wav
 *   node bench.mjs clip.wav deepgram doubao     # subset, in that order
 */
import { readFileSync } from 'node:fs'
import { extractWavPcm } from './provider/protocol.js'
import { applyCorrections } from './corrections.js'
import { ENGINES, readJson, resolveSetup } from './transcribe.mjs'

const FRAME_BYTES = 3200 // 100 ms of 16 kHz mono PCM16
const FRAME_MS = 100

/** Yield PCM frames at wall-clock speed, as a microphone would. */
async function* realtimeFrames(pcm) {
  const startedAt = Date.now()
  for (let offset = 0, index = 0; offset < pcm.length; offset += FRAME_BYTES, index += 1) {
    const due = startedAt + index * FRAME_MS - Date.now()
    if (due > 0) await new Promise((resolve) => setTimeout(resolve, due))
    yield pcm.subarray(offset, Math.min(offset + FRAME_BYTES, pcm.length))
  }
}

async function runOne(name, pcm, config, credentials) {
  const setup = resolveSetup(config, credentials, name)
  const engine = await import(ENGINES[name])
  const startedAt = Date.now()
  let firstPartialMs = null

  const text = await engine.transcribe({
    audio: realtimeFrames(pcm),
    config: setup.config,
    credentials: setup.credentials,
    hotwords: setup.hotwords,
    onPartial: () => {
      if (firstPartialMs === null) firstPartialMs = Date.now() - startedAt
    },
  })

  return {
    firstPartialMs,
    totalMs: Date.now() - startedAt,
    text: applyCorrections((text || '').trim(), setup.corrections),
  }
}

/** A engine is runnable only if its own credential block is filled in. */
function hasKey(name, credentials) {
  const block = credentials[name] ?? (name === 'doubao' ? credentials : {})
  if (name === 'doubao') return Boolean((block.appKey || '').trim() && (block.accessKey || '').trim())
  return Boolean((block.apiKey || '').trim())
}

const clip = process.argv[2]
if (!clip) {
  console.error('用法: node bench.mjs <clip.wav> [engine ...]')
  console.error('录一段样本: python voice_hotkey.py --record 15 clip.wav')
  process.exit(1)
}

const config = readJson('config.json')
const credentials = readJson('credentials.json')
const wanted = process.argv.slice(3).filter((name) => ENGINES[name])
const names = wanted.length > 0 ? wanted : Object.keys(ENGINES)

const { pcm } = extractWavPcm(readFileSync(clip))
const seconds = pcm.length / 32000
console.log(`clip: ${clip}  (${seconds.toFixed(1)}s, 16 kHz mono)\n`)

const rows = []
for (const name of names) {
  if (!hasKey(name, credentials)) {
    rows.push({ name, status: 'skipped: no key', first: '-', total: '-', text: '' })
    console.log(`${name}: skipped: no key`)
    continue
  }
  process.stdout.write(`${name}: running…`)
  try {
    const result = await runOne(name, pcm, config, credentials)
    rows.push({
      name,
      status: 'ok',
      first: result.firstPartialMs === null ? 'none' : `${result.firstPartialMs} ms`,
      total: `${result.totalMs} ms`,
      text: result.text,
    })
    console.log(' done')
  } catch (error) {
    rows.push({ name, status: `failed: ${error?.message ?? error}`, first: '-', total: '-', text: '' })
    console.log(' failed')
  }
}

const width = (key, head) => Math.max(head.length, ...rows.map((row) => String(row[key]).length))
// ASCII headers on purpose: CJK glyphs are double-width and padEnd counts
// characters, so a Chinese header silently breaks the column alignment.
const columns = [
  ['name', 'engine'],
  ['first', 'first-word'],
  ['total', 'total'],
  ['status', 'status'],
]
const widths = columns.map(([key, head]) => width(key, head))
const line = (cells) => cells.map((cell, index) => String(cell).padEnd(widths[index])).join('  ')

console.log(`\n${line(columns.map(([, head]) => head))}`)
console.log(widths.map((value) => '-'.repeat(value)).join('  '))
for (const row of rows) console.log(line(columns.map(([key]) => row[key])))

console.log('\n--- 转写结果 ---')
for (const row of rows) {
  const body = row.text || (row.status === 'ok' ? '(空 — 没听到语音)' : `(${row.status})`)
  console.log(`\n[${row.name}] ${body}`)
}
