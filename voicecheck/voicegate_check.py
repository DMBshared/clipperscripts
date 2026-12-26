"""Voice gate check: listens to ONE file for your real voice.

Scores the audio in 3 s windows against your voice profile (voice-profile.npz, made by voice_profile.py)
with the SpeechBrain ECAPA speaker model on the CPU. Two passes over the same audio:
  pass A: windows every 1 s from 0.0 s      pass B: windows every 1 s from 0.5 s
so a phrase split across two windows in one pass sits whole inside a window of the other.
A pass FAILS (real voice heard) if any window >= --hi, or 2+ windows in a row >= --lo.
The file passes only if BOTH passes pass. Never changes the file.

Prints ONE JSON line: {"ok":true,"pass":bool,"max":..,"run":..,"passes":{..},"hits":[[sec,score],..],..}
or {"ok":false,"error":".."} (exit 2). A file is never reported as passed when the check could not run.

usage: python voicegate_check.py FILE [--profile voice-profile.npz] [--hi 0.35] [--lo 0.28] [--threads 4]
                                      [--ffmpeg PATH] [--model-dir DIR]
"""
import argparse, json, os, shutil, subprocess, sys, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROFILE = HERE / 'voice-profile.npz'
MODEL_DIR = HERE / '_model'      # the speaker model is downloaded here on first use
HI, LO = 0.35, 0.28              # starting points: set your own with "voice_profile.py test"
SR = 16000                       # speaker-model sample rate
FR = 0.01                        # analysis frame (s)
WIN, HOP = 3.0, 1.0              # window length / step (s); a profile only works with the WIN it was made with
MIN_SPEECH = 0.35                # share of a window that must be speech


def find_ffmpeg(given=None):
    """--ffmpeg, else the FFMPEG variable, else ffmpegPath in ../clipper/config.json, else ffmpeg on PATH."""
    options = [given, os.environ.get('FFMPEG')]
    try:
        options.append(json.loads((HERE.parent / 'clipper' / 'config.json').read_text(encoding='utf-8-sig')).get('ffmpegPath'))
    except Exception:
        pass
    for o in options + ['ffmpeg']:
        found = o and shutil.which(str(o))
        if found:
            return found
    raise RuntimeError('ffmpeg not found: install it, or pass --ffmpeg PATH')


def read_audio(path, ffmpeg):
    """Any audio or video file -> mono 16 kHz samples."""
    import numpy as np
    r = subprocess.run([ffmpeg, '-v', 'error', '-nostdin', '-i', str(path), '-vn', '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-'],
                       capture_output=True)
    if r.returncode:
        raise RuntimeError(r.stderr.decode(errors='replace')[-400:].strip())
    return np.frombuffer(r.stdout, np.float32).copy()


def speech_frames(x):
    """True for each 10 ms frame that is loud enough to be speech."""
    import numpy as np
    f = int(FR * SR)
    n = len(x) // f
    if n == 0:
        return np.zeros(0, bool)
    db = 20 * np.log10(np.sqrt(np.mean(x[:n * f].reshape(n, f) ** 2, axis=1)) + 1e-9)
    return db > max(np.percentile(db, 95) - 30, -55)


def window_starts(speech, offset):
    """Start frames of the windows that hold enough speech."""
    import numpy as np
    w, h, n = int(WIN / FR), int(HOP / FR), len(speech)
    if n == 0:
        return np.zeros(0, int)
    return np.array([s for s in range(offset, max(1, n - w + 1), h) if speech[s:s + w].mean() >= MIN_SPEECH], int)


def cut_windows(x, starts):
    """The windows as equal-length, level-matched chunks."""
    import numpy as np
    w, f, out = int(WIN * SR), int(FR * SR), []
    for s in starts:
        seg = x[s * f:s * f + w]
        if len(seg) < w:
            seg = np.pad(seg, (0, w - len(seg)))
        out.append(seg / (np.sqrt(np.mean(seg ** 2)) + 1e-6) * 0.1)
    return out


class Speaker:
    """Speaker embeddings (192 numbers per window, length 1)."""

    def __init__(self, model_dir=MODEL_DIR, threads=4):
        import torch
        import torch.distributed as dist
        if not hasattr(dist, 'ReduceOp'):  # some Windows GPU builds of torch lack this name; SpeechBrain imports it
            import enum

            class ReduceOp(enum.Enum):
                SUM = 0; AVG = 1; PRODUCT = 2; MIN = 3; MAX = 4
            dist.ReduceOp = ReduceOp
        from speechbrain.inference.speaker import EncoderClassifier
        from speechbrain.utils.fetching import LocalStrategy
        self.torch = torch
        torch.set_num_threads(threads)
        self.model = EncoderClassifier.from_hparams(source='speechbrain/spkrec-ecapa-voxceleb', savedir=str(model_dir),
                                                    run_opts={'device': 'cpu'}, local_strategy=LocalStrategy.COPY)

    def embed(self, segs, batch=32):
        import numpy as np
        out = []
        for i in range(0, len(segs), batch):
            b = self.torch.from_numpy(np.stack(segs[i:i + batch]).astype(np.float32))
            with self.torch.no_grad():
                out.append(self.model.encode_batch(b).squeeze(1).cpu().numpy())
        e = np.concatenate(out) if out else np.zeros((0, 192), np.float32)
        return e / (np.linalg.norm(e, axis=1, keepdims=True) + 1e-9)


def load_profile(path):
    import numpy as np
    if not Path(path).exists():
        raise RuntimeError(f'no voice profile at {path}: make one with voice_profile.py enroll')
    z = np.load(path, allow_pickle=False)
    if 'win' in z and abs(float(z['win']) - WIN) > 1e-6:
        raise RuntimeError(f'the profile was made with {float(z["win"])} s windows, this script uses {WIN} s: enroll again')
    return z['centroid'].astype(np.float32)


def longest_run(mask):
    best = cur = 0
    for v in mask:
        cur = cur + 1 if v else 0
        best = max(best, cur)
    return best


def check(x, speaker, centroid, hi=HI, lo=LO):
    """Both passes over one file's samples."""
    import numpy as np
    speech = speech_frames(x)
    passes, hits = {}, []
    for name, offset in (('A', 0), ('B', int(HOP / FR) // 2)):
        starts = window_starts(speech, offset)
        s = speaker.embed(cut_windows(x, starts)) @ centroid if len(starts) else np.zeros(0)
        peak, run = float(s.max()) if len(s) else 0.0, longest_run(s >= lo)
        passes[name] = {'pass': not (peak >= hi or run >= 2), 'max': round(peak, 3), 'run': int(run),
                        'windows': int(len(s)), 'n_ge_lo': int((s >= lo).sum())}
        hits += [[round(float(starts[i] * FR), 1), round(float(s[i]), 3)] for i in np.argsort(-s)[:8] if s[i] >= lo]
    return {'pass': all(p['pass'] for p in passes.values()),
            'max': max(p['max'] for p in passes.values()), 'run': max(p['run'] for p in passes.values()),
            'windows': sum(p['windows'] for p in passes.values()), 'passes': passes,
            'hits': sorted(sorted(hits, key=lambda h: -h[1])[:8]), 'dur': round(len(x) / SR, 1)}


def main():
    ap = argparse.ArgumentParser(description='Listen to one file for your real voice.')
    ap.add_argument('file')
    ap.add_argument('--profile', default=str(PROFILE))
    ap.add_argument('--hi', type=float, default=HI)
    ap.add_argument('--lo', type=float, default=LO)
    ap.add_argument('--threads', type=int, default=4)
    ap.add_argument('--ffmpeg')
    ap.add_argument('--model-dir', default=str(MODEL_DIR))
    a = ap.parse_args()
    t0 = time.time()
    try:
        centroid = load_profile(a.profile)
        x = read_audio(a.file, find_ffmpeg(a.ffmpeg))
        r = check(x, Speaker(a.model_dir, a.threads), centroid, a.hi, a.lo)
        print(json.dumps({'ok': True, **r, 'hi': a.hi, 'lo': a.lo, 'secs': round(time.time() - t0, 1)}), flush=True)
    except Exception as e:
        print(json.dumps({'ok': False, 'error': str(e)[:400], 'secs': round(time.time() - t0, 1)}), flush=True)
        sys.exit(2)


if __name__ == '__main__':
    main()
