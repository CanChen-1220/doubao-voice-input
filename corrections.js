/**
 * Domain vocabulary, shared by every engine.
 *
 * Two different mechanisms, same word list:
 *   1. `hotwords` are handed to the engine up front where the service supports
 *      it (Deepgram `keyterm`, Doubao boosting table), so recognition is biased
 *      before a word is ever mis-heard.
 *   2. `corrections` repair words the engine still gets wrong, after the fact.
 *
 * Correction entries are deliberately conservative. Every key here is a string
 * that has no plausible ordinary meaning in this user's dictation; ambiguous
 * ones (e.g. 抵抗 for "decal", 主播 for "shader") are left out on purpose,
 * because a blunt global replace would corrupt legitimate text. Add those in
 * config.json if you decide the trade is worth it.
 */

/** Terms fed to the engine as hot words / key terms. */
export const DEFAULT_HOTWORDS = [
  'decal',
  'shader',
  'shadergraph',
  'scanline',
  'p4',
  'Perforce',
  'CL',
  'PBR',
  'Uber Shader',
  'URP',
  '粒子',
  '高亮',
  '法线',
]

/** Observed mis-transcriptions -> intended term. Unambiguous entries only. */
export const DEFAULT_CORRECTIONS = {
  '批 four': 'p4',
  '批four': 'p4',
  'p four': 'p4',
  'P four': 'p4',
  'Uber shad': 'Uber Shader',
  'uber shad': 'Uber Shader',
  'PBRD 靠': 'PBR Decal',
  'PBRD靠': 'PBR Decal',
  逐离子: '逐粒子',
  离子投影: '粒子投影',
  Skyline: 'scanline',
  skyline: 'scanline',
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Apply the correction map to one transcript.
 *
 * Longest key first, so "批 four" wins over a shorter overlapping key, and the
 * whole map is applied in a single pass — a replacement's output is never
 * re-matched by a later key.
 *
 * @param {string} text - raw transcript from an engine.
 * @param {Record<string, string>} map - mis-hearing -> intended term.
 * @returns {string} corrected transcript.
 */
export function applyCorrections(text, map = DEFAULT_CORRECTIONS) {
  const keys = Object.keys(map ?? {}).filter((key) => key !== '')
  if (keys.length === 0 || !text) return text ?? ''
  keys.sort((a, b) => b.length - a.length)
  const pattern = new RegExp(keys.map(escapeRegExp).join('|'), 'g')
  return text.replace(pattern, (hit) => map[hit] ?? hit)
}
