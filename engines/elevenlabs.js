/**
 * ElevenLabs Scribe v3 Live streaming engine.
 *
 * Protocol: JSON text frames both ways. Audio goes up as base64 inside an
 * `input_audio_chunk` message; an empty chunk with `commit: true` finalises.
 * Replies are discriminated by `message_type`: `partial_transcript` and
 * `committed_transcript` both carry `text`.
 * https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/server-side-streaming
 */
import { WebSocketClient, HandshakeError } from '../provider/ws.js'

export const id = 'elevenlabs'
export const label = 'ElevenLabs Scribe v3 Live'

const SAMPLE_RATE = 16000

export async function transcribe({ audio, config = {}, credentials = {}, hotwords = [], onPartial, signal }) {
  const apiKey = (credentials.apiKey || '').trim()
  if (!apiKey) throw new Error('ElevenLabs 缺少凭据：credentials.json 里填 elevenlabs.apiKey')

  const query = new URLSearchParams({ model_id: config.model || 'scribe_v3_live' })
  if (config.language) query.set('language', config.language)
  // ElevenLabs supports a keyterm library, but this page does not pin the query
  // parameter name, so nothing is guessed here. Set `keytermsParam` in
  // config.json once you have confirmed it against the API reference.
  if (config.keytermsParam && hotwords.length > 0) query.set(config.keytermsParam, hotwords.join(','))

  const client = await WebSocketClient.connect(
    `wss://api.elevenlabs.io/v1/speech-to-text/realtime?${query}`,
    { 'xi-api-key': apiKey },
    config.connectTimeoutMs ?? 15000,
  ).catch((error) => {
    if (error instanceof HandshakeError && (error.status === 401 || error.status === 403)) {
      throw new Error(`ElevenLabs 鉴权失败（HTTP ${error.status}）`)
    }
    throw error
  })

  const sendAudio = (buffer, commit) =>
    client.sendText(
      JSON.stringify({
        message_type: 'input_audio_chunk',
        audio_base_64: buffer.toString('base64'),
        commit,
        sample_rate: SAMPLE_RATE,
      }),
    )

  try {
    const committed = []
    let closing = false
    const reader = (async () => {
      try {
        for (;;) {
          const message = JSON.parse((await client.next()).toString('utf8'))
          if (message.message_type === 'input_error') throw new Error(`ElevenLabs 返回错误：${JSON.stringify(message)}`)
          const text = message.text ?? ''
          if (message.message_type === 'committed_transcript' && text !== '') {
            committed.push(text)
            onPartial?.(committed.join(''))
          } else if (message.message_type === 'partial_transcript' && text !== '') {
            onPartial?.([...committed, text].join(''))
          }
        }
      } catch (error) {
        if (!closing) throw error
      }
      return committed.join('')
    })()
    reader.catch(() => {})

    for await (const chunk of audio) {
      if (signal?.aborted) throw new Error('ElevenLabs 识别已取消')
      sendAudio(chunk, false)
    }
    closing = true
    sendAudio(Buffer.alloc(0), true)

    // Scribe keeps the socket open after a commit, so the drain is bounded by a
    // quiet period rather than by the peer hanging up.
    const quietMs = config.commitQuietMs ?? 2500
    let settled = committed.length
    for (let waited = 0; waited < (config.finishTimeoutMs ?? 30000); waited += quietMs) {
      await new Promise((resolve) => setTimeout(resolve, quietMs))
      if (committed.length === settled) break
      settled = committed.length
    }
    return committed.join('')
  } finally {
    try {
      client.close()
    } catch {
      // best effort
    }
  }
}
