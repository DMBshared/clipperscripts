# whisper_service.py - ONE shared, long-lived faster-whisper process for the clipper AND longform.
#
# Why: loading large-v2 takes a while; the old path reloaded it for every clip. This service
# loads the model on the first request, keeps it in memory, and runs transcriptions ONE AT A
# TIME (both pipelines queue behind each other). After `idle_seconds` with nothing to do it
# exits completely, freeing all memory; whisper.js starts it again on the next clip.
#
# Started automatically by whisper.js (you never run this by hand):
#   python whisper_service.py <port> <idle_seconds>
# Only listens on 127.0.0.1. Log: logs\whisper-service.log.
import sys, json, time, threading, traceback
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8788
IDLE = float(sys.argv[2]) if len(sys.argv) > 2 else 600.0

_model = None
_model_key = None
_work_lock = threading.Lock()      # one CPU transcription at a time
_npu_lock = threading.Lock()       # one NPU transcription at a time (runs alongside a CPU job)
_state_lock = threading.Lock()
_busy = 0
_last = time.time()


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), "[whisper-service]", msg, flush=True)


def get_model(size, device):
    global _model, _model_key
    if _model_key != (size, device):
        from faster_whisper import WhisperModel
        compute = "int8" if device in ("cpu", "auto") else "float16"
        log(f"loading {size} on {device} ({compute})...")
        t = time.time()
        _model = WhisperModel(size, device=device, compute_type=compute)
        _model_key = (size, device)
        log(f"model loaded in {time.time() - t:.1f}s")
    return _model


def fmt(t):
    h = int(t // 3600); mn = int((t % 3600) // 60); s = int(t % 60); ms = int((t - int(t)) * 1000)
    return f"{h:02}:{mn:02}:{s:02},{ms:03}"


# Same transcription + cue building as the old one-shot script in whisper.js.
def transcribe(a):
    m = get_model(a["model"], a["device"])
    segs, _ = m.transcribe(a["clip"], language=a.get("language") or None,   # None = auto-detect
                           beam_size=5, initial_prompt=a["prompt"], word_timestamps=True,
                           vad_filter=True, vad_parameters=dict(threshold=float(a["vadThreshold"])),
                           condition_on_previous_text=False, hallucination_silence_threshold=2.0)
    words, seg_texts = [], []
    for seg in segs:
        seg_texts.append(seg.text.strip())
        if seg.words:
            for w in seg.words:
                txt = w.word.strip()
                if txt:
                    words.append((w.start, w.end, txt))
    return write_outputs(a, words, seg_texts)


# words.json + cue .srt + .txt, shared by the CPU and NPU backends.
def write_outputs(a, words, seg_texts):
    with open(a["words"], "w", encoding="utf-8") as f:
        json.dump([[round(s, 3), round(e, 3), t] for (s, e, t) in words], f)
    max_words, max_dur = int(a["maxWords"]), float(a["maxDur"])
    cues, buf = [], []
    for start, end, txt in words:
        if buf:
            gap = start - buf[-1][1]
            span = end - buf[0][0]
            if len(buf) >= max_words or span > max_dur or gap > 0.6:
                cues.append(buf)
                buf = []
        buf.append((start, end, txt))
    if buf:
        cues.append(buf)
    with open(a["srt"], "w", encoding="utf-8") as f:
        for i, cue in enumerate(cues, 1):
            text = " ".join(w[2] for w in cue)
            f.write(f"{i}\n{fmt(cue[0][0])} --> {fmt(cue[-1][1])}\n{text}\n\n")
    with open(a["txt"], "w", encoding="utf-8") as f:
        f.write(" ".join(seg_texts))
    return {"cues": len(cues), "words": len(words)}


# ── NPU backend (clips) ─────────────────────────────────────────────────────────
# whisper.cpp's whisper-server with the AMD NPU encoder (large-v3-turbo) and DTW token timing.
# Started on the first NPU job, kept warm, stopped when this service idles out. Word timing:
# a word's END = DTW time of its last alphanumeric token (matched CPU large-v2 word ends within
# ~0.04 s median in testing); START = max(previous word end, end - length-based cap).
# Words outside VAD speech (same silero VAD + threshold as the CPU path) are dropped so the
# model can't caption silence/game noise. Any NPU failure falls back to the CPU model.
import os, re, subprocess, tempfile, urllib.request, uuid

_npu_proc = None
_NPU_PIDFILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "state", "npu-server.pid")


def _npu_alive(port):
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=2)
        return True
    except Exception:
        return False


def _kill_stale_npu():
    try:
        pid = int(open(_NPU_PIDFILE).read().strip())
        subprocess.run(["taskkill", "/F", "/PID", str(pid)], capture_output=True)
        log(f"killed stale NPU server pid {pid}")
    except Exception:
        pass
    try:
        os.remove(_NPU_PIDFILE)
    except Exception:
        pass


def npu_start(cfg):
    global _npu_proc
    port = int(cfg.get("port", 8790))
    if _npu_proc and _npu_proc.poll() is None and _npu_alive(port):
        return port
    _kill_stale_npu()
    args = [cfg["server"], "-m", cfg["model"], "--host", "127.0.0.1", "--port", str(port),
            "-l", "en", "-bs", str(cfg.get("beamSize", 5)), "-nfa", "--dtw", cfg.get("dtw", "large.v3.turbo")]
    log("starting NPU whisper-server...")
    os.makedirs(os.path.dirname(_NPU_PIDFILE), exist_ok=True)
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "logs", "whisper-npu.log"), "a") as logf:
        _npu_proc = subprocess.Popen(args, stdout=logf, stderr=logf,
                                     creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    with open(_NPU_PIDFILE, "w") as f:
        f.write(str(_npu_proc.pid))
    t = time.time()
    while time.time() - t < 90:
        if _npu_proc.poll() is not None:
            raise RuntimeError(f"NPU server exited (code {_npu_proc.returncode}); see logs\\whisper-npu.log")
        if _npu_alive(port):
            log(f"NPU server up in {time.time() - t:.1f}s")
            return port
        time.sleep(0.5)
    raise RuntimeError("NPU server did not come up within 90s")


def npu_stop():
    global _npu_proc
    if _npu_proc and _npu_proc.poll() is None:
        _npu_proc.terminate()
        try:
            _npu_proc.wait(10)
        except Exception:
            _npu_proc.kill()
        log("NPU server stopped")
    _npu_proc = None
    try:
        os.remove(_NPU_PIDFILE)
    except Exception:
        pass


def _post_inference(port, wav, prompt):
    boundary = uuid.uuid4().hex
    parts = []
    for k, v in (("response_format", "verbose_json"), ("temperature", "0.0"),
                 ("temperature_inc", "0.2"), ("prompt", prompt or "")):
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode("utf-8"))
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n'
                 f'Content-Type: audio/wav\r\n\r\n'.encode("utf-8") + open(wav, "rb").read() + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))
    req = urllib.request.Request(f"http://127.0.0.1:{port}/inference", data=b"".join(parts),
                                 headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=900) as r:
        return json.loads(r.read().decode("utf-8"))


_ALNUM = re.compile(r"[A-Za-z0-9]")


def npu_words(resp):
    # whisper.cpp "words" are tokens: a token without a leading space continues the previous word.
    groups = []
    for seg in resp.get("segments", []):
        for t in seg.get("words", []) or []:
            w = t.get("word", "")
            if w.startswith("[") or w.startswith("<|"):
                continue
            dtw = t.get("t_dtw", -1)
            ts = dtw / 100.0 if isinstance(dtw, (int, float)) and dtw >= 0 else None
            if w.startswith(" ") or not groups:
                groups.append({"text": w.strip(), "ends": []})
            else:
                groups[-1]["text"] += w
            if ts is not None and _ALNUM.search(w):
                groups[-1]["ends"].append(ts)
    out, prev_end = [], 0.0
    for g in groups:
        text = g["text"].replace('"', "").strip()
        if not text or not g["ends"] or not _ALNUM.search(text):
            continue
        end = max(g["ends"][-1], prev_end + 0.02)
        cap = min(1.0, 0.15 + 0.06 * len(text))
        start = max(prev_end, end - cap)
        out.append((round(start, 3), round(end, 3), text))
        prev_end = end
    return out


def vad_keep(words, wav, thr):
    from faster_whisper.audio import decode_audio
    from faster_whisper.vad import get_speech_timestamps, VadOptions
    audio = decode_audio(wav, sampling_rate=16000)
    spans = [(c["start"] / 16000.0, c["end"] / 16000.0)
             for c in get_speech_timestamps(audio, VadOptions(threshold=thr))]
    return [w for w in words if any(w[0] < e and w[1] > s for s, e in spans)]


def transcribe_npu(a):
    cfg = a["npu"]
    port = npu_start(cfg)
    fd, wav = tempfile.mkstemp(suffix=".wav", prefix="clipper_npu_")
    os.close(fd)
    try:
        r = subprocess.run([a["ffmpeg"], "-y", "-v", "error", "-i", a["clip"], "-vn", "-ac", "1",
                            "-ar", "16000", "-c:a", "pcm_s16le", wav], capture_output=True,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if r.returncode != 0:
            raise RuntimeError("ffmpeg audio extract failed: " + r.stderr.decode("utf-8", "ignore")[-300:])
        resp = _post_inference(port, wav, a.get("prompt"))
        raw = npu_words(resp)
        words = vad_keep(raw, wav, float(a["vadThreshold"]))
        if len(raw) != len(words):
            log(f"VAD dropped {len(raw) - len(words)} of {len(raw)} NPU words outside speech")
        seg_texts = [s.get("text", "").strip() for s in resp.get("segments", [])]
        return write_outputs(a, words, seg_texts)
    finally:
        try:
            os.remove(wav)
        except Exception:
            pass


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {"ok": True, "loaded": list(_model_key) if _model_key else None, "busy": _busy})
        else:
            self._send(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        global _busy, _last
        if self.path != "/transcribe":
            return self._send(404, {"ok": False, "error": "not found"})
        try:
            a = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        except Exception as e:
            return self._send(400, {"ok": False, "error": f"bad request: {e}"})
        with _state_lock:
            _busy += 1
        try:
            res = None
            if a.get("backend") == "npu" and a.get("npu"):
                with _npu_lock:
                    log(f"transcribing (NPU) {a.get('clip')}")
                    t = time.time()
                    try:
                        res = transcribe_npu(a)
                        res["backend"] = "npu"
                        log(f"done in {time.time() - t:.1f}s ({res['cues']} cues, NPU)")
                    except Exception:
                        log("NPU FAILED - falling back to CPU: " + traceback.format_exc())
                        npu_stop()
            if res is None:
                with _work_lock:
                    log(f"transcribing (CPU {a.get('model')}) {a.get('clip')}")
                    t = time.time()
                    res = transcribe(a)
                    res["backend"] = "cpu"
                    log(f"done in {time.time() - t:.1f}s ({res['cues']} cues)")
            self._send(200, {"ok": True, **res})
        except Exception as e:
            log("FAILED: " + traceback.format_exc())
            self._send(500, {"ok": False, "error": str(e)})
        finally:
            with _state_lock:
                _busy -= 1
                _last = time.time()


def idle_watch(server):
    while True:
        time.sleep(5)
        with _state_lock:
            idle = _busy == 0 and (time.time() - _last) > IDLE
        if idle:
            log(f"idle for {IDLE:.0f}s - exiting to free memory")
            npu_stop()
            server.shutdown()
            return


if __name__ == "__main__":
    try:
        server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        log(f"port {PORT} busy ({e}) - another instance is already running; exiting")
        sys.exit(0)
    threading.Thread(target=idle_watch, args=(server,), daemon=True).start()
    log(f"listening on 127.0.0.1:{PORT} (idle exit after {IDLE:.0f}s)")
    server.serve_forever()
    log("stopped")
