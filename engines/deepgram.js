/**
 * Deepgram streaming engine (Nova-3).
 *
 * Protocol: raw binary audio frames, JSON text frames for control, results on
 * `channel.alternatives[0].transcript` with `is_final` marking a committed
 * segment. Hot words use Nova-3 `keyterm`, repeated once per term.
 * https://developers.deepgram.com/reference/speech-to-text/listen-streaming
 */
import { WebSocketClient, HandshakeError } from '../provider/ws.js'

export const id = 'deepgram'
export const label = 'Deepgram Nova-3'

export async function transcribe({ audio, config = {}, credentials = {}, hotwords = [], onPartial, signal }) {
  const apiKey = (credentials.apiKey || '').trim()
  if (!apiKey) throw new Error('Deepgram 缺少凭据：credentials.json 里填 deepgram.apiKey')

  const model = config.model || 'nova-3'
  const query = new URLSearchParams({
    model,
    language: config.language || 'zh',
    interim_results: 'true',
    encoding: 'linear16',
    sample_rate: '16000',
    punctuate: 'true',
    smart_format: 'true',
  })
  // keyterm is Nova-3 only; sending it to nova-2 is rejected.
  if (model.startsWith('nova-3')) for (const term of hotwords) query.append('keyterm', term)

  const client = await WebSocketClient.connect(
    `wss://api.deepgram.com/v1/listen?${query}`,
    { Authorization: `Token ${apiKey}` },
    config.connectTimeoutMs ?? 15000,
  ).catch((error) => {
    if (error instanceof HandshakeError && (error.status === 401 || error.status === 403)) {
      throw new Error(`Deepgram 鉴权失败（HTTP ${error.status}）`)
    }
    throw error
  })

  try {
    // Committed segments accumulate; the newest interim is appended for display
    // only, because Deepgram re-sends a segment until it goes final.
    const committed = []
    let closing = false
    const reader = (async () => {
      try {
        for (;;) {
          const message = JSON.parse((await client.next()).toString('utf8'))
          if (message.type === 'Error') throw new Error(`Deepgram 返回错误：${message.description ?? message.message ?? ''}`)
          if (message.type !== 'Results') continue
          const text = message.channel?.alternatives?.[0]?.transcript ?? ''
          if (text === '') continue
          if (message.is_final) committed.push(text)
          onPartial?.(message.is_final ? committed.join(' ') : [...committed, text].join(' '))
        }
      } catch (error) {
        // After CloseStream the server drains and hangs up; that is the normal
        // end of the stream. A socket error before that is a real failure.
        if (!closing) throw error
      }
      return committed.join(' ')
    })()
    reader.catch(() => {}) // surfaced by the await below; this only stops an unhandled rejection

    for await (const chunk of audio) {
      if (signal?.aborted) throw new Error('Deepgram 识别已取消')
      client.send(chunk)
    }
    closing = true
    client.sendText(JSON.stringify({ type: 'CloseStream' }))

    const finishMs = config.finishTimeoutMs ?? 30000
    return await Promise.race([
      reader,
      new Promise((resolve) => setTimeout(() => resolve(committed.join(' ')), finishMs).unref?.()),
    ])
  } finally {
    try {
      client.close()
    } catch {
      // best effort
    }
  }
}
