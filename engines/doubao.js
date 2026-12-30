/**
 * Doubao (Volcengine) Seed-ASR 2.0 streaming engine.
 *
 * Audio is forwarded packet by packet while the user is still talking, and the
 * server's running `result.text` is reported through `onPartial`. That is the
 * same socket the old one-shot client used; the difference is that nothing is
 * buffered to a file first, so there is no 12 s segmentation and no synthetic
 * comma stitched into every seam.
 */
import { randomUUID } from 'node:crypto'
import { WebSocketClient, HandshakeError } from '../provider/ws.js'
import { buildInitPacket, buildAudioPacket, parseServerPacket, SERVER_ERROR_RESPONSE } from '../provider/protocol.js'

export const id = 'doubao'
export const label = '豆包 Seed-ASR 2.0 (火山引擎)'

const FALLBACK_ENDPOINT = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async'
const FALLBACK_RESOURCE_ID = 'volc.seedasr.sauc.duration'

/** Turn transport-level failures into messages a person can act on. */
function describeFailure(error) {
  if (!(error instanceof HandshakeError)) return error
  const reason = (error.reason || '').trim()
  const suffix = reason ? `（${reason}）` : ''
  if (/not granted/i.test(reason)) {
    return new Error(`豆包识别：这个应用还没开通「流式语音识别大模型」${suffix}`)
  }
  if (/appid mismatch/i.test(reason)) return new Error(`豆包识别：App ID 和 Access Token 不属于同一个应用${suffix}`)
  if (error.status === 401 || error.status === 403) return new Error(`豆包识别鉴权失败（HTTP ${error.status}）${suffix}`)
  return new Error(`豆包识别握手失败（HTTP ${error.status}）${suffix || '：' + error.message}`)
}

function serverError(packet) {
  const raw = packet.error?.message
  const text = typeof raw === 'string' ? raw : (raw?.error ?? JSON.stringify(raw ?? ''))
  return new Error(`豆包识别返回错误（${packet.error?.code}）：${text}`)
}

/**
 * @param {object} options
 * @param {AsyncIterable<Buffer>} options.audio - 16 kHz mono PCM16 chunks.
 * @param {object} options.config - the `doubao` block of config.json.
 * @param {object} options.credentials - appKey / accessKey / endpoint / resourceId.
 * @param {string[]} options.hotwords - domain vocabulary.
 * @param {(text: string) => void} options.onPartial - running transcript.
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<string>} final transcript.
 */
export async function transcribe({ audio, config = {}, credentials = {}, hotwords = [], onPartial, signal }) {
  const appKey = (credentials.appKey || '').trim()
  const accessKey = (credentials.accessKey || '').trim()
  if (!appKey || !accessKey) throw new Error('豆包识别缺少凭据：credentials.json 里填 doubao.appKey / doubao.accessKey')

  const client = await WebSocketClient.connect(
    (credentials.endpoint || FALLBACK_ENDPOINT).trim(),
    {
      'X-Api-App-Key': appKey,
      'X-Api-Access-Key': accessKey,
      'X-Api-Resource-Id': (credentials.resourceId || FALLBACK_RESOURCE_ID).trim(),
      'X-Api-Request-Id': randomUUID(),
      'X-Api-Connect-Id': randomUUID(),
    },
    config.connectTimeoutMs ?? 15000,
  ).catch((error) => {
    throw describeFailure(error)
  })

  try {
    // Volcengine takes hot words as a boosting table created in the console, not
    // as an inline list, so `hotwords` only reaches this engine when the user has
    // registered a table and named it in config.json. Everything else is caught
    // by the shared correction pass in transcribe.mjs.
    // ponytail: hotwords unused here unless a table name is configured; the
    // shared correction pass covers it. Wire inline terms if Volcengine ships them.
    void hotwords
    const corpus = config.boostingTableName ? { boosting_table_name: config.boostingTableName } : undefined

    client.send(
      buildInitPacket({
        user: { uid: config.uid || 'dsh' },
        audio: {
          format: 'pcm',
          codec: 'raw',
          sample_rate: 16000,
          channel: 1,
          bits: 16,
          ...(credentials.language ? { language: credentials.language } : {}),
        },
        request: {
          model_name: 'bigmodel',
          enable_punc: config.enablePunc !== false,
          enable_itn: config.enableItn !== false,
          enable_ddc: config.enableDdc === true,
          end_window_size: Number(config.endWindowSize) > 0 ? Number(config.endWindowSize) : 800,
          ...(corpus ? { corpus } : {}),
        },
      }),
    )

    let latest = ''
    const reader = (async () => {
      for (;;) {
        const packet = parseServerPacket(await client.next())
        if (packet.messageType === SERVER_ERROR_RESPONSE) throw serverError(packet)
        const text = packet.payload?.result?.text
        // Doubao resends the whole utterance each time, so the newest packet is
        // the running transcript rather than an increment to append.
        if (typeof text === 'string' && text.length > 0 && text !== latest) {
          latest = text
          onPartial?.(text)
        }
        if (packet.isLast) return latest
      }
    })()
    reader.catch(() => {}) // the await below reports it; this only stops an unhandled rejection

    for await (const chunk of audio) {
      if (signal?.aborted) throw new Error('豆包识别已取消')
      client.send(buildAudioPacket(chunk, false))
    }
    client.send(buildAudioPacket(Buffer.alloc(0), true))

    const finishMs = config.finishTimeoutMs ?? 30000
    return await Promise.race([
      reader,
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error(`豆包识别收尾超时（${finishMs} ms）`)), finishMs).unref?.()
      }),
    ])
  } finally {
    try {
      client.close()
    } catch {
      // Closing a half-open socket is best effort.
    }
  }
}
