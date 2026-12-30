# doubao-voice-input

Global push-to-talk dictation for Windows, with a **switchable recognition
engine** so you can A/B engines on your own voice.

Press **F9**, talk — the running transcript appears in the corner pill while you
speak — press **F9** again and the text is inserted at your cursor.

中文：全局热键 → 边说边出字 → 自动插入到光标处。引擎可切换，自带对比工具。

---

## ⚠️ 先做这件事：轮换你的火山引擎 Access Token

`credentials.json` 里现有的火山引擎 Access Token **在一次排查过程中被读进了对话记录**，
必须视为已泄露。请到
[火山引擎语音控制台](https://console.volcengine.com/speech/app)
重新生成 Access Token，然后更新 `credentials.json`。

`credentials.json` 已在 `.gitignore` 里，不会进 git。所有引擎的密钥都只放这个文件，
不要写进 `config.json`、不要写进代码、不要贴进聊天窗口。

---

## 快速开始（三步）

```
1. 记事本打开 credentials.json，填 doubao.appKey / doubao.accessKey（轮换后的新 token）
2. 双击「启动语音输入.vbs」
3. 按 F9 说话，再按 F9 结束 —— 文字自动插入到光标处
```

换引擎：改 `config.json` 里的 `"engine"` 字段，**不用重启**，下一次录音就生效。

---

## 引擎

| `engine` | 服务 | 中文流式 | 热词机制 |
| --- | --- | --- | --- |
| `doubao` | 豆包 Seed-ASR 2.0（火山引擎） | 是 | 控制台热词表（见下） |
| `deepgram` | Deepgram Nova-3 | 是（`language: zh`） | `keyterm`，自动发送 |
| `elevenlabs` | ElevenLabs Scribe v3 Live | 是 | 见下方说明 |

### 申请密钥

- **豆包**：[火山引擎语音控制台](https://console.volcengine.com/speech/app)，
  创建应用并开通「流式语音识别大模型」。
  填到 `credentials.json` 的 `doubao.appKey`（App ID）和 `doubao.accessKey`（Access Token）。
- **Deepgram**：<https://console.deepgram.com> → API Keys。
  填到 `credentials.json` 的 `deepgram.apiKey`。
- **ElevenLabs**：<https://elevenlabs.io/app/settings/api-keys>。
  填到 `credentials.json` 的 `elevenlabs.apiKey`。

没填密钥的引擎不会报错，对比工具里会标成 `skipped: no key`。

---

## 对比哪个引擎更适合你

```bat
python voice_hotkey.py --record 15 clip.wav
node bench.mjs clip.wav
```

同一段录音按真实语速喂给每个引擎，输出一张表：首字延迟、总耗时、状态，
后面跟各自的完整转写结果。用你自己的术语说一段，看谁听得准。

只比其中几个：`node bench.mjs clip.wav deepgram doubao`

---

## 热词和纠错

两套机制，同一份词表（`config.json` 的 `hotwords`）：

1. **热词**——在引擎支持的地方提前告诉它你的术语。
   Deepgram 自动发送 `keyterm`。
   豆包需要先在控制台建热词表，再把表名填进 `config.json` 的 `doubao.boostingTableName`。
   ElevenLabs 有热词库，但官方 server-side streaming 文档没写明 query 参数名，
   **这里没有瞎猜**——确认参数名后填 `config.json` 的 `elevenlabs.keytermsParam` 即可启用。

2. **纠错**——`config.json` 的 `corrections`，对所有引擎生效，在转写之后替换。
   默认只收了**不会误伤正常语句**的词，例如 `批 four → p4`、`Uber shad → Uber Shader`、
   `逐离子 → 逐粒子`、`PBRD 靠 → PBR Decal`、`Skyline → scanline`。

   历史记录里还有 `抵抗 → decal`、`主播 → shader`、`荷兰 → CL` 这类错误，
   **故意没有加进默认表**：这些词在普通中文里有正常含义，全局替换会改坏好句子。
   你认为值得就自己加进 `corrections`。

---

## 配置（`config.json`）

| 字段 | 说明 |
| --- | --- |
| `engine` | `doubao` / `deepgram` / `elevenlabs`，改完下次录音生效 |
| `hotkey` | 录音热键，默认 `f9` |
| `device` | 麦克风名，`null` = 系统默认 |
| `maxSeconds` | 单次录音上限，默认 600 |
| `autoPaste` | `true` = 转写完自动插入光标处（现在是默认） |
| `overlay` | 右下角状态窗 |
| `hotwords` | 术语表 |
| `corrections` | 转写后替换表 |
| `doubao` / `deepgram` / `elevenlabs` | 各引擎的参数块 |

`autoPaste` 之前写的是 `false`，于是自动插入这条分支**从来没有执行过**——
每段话都只进了剪贴板，要再按一次 `Ctrl+Alt+X`。现在默认 `true`，
并且只有在焦点窗口没变时才插入，变了就退回剪贴板批次。

---

## 按键

| 键 | 作用 |
| --- | --- |
| `F9` | 开始 / 结束录音 |
| `Esc` | 取消正在进行的录音 |
| `Ctrl+Alt+X` | 把剪贴板批次贴到光标处并清空 |

---

## 加一个新引擎

一个文件，一个函数：

```js
// engines/yours.js
export async function transcribe({ audio, config, credentials, hotwords, onPartial, signal }) {
  // audio: AsyncIterable<Buffer>，16 kHz 单声道 PCM16
  // onPartial(text): 边说边出字，传当前完整文本
  return '最终文本'
}
```

然后在 `transcribe.mjs` 的 `ENGINES` 里加一行。纠错、热词、剪贴板、
热键、对比工具都是共用的，不用重写。

---

## 自检

```bat
node test_corrections.mjs
```

覆盖纠错表（用的是历史记录里的真实错句）、音频分帧、引擎选择与凭据隔离。

---

## 架构

```
voice_hotkey.py          热键 / 录音 / 悬浮窗 / 剪贴板 / 自动插入
  └─ node transcribe.mjs   录音开始时启动，PCM 从 stdin 进，NDJSON 从 stdout 出
       └─ engines/*.js       每个引擎一个文件
            └─ provider/ws.js  极简 WebSocket 客户端，三个引擎共用
```

录音期间音频就在往引擎送，所以能边说边出字。整段录音走**一个**流式会话，
不再切成 12 秒的片段，也不再在接缝处插逗号。

## 日志

- `voice_hotkey.log` — 运行日志
- `voice_hotkey.history.txt` — 每段转写都留一份
- 识别失败时录音会存成 WAV 并把路径写进日志，话不会丢

## License

[MIT](LICENSE)
