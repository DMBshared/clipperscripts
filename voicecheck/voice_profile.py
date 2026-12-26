"""Make and test your own voice profile for voicegate_check.py.

  python voice_profile.py enroll RECORDINGS...            your real voice only -> voice-profile.npz
  python voice_profile.py test --real R... --ok K...      score known files and suggest --hi / --lo

RECORDINGS, R and K are audio or video files, or folders of them.
  --real  files where your real voice IS heard (not the ones you enrolled with)
  --ok    files that may post: your changed voice, other people, game or music audio

The profile is a print of your voice: treat it like a password and never publish it (.npz is git-ignored).
Only enroll your own voice, or that of someone who has agreed to it.
"""
import argparse, sys
from pathlib import Path

import numpy as np

import voicegate_check as vg

EXT = {'.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.mp4', '.mkv', '.mov', '.webm', '.m4v', '.ts', '.flv'}


def files_in(paths):
    out = []
    for p in map(Path, paths):
        if p.is_dir():
            out += sorted(f for f in p.rglob('*') if f.suffix.lower() in EXT)
        elif p.exists():
            out.append(p)
        else:
            sys.exit(f'not found: {p}')
    if not out:
        sys.exit('no audio or video files found')
    return out


def enroll(a):
    out = Path(a.profile)
    if out.exists() and not a.force:
        sys.exit(f'{out} already exists: add --force to replace it')
    ffmpeg, speaker, parts = vg.find_ffmpeg(a.ffmpeg), vg.Speaker(a.model_dir, a.threads), []
    for f in files_in(a.files):
        x = vg.read_audio(f, ffmpeg)
        starts = vg.window_starts(vg.speech_frames(x), 0)
        parts.append(speaker.embed(vg.cut_windows(x, starts)))
        print(f'{f.name}: {len(starts)} speech windows', flush=True)
    e = np.concatenate(parts)
    if len(e) < 60:
        sys.exit(f'only {len(e)} speech windows (about a second each): record more, 60 is the minimum and 300+ is better')

    def mean_of(v):
        c = v.mean(0)
        return c / (np.linalg.norm(c) + 1e-9)
    s = e @ mean_of(e)
    centroid = mean_of(e[s >= np.percentile(s, 10)]).astype(np.float32)   # drop the odd 10% (coughs, clicks)
    s = e @ centroid
    np.savez(out, centroid=centroid, win=vg.WIN)
    print(f'\nSaved {out} from {len(e)} windows. Match with itself: middle {np.median(s):.2f}, weakest 10% {np.percentile(s, 10):.2f}')
    if len(e) < 300:
        print('WARNING: a short sample. 5 minutes or more of talking makes a steadier profile.')
    if np.median(s) < 0.5:
        print('WARNING: the recordings do not agree well. Check for other voices, music or noise, then enroll again.')
    print('Next: voice_profile.py test')


def test(a):
    centroid = vg.load_profile(a.profile)
    ffmpeg, speaker, peaks, errors = vg.find_ffmpeg(a.ffmpeg), vg.Speaker(a.model_dir, a.threads), {'real': [], 'ok': []}, 0
    wrong = 0
    print(f'rule: any window >= {a.hi} or 2 in a row >= {a.lo}\n\nkind  result  peak   run  file')
    for kind in ('real', 'ok'):
        for f in files_in(getattr(a, kind)):
            try:
                r = vg.check(vg.read_audio(f, ffmpeg), speaker, centroid, a.hi, a.lo)
            except Exception as e:
                errors += 1
                print(f'{kind:5} ERROR   {f.name}: {e}')
                continue
            if not r['windows']:
                print(f'{kind:5} no talking found, left out  {f.name}')
                continue
            bad = r['pass'] == (kind == 'real')
            wrong += bad
            peaks[kind].append(r['max'])
            print(f'{kind:5} {"pass" if r["pass"] else "HELD":6}  {r["max"]:.3f}  {r["run"]:3}  {f.name}{"   <-- WRONG" if bad else ""}', flush=True)
    real, ok = peaks['real'], peaks['ok']
    print(f'\n{len(real)} real, {len(ok)} ok, {wrong} wrong, {errors} could not be read')
    if not real or not ok:
        sys.exit('need at least one readable file of each kind')
    low, high = min(real), max(ok)
    print(f'real voice peaks at {low:.2f} or more; ok files at {high:.2f} or less')
    if low - high < 0.05:
        print('Too close to separate safely. Use a voice changer setting further from your own voice, or enroll more and cleaner recordings.')
        return
    hi = high + (low - high) / 3        # nearer the ok files: a false hold costs less than a leak
    print(f'suggested: hi {hi:.2f}, lo {hi * 0.8:.2f}   (run test again with --hi and --lo to confirm)')


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument('--profile', default=str(vg.PROFILE))
    common.add_argument('--threads', type=int, default=4)
    common.add_argument('--ffmpeg')
    common.add_argument('--model-dir', default=str(vg.MODEL_DIR))
    sub = ap.add_subparsers(dest='cmd', required=True)
    p = sub.add_parser('enroll', parents=[common])
    p.add_argument('files', nargs='+')
    p.add_argument('--force', action='store_true', help='replace an existing profile')
    p.set_defaults(run=enroll)
    p = sub.add_parser('test', parents=[common])
    p.add_argument('--real', nargs='+', required=True)
    p.add_argument('--ok', nargs='+', required=True)
    p.add_argument('--hi', type=float, default=vg.HI)
    p.add_argument('--lo', type=float, default=vg.LO)
    p.set_defaults(run=test)
    a = ap.parse_args()
    a.run(a)


if __name__ == '__main__':
    main()
