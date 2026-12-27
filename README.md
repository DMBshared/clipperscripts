# Clipper

Turns long recordings into captioned Shorts and edited long-form videos, then posts them to YouTube on a schedule. Speech recognition, titles and clip picking run on your own PC.

**Use it for any kind of video, on as many channels as you like.** `channel-1` and `channel-2` in the settings are examples. Rename them, add a third or a twentieth, or keep just one. You tell each channel what it's about and what makes a good clip, in your own words.

## See it work

### Compared with Opus Clip

![Clipper compared with Opus Clip](<demo/Screenshots/07 Compared with Opus Clip.png>)

### Before and after

A raw replay goes in. A captioned vertical Short with a written title comes out.

![Before: the raw replay. After: the finished Short](<demo/Screenshots/02 Before and after.png>)

### One long video, several Shorts

![Three Shorts made from one long video](<demo/Screenshots/06 Three finished shorts.png>)

### Demo videos

- [Replay to Short](<demo/1 - Clipper (replay to short).mp4>)
- [Long-form edit](<demo/2 - Long-form edit.mp4>)
- [Long video to Shorts](<demo/3 - Long video to shorts.mp4>)

More screenshots are in the [demo folder](demo/README.md).

## What it does

```mermaid
flowchart LR
    R[Your recordings] --> S[Shorts editor<br/>trim, captions, title]
    R --> L[Long-form editor<br/>cut dead air, thumbnail]
    L -->|best moments| S
    S --> Q[(Queue)]
    L --> Q
    Q --> P[Poster<br/>daily schedule per channel]
    P --> YT[YouTube]
    P -.optional.-> SO[TikTok, Instagram]
```

- **Shorts:** makes a vertical video from each short recording, with captions, a title card and a written title.
- **Long-form:** cuts the dead air out of a long recording, writes a title and description, and turns its best moments into Shorts.
- **Posting:** spreads posts over the day and starts slowly on new channels. A title is never used twice.
- **You stay in control:** anything that fails a check waits in a `_review` folder until you approve or delete it.

## What you need

| | |
|---|---|
| **Windows 10 or 11** | The start files are `.bat` files |
| **[Node.js](https://nodejs.org) 22 or newer** | Runs the apps |
| **[Python](https://www.python.org/downloads/) 3.12** | Runs speech recognition |
| **[ffmpeg](https://www.gyan.dev/ffmpeg/builds/)** (full build) | Edits the video. It must be on your PATH, or you enter its location in step 4 |
| **A local AI model server** | Writes titles and picks clips. [Lemonade](https://lemonade-server.ai), [LM Studio](https://lmstudio.ai) and [Ollama](https://ollama.com) all work |
| **[OBS](https://obsproject.com)** or another recorder | Makes the recordings |
| **A Google account with a YouTube channel** | Only needed for posting |

A graphics card isn't required, but it makes rendering much faster.

## Setup

Do steps 1 to 6 to edit videos. Add step 7 to post them. Steps 8 to 10 are optional.

### 1. Download and install
Download this repo (or `git clone` it), open a terminal in its folder and run:

```
cd clipper
npm install
cd ..\uploader
npm install
cd ..
py -3.12 -m pip install faster-whisper
copy clipper\.env.example clipper\.env
```

### 2. Start your AI model
In your model server, download a chat model of about 8B (Qwen3 8B works well) and start the server. Note its address and the model's exact name for step 4.

| Server | Usual address |
|---|---|
| Lemonade | `http://localhost:13305/v1/chat/completions` |
| LM Studio | `http://localhost:1234/v1/chat/completions` |
| Ollama | `http://localhost:11434/v1/chat/completions` |

### 3. Make your folders
These are the defaults. `~` means your Windows user folder, so nothing needs your user name.

```
~/Videos/Recordings                  <- you record here
~/Videos/Recordings/channel-1        <- one folder per channel, same name as in the settings
~/Videos/Recordings/channel-2
~/Videos/Clips from long videos      <- filled by the long-form editor
~/Videos/Clipper Output              <- finished videos (made for you)
```

### 4. Fill in your settings
Open `clipper/config.json` in a text editor such as VS Code or Notepad.

1. **Your channels.** See [Your channels](#your-channels) below. This is the only part you have to write yourself.
2. **`titlegen.backends`:** put your address in `url` and your model's name in `model`. The second one is a backup; delete it if you only have one.
3. **`videoEncoder`:** `"nvidia"`, `"amd"` or `"intel"` to use your graphics card, or `"cpu"`.
4. **`whisper.pythonBin`:** the Python from step 1. `py -3.12 -c "import sys; print(sys.executable)"` prints its location. Write it with `/`, not `\`.
5. **`facecam`** (optional): if your webcam is always in the same spot, Shorts can show it large at the top. Give its position in a 1920x1080 recording, for example `{ "x": 0, "y": 240, "w": 640, "h": 360 }`. Leave it `null` if you don't use one.

Then let it check your work:

```
cd clipper
node tools.js check
```

Fix every line marked `FIX` and run it again until it says `Ready to start`. Lines marked `note` are optional.

### 5. Set up your recorder
In OBS, record as **MP4** (or turn on automatic remuxing to MP4) at 1920x1080, into your channel's folder. The editors go by the file name:

| You want | Name it | In OBS |
|---|---|---|
| A Short | `Replay 2026-01-31 18-30-00.mp4` | Turn on the **Replay Buffer** and press its hotkey after a good moment. This is its default name |
| A long-form video | `2026-01-31 18-30-00.mp4` | Record as normal. This is the default name |

### 6. Try it
Run one short recording by hand. Nothing is posted:

```
cd clipper
node clipper.js run "C:\path\to\Replay 2026-01-31 18-30-00.mp4" channel-1
```

The first run downloads the speech model (about 3 GB). Your Short appears in `~/Videos/Clipper Output/shorts/channel-1/_review`. For a long recording, use `longform.js` in place of `clipper.js`.

If you like the result, start the editors by double-clicking them:

| File | What it does |
|---|---|
| `clipper/start-clipper.bat` | Makes Shorts as recordings come in, and opens the dashboard at `http://localhost:8787` |
| `clipper/start-longform.bat` | Edits long recordings between midnight and 5 AM (change `longform.quietStart` and `quietEnd`) |

### 7. Connect YouTube
**Get your keys (once):**
1. In the [Google Cloud console](https://console.cloud.google.com), create a project and enable **YouTube Data API v3**.
2. Set up the OAuth consent screen: user type **External**, then **publish the app**. While it's in Testing, your logins stop working after 7 days.
3. Create an **OAuth client ID** of type **Web application**. Add `http://localhost:3456/callback` as an authorized redirect URI.
4. Copy the client ID and secret into `clipper/.env`.

**Log in each channel:**

```
cd uploader
node tools.js auth-youtube "Your Channel Name"
node tools.js yt-check
```

Use the same name as under `accounts`. In the browser, choose the matching YouTube channel. Google may warn that the app isn't verified; it's your own app, so you can continue.

**Start posting:** double-click `uploader/start-poster.bat`. Uploads are **private** at first. When you're happy with them, set `youtube.privacyStatus` to `"public"` in `uploader/config.json` and restart the poster.

### 8. Phone alerts (optional)
Create a bot with [@BotFather](https://t.me/BotFather) on Telegram, send it a message, and put its token and your chat ID in `clipper/.env`. Test it from `clipper/` with `node common.js notify --test`.

### 9. TikTok and Instagram (optional)
Clips can also go to TikTok through [Buffer](https://buffer.com) and to Instagram through [Zernio](https://zernio.com). Put the keys in `clipper/.env`. In `uploader/config.json`, turn on the service under `services`, then fill in an account under `social.accounts`: the channels it takes clips from, its `profileId`, and `"enabled": true`. It only logs what it would post until you set `social.dryRun` to `false`. Add as many accounts as you like.

### 10. Voice check (optional)
**If you use a voice changer, do this before you post anything.** It listens to every video and holds it if your real voice is heard. Follow [voicecheck/README.md](voicecheck/README.md). It is off until you turn it on.

## Your channels
Everything about a channel is in one block of `clipper/config.json`. Only `accounts` is required.

```json
"channels": {
  "channel-1": {
    "accounts": ["Your YouTube Channel Name"],
    "about": "restoring old furniture",
    "lookFor": "satisfying before and after moments, mistakes, useful tips",
    "description": {
      "mainHashtag": "#YourChannel",
      "hashtags": ["#restoration", "#diy", "#woodworking"],
      "lines": ["New projects every week."]
    },
    "youtube": { "categoryId": "26", "tags": ["restoration", "diy"] }
  }
}
```

**To add a channel,** copy a whole block, give it a new name, and put a comma between the blocks. Then make a recording folder with the same name. **To remove one,** delete its block. Names use lowercase letters, numbers and dashes: `channel-3`, `cooking` and `podcast-clips` all work.

| Setting | What it does |
|---|---|
| `accounts` | The YouTube channel or channels it posts to. With several, they take turns |
| `about` | What the channel is about. Titles follow it, and off-topic parts of long videos are skipped |
| `lookFor` | What makes a good moment for you. The AI scores every minute against it |
| `description` | `lines` (one is used when the AI can't write a description), `mainHashtag`, and `hashtags` (2 or 3 are picked each time) |
| `youtube` | [Category number](https://developers.google.com/youtube/v3/docs/videoCategories/list) (22 = People & Blogs, 24 = Entertainment, 26 = Howto & Style) and search tags |

**How Shorts are edited** (`shorts`):

| Setting | Default | What it does |
|---|---|---|
| `captions` | `true` | Burns in captions |
| `cutDeadAir` | `true` | Shortens long silences |
| `backgroundMusic` | `false` | Adds a random song from `music.dir`. Only use music you have the rights to |
| `muteSlurs` | `true` | Mutes slurs |
| `startAt` | `"firstSpeech"` | `"lastSpeech"` starts at the last thing said, for recordings you explain at the end |

**How long videos are edited** (`longform`):

| Setting | Default | What it does |
|---|---|---|
| `edit` | `"tight"` | `"tight"` cuts pauses and quiet parts. `"light"` cuts only real silence. `"full"` keeps nearly everything |
| `maxMinutes` | none | Keeps only the best parts, up to this length |
| `onTopicOnly` | `true` | Skips parts that don't fit `about` |
| `creditOriginal` | `false` | For reaction videos: finds the YouTube video on screen, and names and links it |
| `clips` | 80 / 3 | Shorts taken from the video: `minScore`, `minClips`, or `"enabled": false`. `"scoreTwice": true` also scores each part on how well it stands alone |

An account can have its own settings: `{ "name": "Second Channel", "dailyMax": 2, "highlightReel": true }`. `highlightReel` posts a reel of up to 14.5 minutes instead of the full video, for accounts that can't upload longer ones yet.

## Everyday use
**Which channel does a recording belong to?** The folder it's in decides. For recordings outside a channel folder, run `set-channel.bat channel-2` before you record.

**Webcam off?** Record into `channel-1-nocam` to skip zooms on your face.

| Do this | Run this in `clipper/` |
|---|---|
| See what's set up and missing | `node tools.js check` |
| Approve everything in `_review` | `node tools.js approve channel-1 --all` |
| Move a finished clip to another channel | `node tools.js reroute channel-2 "clip name"` |
| Fix the channel of past recordings | `node tools.js label channel-2 "2026-01-31 18:00" "2026-01-31 20:00"` |
| See how many days of posts are left | `node tools.js reserves` |
| Edit long recordings now, not tonight | `run.bat now` (with `start-longform.bat` running) |

More commands and details are in [docs/OPERATING.md](docs/OPERATING.md).

## Settings worth knowing

| Setting | File | What it does |
|---|---|---|
| `scheduler` | `clipper/config.json` | Posting hours, posts per day, and how slowly new channels start |
| `pruneAfterPost` | `clipper/config.json` | **On by default: once a video has posted everywhere it should, the finished video is deleted and the recording goes to the Recycle Bin.** Set it to `false` to keep them |
| `minShortSeconds` | `clipper/config.json` | Shorts of this length or less (8 seconds) are held |
| `longform.minFloorSeconds` | `clipper/config.json` | Long videos under this length (480 seconds) are held |
| `corrections` | `clipper/config.json` | Fixes names and terms the captions get wrong: `{ "heard wrong": "Right Spelling" }` |
| `longform.cues` | `clipper/config.json` | Phrases you always say, so the edit can start and end there |
| `thumbnail.facesDir` | `clipper/config.json` | A folder of cut-out photos of you (`.png`) for thumbnails. Without one, YouTube picks the thumbnail |
| `pcloud.root` | `clipper/config.json` | Where finished videos go. A cloud drive folder works too |
| `longform.maxPerDay` | `uploader/config.json` | Long videos per account per day |

## If something goes wrong

| Problem | Try this |
|---|---|
| It won't start after an edit to the settings | Usually a missing comma or quote. The error names the file |
| No titles, or long videos never finish | Your model server isn't running, or its address or model name is wrong |
| Rendering fails right away | Set `videoEncoder` to `"cpu"` |
| Nothing posts | Look in `_review`, run `node tools.js yt-check` in `uploader/`, and check the posting hours |
| A recording is ignored | Check its name (step 5) and that it's an MP4. To edit a Short again, first delete the `.srt` file beside the recording |

## Security
No keys, logins or voice profile are included. Your own stay on your PC, and `.gitignore` keeps these out of a commit:

| Never share | Why |
|---|---|
| `clipper/.env` | Your API keys |
| `voicecheck/voice-profile.npz` | A print of your voice |
| `uploader/state/` | Saved channel logins. Whoever has these files can post to your channels without your password |

- Don't use `git add -f`: it skips these protections.
- Your filled-in `config.json` files are **not** ignored. If you publish a copy, take your details out first.
- If a key or login file ever gets out, revoke it at the service. Deleting the commit isn't enough.

## For developers
`clipper/` edits and `uploader/` posts. They share only files, so either can restart alone. `clipper/config.js` turns the channel list into what the code uses. In the code, a "brand" is one YouTube account.

Run the tests from the repo root with `node --test "test/*.test.js"`. They use temporary folders and post nothing.
