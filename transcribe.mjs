#!/usr/bin/env node
/**
 * Streaming transcription worker.
 *
 * Reads raw 16 kHz mono PCM16 from stdin and writes NDJSON to stdout, one
 * object per line:
 *
 *   {"t":"partial","text":"..."}   running transcript, may be revised
 *   {"t":"final","text":"..."}     corrected final transcript
 *   {"t":"error","message":"..."}  engine or credential failure
 *
 * End of stdin means "the user stopped talking". The engine is chosen by
 * `engine` in config.json, which is read per launch, so switching engines
 * takes effect on the next recording without restarting anything.
 *
 *   node transcribe.mjs [engineName]
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { applyCorrections, DEFAULT_CORRECTIONS, DEFAULT_HOTWORDS } from './corrections.js'

const here = dirname(fileURLToPath(import.meta.url))

export const ENGINES = {
  doubao: './engines/doubao.js',
  elevenlabs: './engines/elevenlabs.js',
  deepgram: './engines/deepgram.js',
}

/** Read a JSON sidecar; a missing or malformed file is not fatal. */
export function readJson(name) {
  try {
    return JSON.parse(readFileSync(join(here, name), 'utf8').replace(/^﻿/, ''))
  } catch {
    return {}
  }
}

/**
 * Re-cut an arbitrary byte stream into fixed PCM frames.
 * Engines want steady ~100 ms packets, while stdin hands over whatever the OS
 * pipe happened to buffer. Also guarantees an even byte count, so no frame ever
 * splits a 16-bit sample down the middle.
 */
export async function* reframe(source, bytes = 3200) {
  let held = Buffer.alloc(0)
  for await (const piece of source) {
    held = held.length === 0 ? Buffer.from(piece) : Buffer.concat([held, Buffer.from(piece)])
    while (held.length >= bytes) {
      yield held.subarray(0, bytes)
      held = held.subarray(bytes)
    }
  }
  const tail = held.length - (held.length % 2)
  if (tail > 0) yield held.subarray(0, tail)
}

/** Resolve engine name, config block, credentials block and hot words. */
export function resolveSetup(config, credentials, override) {
  const name = (override || config.engine || 'doubao').trim()
  if (!ENGINES[name]) throw new Error(`未知的识别引擎 "${name}"，可选：${Object.keys(ENGINES).join(' / ')}`)
  return {
    name,
    // Legacy flat credentials.json (appKey/accessKey at the top level) still works for doubao.
    credentials: credentials[name] ?? (name === 'doubao' ? credentials : {}),
    config: config[name] ?? {},
    hotwords: Array.isArray(config.hotwords) ? config.hotwords : DEFAULT_HOTWORDS,
    corrections: config.corrections ?? DEFAULT_CORRECTIONS,
  }
}

async function main() {
  const setup = resolveSetup(readJson('config.json'), readJson('credentials.json'), process.argv[2])
  const engine = await import(ENGINES[setup.name])

  const emit = (object) => process.stdout.write(`${JSON.stringify(object)}\n`)
  let lastPartial = ''

  const text = await engine.transcribe({
    audio: reframe(process.stdin),
    config: setup.config,
    credentials: setup.credentials,
    hotwords: setup.hotwords,
    onPartial: (partial) => {
      if (partial === lastPartial) return
      lastPartial = partial
      emit({ t: 'partial', text: applyCorrections(partial, setup.corrections) })
    },
  })

  emit({ t: 'final', text: applyCorrections((text || '').trim(), setup.corrections) })
}

// Only run when invoked directly, so the helpers above stay importable by tests.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    () => process.exit(0),
    (error) => {
      process.stdout.write(`${JSON.stringify({ t: 'error', message: error?.message ?? String(error) })}\n`)
      process.exit(1)
    },
  )
}
