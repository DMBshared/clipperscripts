# Clipper operator guide

Details beyond the [README](../README.md), which covers setup, channels and everyday use.

## Start order
| # | File | Runs | Active |
|---|---|---|---|
| 1 | `clipper\start-clipper.bat` | Shorts editor, dashboard (`http://localhost:8787`) and low-disk alerts | always |
| 2 | `clipper\start-longform.bat` | Long-form editor, and clips from long videos | midnight–5 AM |
| 3 | `uploader\start-poster.bat` | The poster. **It uploads** | 9 AM–9 PM |

- Start them with the `.bat` files: they restart after a crash. Close a window to stop that app.
- Never run two posters at once.

## Which channel a recording belongs to
1. The channel named in a manual run.
2. The folder it's in: `Recordings\<channel>\` or `Recordings\<channel>-nocam\`.
3. The last `set-channel.bat` before it was recorded.
4. The first channel in `config.json`.

`node tools.js label list` shows the switches, and `node tools.js label undo` reverts the last label.

## Where things go
Everything finished is under `pcloud.root`, by default `~/Videos/Clipper Output`.

| Folder | What |
|---|---|
| `shorts\<channel>\<account>\upload-queue\` | Shorts waiting to post |
| `shorts\<channel>\_review\` | Held for you to approve or delete |
| `shorts\<channel>\_no-speech\` | No talking was found |
| `shorts\<channel>\_posted\` | Records of posted Shorts |
| `longform\<channel>\<account>\` | Long videos, ready or posted |
| `longform\<channel>\_review\` | Long videos that failed a check |

Small files beside each recording (`.srt`, `.txt`, `.words.json`, `.longform.json`, `.clips.json`) remember what was done. Delete a recording's `.longform.json` to edit it again, and its `.clips.json` to take clips from it again.

## Shorts from long videos
- The edit is split into parts of about 60 to 90 seconds, each ending at a pause or the end of a sentence.
- The model scores each part from 1 to 100 against the channel's `lookFor`. Parts that don't fit `about` are skipped, unless nothing in the video fits.
- Every part at `minScore` or more becomes a Short, and there are never fewer than `minClips`.
- `maxMinutes` uses the same scores to choose what stays in the long video.
- With `scoreTwice`, a part gets a second score for how well it stands alone, and the higher one counts. The defaults are then 5 clips, a score of 75 and at least 60 words.
- If the model is off, the recording waits and is tried again later.

## All commands
**In `clipper\`**
| Command | What |
|---|---|
| `node clipper.js run [clips or folder] <channel> [--post]` | Edit Shorts by hand. They go to `_review` unless you add `--post` |
| `node longform.js run [videos or folder] <channel> [--post]` | The same for long recordings |
| `run.bat clipper\|longform [paths] <channel> [--post]` | The same as the two above; without paths, you paste a list |
| `run.bat now` | Edit long recordings now, outside the usual hours |
| `node tools.js check` | What's set up and what's missing |
| `node tools.js approve <channel\|all> --all` | Queue what's in `_review` |
| `node tools.js reroute <channel> "<clip name>" [--account <name>]` | Move a finished clip to another channel |
| `node tools.js reroute --dupes` | List recordings that made more than one clip |
| `node tools.js label <channel> "<from>" "<to>"` | Change the channel of everything recorded in a time window |
| `node tools.js reserves` | What's queued, held and waiting |
| `qc.bat reprocess "<video>"` | Edit one long recording again |
| `qc.bat sweep` / `qc.bat digest` | Move held clips to `_review` / send the summary of held clips, now |
| `node qc.js posted` | List what would be deleted after posting. Deletes nothing |
| `node titles.js ledger stats` | How many titles have been used |

**In `uploader\`**
| Command | What |
|---|---|
| `node tools.js auth-youtube "<account>"` | Log a YouTube channel in |
| `node tools.js yt-check` | Check every login |
| `node tools.js social-dryrun [days]` | Simulate the posting schedule. Posts nothing |

## Start at login
Use Task Scheduler with an "At log on" trigger and a 2-minute delay, so cloud drives are ready. Run `set-channel.bat` once first: with several channels and none set, the Shorts editor asks which one to use and waits. Add the poster last.
