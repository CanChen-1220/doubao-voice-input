#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Global push-to-talk dictation for Windows.

Press the hotkey, speak, press it again. The recording is queued and transcribed
by the same Doubao (Volcengine Seed-ASR) provider that DeepSeek Harness uses.

Delivery rules (in this order):
  * If the foreground window is still the one the recording was aimed at, the
    text is pasted straight to the cursor — and does NOT stay in the clipboard.
  * Otherwise the text is kept in a growing clipboard batch, one per line, ready
    for you to paste with Ctrl+V (or Ctrl+Alt+X) wherever you like.

Keys:
  F9            start / stop recording
  Esc           cancel the recording in progress
  Ctrl+Alt+X    insert the whole batch at the cursor and clear it

Run:  pythonw voice_hotkey.py                      (no console window)
      python  voice_hotkey.py --record 15 clip.wav (record a sample for bench.mjs)
"""

from __future__ import annotations

import array
import ctypes
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import tkinter as tk
import uuid
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "config.json")
TRANSCRIBE = os.path.join(HERE, "transcribe.mjs")
LOG_PATH = os.path.join(HERE, "voice_hotkey.log")
HISTORY_PATH = os.path.join(HERE, "voice_hotkey.history.txt")
PID_PATH = os.path.join(HERE, "voice_hotkey.pid")
SAMPLE_RATE = 16000
CHANNELS = 1


def log(message: str) -> None:
    """Append one line to the tool's own log, rotating once it grows past 200 KB."""
    try:
        if os.path.getsize(LOG_PATH) > 200_000:
            os.replace(LOG_PATH, LOG_PATH + ".1")
    except OSError:
        pass
    try:
        with open(LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}\n")
    except OSError:
        pass


def remember(text: str) -> None:
    """Append one transcript to the on-disk history."""
    try:
        with open(HISTORY_PATH, "a", encoding="utf-8") as handle:
            handle.write(f"--- {time.strftime('%Y-%m-%d %H:%M:%S')}\n{text}\n")
    except OSError:
        pass


DEFAULT_CONFIG = {
    "hotkey": "f9",
    "device": None,
    "maxSeconds": 600,
    "autoPaste": True,
    "overlay": True,
}


def load_config() -> dict:
    config = dict(DEFAULT_CONFIG)
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8-sig") as handle:
            config.update(json.load(handle))
    except Exception:
        pass
    return config


# --------------------------------------------------------------------------- #
# Windows glue
# --------------------------------------------------------------------------- #

VK_CONTROL = 0x11
VK_MENU = 0x12
VK_V = 0x56
KEYEVENTF_KEYUP = 0x0002


def foreground_window() -> int:
    try:
        return int(ctypes.windll.user32.GetForegroundWindow())
    except Exception:
        return 0


def window_title(hwnd: int) -> str:
    try:
        buffer = ctypes.create_unicode_buffer(256)
        ctypes.windll.user32.GetWindowTextW(hwnd, buffer, 256)
        return buffer.value
    except Exception:
        return ""


GWL_EXSTYLE = -20
WS_EX_NOACTIVATE = 0x08000000
WS_EX_TOOLWINDOW = 0x00000080


def make_non_activating(window: tk.Toplevel) -> set[int]:
    """Keep the overlay from ever becoming the foreground window.

    Without WS_EX_NOACTIVATE a shown Toplevel takes focus, and the recorded
    "target window" becomes the overlay itself — every Ctrl+V lands nowhere.
    """
    handles: set[int] = set()
    try:
        window.update_idletasks()
        user32 = ctypes.windll.user32
        inner = int(window.winfo_id())
        outer = int(user32.GetParent(inner)) or inner
        for hwnd in (inner, outer):
            style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
            user32.SetWindowLongW(hwnd, GWL_EXSTYLE, style | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW)
            handles.add(hwnd)
    except Exception:
        pass
    return handles


def _key_down(vk: int) -> bool:
    try:
        return bool(ctypes.windll.user32.GetAsyncKeyState(vk) & 0x8000)
    except Exception:
        return False


def wait_modifiers_up(timeout: float = 1.5) -> bool:
    """Wait until the user has released Ctrl and Alt before injecting a paste.

    Sending Ctrl+V while the user's fingers still hold Alt (from a Ctrl+Alt+X
    chord) makes the system see Alt+Ctrl+V instead of Ctrl+V — the paste is
    swallowed. Wait the chord out first.
    """
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not _key_down(VK_CONTROL) and not _key_down(VK_MENU):
            return True
        time.sleep(0.02)
    return False


def send_ctrl_v() -> None:
    """Paste into whatever window currently has focus."""
    wait_modifiers_up()
    user32 = ctypes.windll.user32
    user32.keybd_event(VK_CONTROL, 0, 0, 0)
    user32.keybd_event(VK_V, 0, 0, 0)
    time.sleep(0.03)
    user32.keybd_event(VK_V, 0, KEYEVENTF_KEYUP, 0)
    user32.keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, 0)


def set_clipboard(text: str) -> None:
    try:
        import pyperclip

        pyperclip.copy(text)
    except Exception as error:
        log(f"clipboard write failed: {error}")


def get_clipboard() -> str | None:
    try:
        import pyperclip

        return pyperclip.paste()
    except Exception:
        return None


def join_text(parts: list[str]) -> str:
    """Join separate dictations one per line: predictable, easy to edit."""
    return "\n".join(part.strip() for part in parts if part and part.strip())


def find_node() -> str:
    found = shutil.which("node")
    if found:
        return found
    for candidate in (
        r"C:\Program Files\nodejs\node.exe",
        r"C:\Program Files (x86)\nodejs\node.exe",
    ):
        if os.path.isfile(candidate):
            return candidate
    raise RuntimeError("找不到 node.exe，请确认 Node.js 已安装")


# --------------------------------------------------------------------------- #
# Overlay
# --------------------------------------------------------------------------- #


class Overlay:
    """Small always-on-top status pill in the bottom-right corner."""

    BG = "#111318"
    FG = "#f5f7fa"

    def __init__(self, root: tk.Tk, config: dict | None = None) -> None:
        self.root = root
        self.config = config or {}
        self.window = tk.Toplevel(root)
        self.window.overrideredirect(True)
        self.window.attributes("-topmost", True)
        self.window.attributes("-alpha", 0.94)
        self.window.configure(bg=self.BG)

        self.label = tk.Label(
            self.window,
            text="",
            fg=self.FG,
            bg=self.BG,
            font=("Microsoft YaHei UI", 11),
            padx=16,
            pady=9,
        )
        self.label.pack()
        self.hwnds = make_non_activating(self.window)
        self.window.withdraw()
        self._hide_at: float | None = None

    def show(self, text: str, colour: str = "#4ade80", auto_hide: float | None = None,
             compact: bool = False) -> None:
        # Two sizes, because the pill has two jobs. While recording it has to be readable
        # from across the screen; while idle it only has to prove the tool is alive, so it
        # shrinks, dims, and tucks into the very corner instead of floating in the way.
        self.label.configure(
            text=text,
            fg=colour,
            font=("Microsoft YaHei UI", 8 if compact else 11),
            padx=7 if compact else 16,
            pady=3 if compact else 9,
        )
        self.window.attributes("-alpha", 0.45 if compact else 0.94)
        self.window.update_idletasks()
        width = self.window.winfo_width()
        height = self.window.winfo_height()
        screen_w = self.window.winfo_screenwidth()
        screen_h = self.window.winfo_screenheight()
        margin_x, margin_y = (6, 8) if compact else (32, 96)
        corner = str(self.config.get("overlayCorner", "br")).lower()
        x = margin_x if corner.endswith("l") else screen_w - width - margin_x
        y = margin_y if corner.startswith("t") else screen_h - height - margin_y
        self.window.geometry(f"+{x}+{y}")
        self.window.deiconify()
        self.window.lift()
        self._hide_at = time.time() + auto_hide if auto_hide else None

    # Idle is a STATE, not the absence of one. The pill used to vanish whenever nothing was
    # happening, so "running and waiting for F9" and "not running at all" looked identical —
    # which is how a live instance got mistaken for a dead one and the launcher's silent
    # "already running" exit looked like a broken launcher.
    IDLE_TEXT = "● F9"
    IDLE_FG = "#6b7280"

    def idle(self) -> None:
        self.show(self.IDLE_TEXT, self.IDLE_FG, compact=True)

    def tick(self) -> None:
        if self._hide_at is not None and time.time() >= self._hide_at:
            self._hide_at = None
            self.idle()

    def hide(self) -> None:
        self._hide_at = None
        self.idle()


# --------------------------------------------------------------------------- #
# App
# --------------------------------------------------------------------------- #


class DictationApp:
    def __init__(self, root: tk.Tk, config: dict) -> None:
        self.root = root
        self.config = config
        self.overlay = Overlay(root, config) if config.get("overlay", True) else None
        # Show it immediately, not on the first recording: the pill IS the on/off light.
        if self.overlay:
            self.overlay.idle()
        self.events: "queue.Queue[tuple[str, object]]" = queue.Queue()

        self.stream = None
        self.started_at = 0.0
        # Most recent foreground window that is not one of our own overlays.
        self.last_external = 0

        # One recording in flight: the node worker it streams into, the audio
        # queue feeding it, and a copy of the PCM kept only so a failed
        # recognition can still be written to disk instead of lost.
        self.session: dict | None = None
        self.partial = ""
        self.lock = threading.Lock()

        # Transcripts that could not be pasted (focus moved) wait here as one
        # growing clipboard payload.
        self.backlog: list[str] = []
        self.clip_lock = threading.Lock()
        self.last_clip: str | None = None

        import keyboard

        self.keyboard = keyboard
        hotkey = str(config.get("hotkey") or "f9").lower()
        keyboard.add_hotkey(hotkey, self.toggle)
        keyboard.add_hotkey("esc", self.cancel)
        keyboard.add_hotkey("ctrl+alt+x", self.request_insert)
        log(f"started, hotkey={hotkey}, autoPaste={config.get('autoPaste')}, insert=ctrl+alt+x")

        self.root.after(40, self.poll)

    # -- hotkey handlers (hook thread; only enqueue) ------------------------ #

    def toggle(self) -> None:
        self.events.put(("toggle", None))

    def cancel(self) -> None:
        self.events.put(("cancel", None))

    def request_insert(self) -> None:
        self.events.put(("insert", None))

    # -- main-thread loop --------------------------------------------------- #

    def poll(self) -> None:
        try:
            self._poll_once()
        except Exception as error:  # never let one bad event kill the loop
            log(f"poll error (recovered): {error}")
        try:
            self.root.after(40, self.poll)
        except Exception:
            pass

    def _poll_once(self) -> None:
        try:
            while True:
                kind, payload = self.events.get_nowait()
                if kind == "toggle":
                    self.on_toggle()
                elif kind == "cancel":
                    self.on_cancel()
                elif kind == "partial":
                    self.partial = str(payload)
                elif kind == "transcribed":
                    self.on_transcribed(payload)  # type: ignore[arg-type]
                elif kind == "failed":
                    self.on_failed(str(payload))
                elif kind == "insert":
                    self.on_insert()
        except queue.Empty:
            pass

        if self.stream is not None:
            elapsed = time.time() - self.started_at
            if self.overlay is not None:
                # Show the tail of the running transcript, so you can see the
                # engine keeping up while you are still talking.
                tail = self.partial[-28:]
                suffix = f"   {tail}" if tail else ""
                self.overlay.show(f"● {int(elapsed // 60)}:{int(elapsed % 60):02d}{suffix}", "#f87171")
            if elapsed >= float(self.config.get("maxSeconds") or 600):
                self.finish_recording()
            current = foreground_window()
            if current and (self.overlay is None or current not in self.overlay.hwnds):
                self.last_external = current

        if self.overlay is not None:
            self.overlay.tick()

    def on_toggle(self) -> None:
        if self.stream is not None:
            self.finish_recording()
        else:
            self.start_recording()

    def on_cancel(self) -> None:
        if self.stream is None:
            return
        self.close_stream()
        session, self.session = self.session, None
        if session is not None:
            session["cancelled"] = True
            session["audio"].put(None)
            try:
                session["proc"].kill()
            except Exception:
                pass
        self.partial = ""
        if self.overlay is not None:
            self.overlay.show("已取消", "#94a3b8", auto_hide=1.0)

    def start_recording(self) -> None:
        import sounddevice as sd

        try:
            proc = subprocess.Popen(
                [find_node(), TRANSCRIBE],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                cwd=HERE,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except Exception as error:
            if self.overlay is not None:
                self.overlay.show(f"启动识别进程失败：{error}", "#f87171", auto_hide=4.0)
            return

        session = {
            "proc": proc,
            "audio": queue.Queue(),
            "chunks": [],
            "window": 0,
            "cancelled": False,
            "stderr": [],
        }

        # Drain stderr continuously. Reading it only after stdout hits EOF would
        # deadlock the worker as soon as it filled the pipe buffer.
        def drain_stderr() -> None:
            for line in proc.stderr:
                session["stderr"].append(line.decode("utf-8", "replace").rstrip())

        threading.Thread(target=drain_stderr, daemon=True).start()

        def callback(indata, _frames, _time_info, _status) -> None:
            # Runs on the audio thread: never block it on a pipe write.
            data = bytes(indata)
            session["chunks"].append(data)
            session["audio"].put(data)

        device = self.config.get("device")
        try:
            self.stream = sd.RawInputStream(
                samplerate=SAMPLE_RATE,
                channels=CHANNELS,
                dtype="int16",
                device=device,
                callback=callback,
            )
            self.stream.start()
        except Exception as error:
            self.stream = None
            try:
                proc.kill()
            except Exception:
                pass
            if self.overlay is not None:
                self.overlay.show(f"打不开麦克风：{error}", "#f87171", auto_hide=4.0)
            return

        self.session = session
        self.partial = ""
        self.started_at = time.time()
        threading.Thread(target=self.feed_loop, args=(session,), daemon=True).start()
        threading.Thread(target=self.read_loop, args=(session,), daemon=True).start()
        log(f"recording started, engine={self.config.get('engine', 'doubao')}")

    def feed_loop(self, session: dict) -> None:
        """Pump recorded audio into the worker until the recording ends."""
        proc = session["proc"]
        while True:
            data = session["audio"].get()
            if data is None:
                break
            try:
                proc.stdin.write(data)
                proc.stdin.flush()
            except Exception:
                break  # the worker died; read_loop reports why
        try:
            proc.stdin.close()
        except Exception:
            pass

    def read_loop(self, session: dict) -> None:
        """Turn the worker's NDJSON into app events."""
        proc = session["proc"]
        final_seen = False
        for raw in proc.stdout:
            try:
                message = json.loads(raw.decode("utf-8", "replace").strip() or "{}")
            except ValueError:
                continue
            kind = message.get("t")
            if kind == "partial":
                self.events.put(("partial", message.get("text", "")))
            elif kind == "final":
                final_seen = True
                self.events.put(("transcribed", (message.get("text", ""), session["window"])))
            elif kind == "error":
                final_seen = True
                self.events.put(("failed", self.keep_audio(session, message.get("message", "识别失败"))))
        proc.wait()
        if not final_seen and not session["cancelled"]:
            detail = "\n".join(session["stderr"]).strip()
            self.events.put(("failed", self.keep_audio(session, detail or "识别进程异常退出")))

    def keep_audio(self, session: dict, reason: str) -> str:
        """Write the recording to disk so a failed recognition is not a lost thought."""
        pcm = b"".join(session["chunks"])
        if len(pcm) < SAMPLE_RATE // 2:
            return reason
        path = os.path.join(tempfile.gettempdir(), f"dsh-dictation-{uuid.uuid4().hex}.wav")
        try:
            with wave.open(path, "wb") as handle:
                handle.setnchannels(CHANNELS)
                handle.setsampwidth(2)
                handle.setframerate(SAMPLE_RATE)
                handle.writeframes(pcm)
        except OSError:
            return reason
        log(f"kept audio at {path}")
        return f"{reason}（录音已保留：{path}）"

    def close_stream(self) -> None:
        stream, self.stream = self.stream, None
        if stream is None:
            return
        try:
            stream.stop()
            stream.close()
        except Exception:
            pass

    def finish_recording(self) -> None:
        if self.stream is None:
            return
        self.close_stream()
        session, self.session = self.session, None
        if session is None:
            return

        seconds = sum(len(chunk) for chunk in session["chunks"]) / (SAMPLE_RATE * 2)
        session["window"] = self.last_external or foreground_window()
        # Closing the queue closes the worker's stdin, which is how the engine
        # is told the utterance is over.
        session["audio"].put(None)

        if seconds < 0.5:
            session["cancelled"] = True
            try:
                session["proc"].kill()
            except Exception:
                pass
            if self.overlay is not None:
                self.overlay.show("太短了，没录到内容", "#fbbf24", auto_hide=1.5)
            return

        log(f"stopped {seconds:.1f}s, target={session['window']} ({window_title(session['window'])})")
        if self.overlay is not None:
            self.overlay.show(f"收尾中…  {self.partial[-24:]}", "#60a5fa")

    # -- delivery ----------------------------------------------------------- #

    def on_transcribed(self, payload) -> None:
        text, origin = payload
        if not text:
            log("transcribed: empty (no speech)")
            if self.overlay is not None:
                self.overlay.show("没听清，再试一次", "#fbbf24", auto_hide=1.8)
            return

        remember(text)

        same_window = origin == 0 or foreground_window() == origin
        auto = bool(self.config.get("autoPaste", True)) and same_window
        # Log the branch actually taken. This used to report the window test
        # only, so a run with autoPaste off still logged "-> paste".
        log(f"deliver: origin={origin} ({window_title(origin)}) now={foreground_window()} ({window_title(foreground_window())}) -> {'paste' if auto else 'clipboard'}")

        if auto:
            # Reached the cursor: clear the batch; the clipboard keeps just this
            # text so a silent miss can still be recovered with a plain Ctrl+V.
            with self.clip_lock:
                self.backlog.clear()
                set_clipboard(text)
                self.last_clip = text
            threading.Thread(target=self.deliver_paste, args=(text,), daemon=True).start()
            message, colour = "✓ 已插入", "#4ade80"
        else:
            depth = self.append_backlog(text)
            message, colour = f"✓ 已在剪贴板（{depth} 段）按 Ctrl+V", "#38bdf8"

        if self.overlay is not None:
            self.overlay.show(message, colour, auto_hide=2.6)

    def append_backlog(self, text: str) -> int:
        """Add one undelivered transcript and publish the whole batch."""
        with self.clip_lock:
            current = get_clipboard()
            if self.last_clip is not None and current != self.last_clip:
                self.backlog.clear()  # you copied something else meanwhile
            self.backlog.append(text)
            combined = join_text(self.backlog)
            set_clipboard(combined)
            self.last_clip = combined
            return len(self.backlog)

    def deliver_paste(self, text: str) -> None:
        with self.clip_lock:
            set_clipboard(text)
            self.last_clip = text
        send_ctrl_v()
        log(f"pasted {len(text)} chars")

    def on_insert(self) -> None:
        """Manual insert: paste the whole batch at the cursor, then clear it."""
        with self.clip_lock:
            if not self.backlog:
                text = ""
            else:
                text = join_text(self.backlog)
                set_clipboard(text)
                self.last_clip = text
                self.backlog.clear()
        if not text:
            if self.overlay is not None:
                self.overlay.show("批次是空的", "#94a3b8", auto_hide=1.6)
            return
        send_ctrl_v()
        log(f"inserted {len(text)} chars, batch cleared")
        if self.overlay is not None:
            self.overlay.show("✓ 已插入（批次已清空）", "#4ade80", auto_hide=1.8)

    def on_failed(self, message: str) -> None:
        log(f"failed: {message}")
        if self.overlay is not None:
            self.overlay.show(f"✗ {message}", "#f87171", auto_hide=5.0)


# --------------------------------------------------------------------------- #
# Single instance
# --------------------------------------------------------------------------- #


def is_pid_alive(pid: int) -> bool:
    try:
        handle = ctypes.windll.kernel32.OpenProcess(0x1000, False, pid)
        if not handle:
            return False
        ctypes.windll.kernel32.CloseHandle(handle)
        return True
    except Exception:
        return False


def acquire_single_instance() -> bool:
    try:
        if os.path.exists(PID_PATH):
            with open(PID_PATH) as handle:
                old_pid = int(handle.read().strip() or "0")
            if old_pid and old_pid != os.getpid() and is_pid_alive(old_pid):
                return False
        with open(PID_PATH, "w") as handle:
            handle.write(str(os.getpid()))
        return True
    except Exception:
        return True


# --------------------------------------------------------------------------- #
# Entry points
# --------------------------------------------------------------------------- #


def list_devices(config: dict) -> int:
    """Show which inputs actually carry audio, at the format the recorder uses.

    Worth a command of its own: a virtual or disconnected input returns digital silence,
    the engine answers "no speech", and the overlay says 没听清 — which reads as a
    recognition failure, not a device failure. This machine's default input was a UU
    virtual device recording exact zeros while a real mic sat at index 2.
    """
    import sounddevice as sd

    print(f"录音格式 {SAMPLE_RATE} Hz / {CHANNELS}ch / int16。config.json 里 device = {config.get('device')!r}\n")
    for index, info in enumerate(sd.query_devices()):
        if info["max_input_channels"] < 1:
            continue
        try:
            with sd.RawInputStream(samplerate=SAMPLE_RATE, channels=CHANNELS, dtype="int16", device=index) as stream:
                time.sleep(0.4)
                data, _overflow = stream.read(SAMPLE_RATE // 2)
        except Exception as exc:  # unsupported rate, exclusive mode, phantom entry
            print(f"  [{index:2}] 打不开 — {str(exc).splitlines()[0][:52]}  {info['name'][:34]}")
            continue
        samples = array.array("h", bytes(data))
        peak = max((abs(v) for v in samples), default=0)
        # Not `peak == 0`: the dead virtual device on this machine reads 1, a single LSB of
        # dither, which a stricter test would have reported as a working mic. A real mic's
        # idle noise floor sits two orders of magnitude above that (122 measured on FrontMic).
        mark = f"静音 ✗ peak={peak}" if peak < 16 else f"有信号 ✓ peak={peak}"
        print(f"  [{index:2}] {mark:<22} {info['name'][:40]}")
    print("\n挑一个「有信号」的,把它的序号写进 config.json 的 device。全是静音就先去系统声音设置里确认麦克风没被静音或禁用。")
    return 0


def record_clip(config: dict, seconds: float, path: str) -> int:
    """Record a fixed sample for bench.mjs to replay through every engine."""
    import sounddevice as sd

    print(f"录音 {seconds:g} 秒…", flush=True)
    frames = []
    with sd.RawInputStream(samplerate=SAMPLE_RATE, channels=CHANNELS, dtype="int16", device=config.get("device")) as stream:
        deadline = time.time() + seconds
        while time.time() < deadline:
            data, _overflow = stream.read(1024)
            frames.append(bytes(data))
    pcm = b"".join(frames)

    with wave.open(path, "wb") as handle:
        handle.setnchannels(CHANNELS)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(pcm)
    print(f"已保存 {len(pcm) / (SAMPLE_RATE * 2):.2f}s -> {path}")
    print(f"现在跑: node bench.mjs {path}")
    return 0


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    def excepthook(exc_type, exc, tb):
        log(f"UNCAUGHT {exc_type.__name__}: {exc}")

    sys.excepthook = excepthook
    threading.excepthook = lambda args: log(f"THREAD UNCAUGHT: {args.exc_type.__name__}: {args.exc_value}")

    config = load_config()
    if "--devices" in sys.argv:
        return list_devices(config)
    if "--record" in sys.argv:
        index = sys.argv.index("--record")
        rest = sys.argv[index + 1 :]
        if len(rest) < 2:
            print("用法: python voice_hotkey.py --record <秒数> <输出.wav>")
            return 2
        return record_clip(config, float(rest[0]), rest[1])

    if not acquire_single_instance():
        log("already running, exiting this launch")
        # Say so. Exiting silently here is indistinguishable from the launcher being broken:
        # you double-click, nothing happens, and you conclude the tool is dead when in fact
        # a healthy instance is already listening on the hotkey.
        try:
            ctypes.windll.user32.MessageBoxW(
                0,
                f"语音输入已经在运行了，按 {config.get('hotkey', 'f9').upper()} 就能说话。\n\n"
                "右下角有一个「● 语音待命」的小标签，那就是它。\n"
                "想重启的话先运行「停止语音输入.bat」。",
                "语音输入",
                0x40,  # MB_ICONINFORMATION
            )
        except Exception:
            pass
        return 0

    root = tk.Tk()
    root.withdraw()
    DictationApp(root, config)
    root.mainloop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
