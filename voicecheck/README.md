# Voice check

Listens to a finished video and flags it if your **real voice** is heard. It's for people who publish with a voice changer and want a safety net for the day it was off.

It runs on your own PC, on the CPU. Audio never leaves it. No voice profile is included: you make your own.

## 1. Install
You need Windows, [Python 3.12](https://www.python.org/downloads/) and ffmpeg. In this folder:

```
py -3.12 -m venv venv
venv\Scripts\pip install -r requirements.txt
```

The first run downloads the speaker model ([speechbrain/spkrec-ecapa-voxceleb](https://huggingface.co/speechbrain/spkrec-ecapa-voxceleb)) into `_model\`. Warnings about `HF_TOKEN` and symlinks are harmless.

ffmpeg is taken from `--ffmpeg PATH`, the `FFMPEG` variable, `ffmpegPath` in `clipper\config.json`, or your PATH, in that order.

## 2. Record your real voice
Put the recordings in a `recordings\` folder here (git-ignored).

- **5 to 10 minutes of talking**, split over a few files and days if you can.
- **Voice changer off.** Only you: no other people, music or game audio.
- **Your usual microphone**, talking the way you do in your videos. Include some loud and excited parts.
- Keep a few other recordings aside for step 4.

## 3. Make your profile

```
venv\Scripts\python voice_profile.py enroll recordings
```

This writes `voice-profile.npz`. If it warns that the recordings don't agree, look for other voices or noise in them.

**Keep this file private.** It is a print of your voice. Never commit, upload or share it. Only enroll your own voice, or that of someone who has agreed to it.

## 4. Find your limits
Every voice and voice changer is different, so don't trust the default limits. Test with files you already know:

```
venv\Scripts\python voice_profile.py test --real my-real-voice --ok safe-videos
```

- `--real`: files with your real voice, not the ones from step 3.
- `--ok`: files that are fine to post, with your changed voice. Ten or more is best.

It scores each file, marks wrong results and suggests `hi` and `lo`. Run it again with `--hi` and `--lo` set to those numbers to confirm.

| Limit | Meaning | Default |
|---|---|---|
| `hi` | One 3-second window at or above this holds the video | 0.35 |
| `lo` | Two windows in a row at or above this hold it | 0.28 |

Lower limits catch more of your real voice and hold more good videos. If the two groups overlap, move your voice changer further from your own voice.

## 5. Check a video

```
venv\Scripts\python voicegate_check.py "video.mp4" --hi 0.35 --lo 0.28
```

It prints one line of JSON. `pass: false` means your voice was heard, and `hits` lists when (seconds) and how strongly. If the check can't run you get `ok: false`, never a pass.

## 6. Use it with the poster
The poster in `uploader\` finds this folder by itself. In `uploader\config.json` → `voiceGate`, put in your limits (`hi`, `lo`), set `enabled` to `true` and restart the poster.

**It is off until you do this.** Once it's on, a video that hasn't been checked never posts, and neither does anything if `venv\` or `voice-profile.npz` is missing.

## Limits
- It's a safety net, not a guarantee. Very short, quiet or shouted phrases, or your voice under loud music, can be missed.
- Make a new profile, or at least repeat step 4, when you change microphone or voice changer setting. Clips the poster already checked keep their old result unless `hi` or `lo` changes.
