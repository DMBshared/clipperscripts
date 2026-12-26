# Changelog

## 2026-12-23
- Channels are open-ended: one block per channel in `config.json`, any number, any topic. Each channel's `about` and `lookFor` steer titles and clip scoring, and every editing option works on every channel.
- `set-channel.bat <channel>` replaces the three fixed profile switches. `node tools.js check` lists what's missing in the setup.
- Runs on any PC: choose the video encoder, webcam position, thumbnail photos and output folder. None of them is required.
- New copies upload as private until changed, and the voice check is off until it's set up.
- `voicecheck/`: the voice check as a standalone folder, with scripts and a guide to make and test your own voice profile. The poster uses it by default and does not start checking until a profile exists.
- Failed checks go to `_review` (video, thumbnail and sidecar) and are never auto-released. The poster moves anything left in `QC-hold` there at start and every 15 minutes. `qc.bat sweep` replaces `qc.bat requeue`.
- A clip whose uploads all failed stays in its queue and is retried the next day. A clip with no YouTube token also stays in its queue.
- `uploader/voice-approved.json` (optional, git-ignored): files allowed to post after failing the voice check, matched by source name and exact size.
- Dashboard: recently posted shorts are read from their `.json` records, because the videos are deleted after posting.
- All settings, keys and notes are placeholders or generic.

## 2026-12-16
- Music shorts are scored as educational and as clippable; the higher score counts. Every block at 75+ with at least 60 words, never fewer than 5 per VOD.

## 2026-12-15
- TikTok (Buffer) and Instagram (Zernio) posting added, dry run by default.
- Shorts must be longer than 8 s. Clips cut from scored blocks keep the whole block.
- A posted clip and its source are deleted only once every platform it is meant for has it, with no errors.
- Long-form window is midnight to 5 AM; no new VOD starts after it ends.

## 2026-12-14
- Shorts are cut from long VODs, using the same scored blocks as the long-form edit.
- Voice gate: the poster listens to every clip, in two passes, before it posts.
- "kill" is softened to "kl" in titles, file names and thumbnail text.
