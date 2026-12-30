语音输入（热键版，可切换识别引擎）
==================================

全局按 F9 说话 → 边说边出字 → 再按 F9 结束，文字自动插入光标处。
任何软件都能用，切窗口、切对话都不受影响。

!! 先做这件事 !!
----------------
credentials.json 里原来那个火山引擎 Access Token 已经在一次排查里泄露过，
请到 https://console.volcengine.com/speech/app 重新生成，再填回去。
所有引擎的密钥都只放 credentials.json（已在 .gitignore 里），不要放别处。

三步开始用
----------
1. 记事本打开 credentials.json，填 doubao.appKey / doubao.accessKey
2. 双击「启动语音输入.vbs」
3. 按 F9 说话，再按 F9 结束，文字自动插入到光标处

用法
----
F9          开始录音，再按一次结束。录音时右下角显示实时转写。
Esc         取消正在进行的录音。
Ctrl+Alt+X  把剪贴板批次贴到光标处并清空（焦点换过窗口时才需要）。

换引擎
------
改 config.json 里的 "engine"，不用重启，下一次录音就生效：
    doubao       豆包 Seed-ASR 2.0（火山引擎）
    deepgram     Deepgram Nova-3
    elevenlabs   ElevenLabs Scribe v3 Live

密钥分别填到 credentials.json 的 deepgram.apiKey / elevenlabs.apiKey。
    Deepgram    https://console.deepgram.com
    ElevenLabs  https://elevenlabs.io/app/settings/api-keys
没填密钥的引擎不会报错，对比工具里标成 skipped: no key。

对比哪个更准
------------
    python voice_hotkey.py --record 15 clip.wav
    node bench.mjs clip.wav
同一段录音喂给每个引擎，输出首字延迟、总耗时和各自的转写结果。
用你自己的术语说一段，自己看谁听得准。

术语表
------
config.json 的 hotwords 是术语表，Deepgram 会自动当 keyterm 发过去。
config.json 的 corrections 是转写后的替换表，对所有引擎生效。
默认只放了不会误伤正常中文的词（批 four → p4、Uber shad → Uber Shader 等）。

安装步骤（新电脑）
------------------
1. 装 Node.js（https://nodejs.org，LTS）和 Python（勾 "Add python.exe to PATH"）
2. 双击「安装依赖.bat」
3. 填 credentials.json
4. 双击「启动语音输入.vbs」
5.（可选）双击「安装自启.bat」开机自启

自检
----
    node test_corrections.mjs

日志
----
voice_hotkey.log           运行日志
voice_hotkey.history.txt   每段转写都留一份
识别失败时录音会存成 WAV，路径写在日志里，话不会丢。

停止运行
--------
双击「停止语音输入.bat」。
