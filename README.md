# Busted 🚨

Save the last few minutes of your game with one shortcut, with **your voice, your friends on Discord and the game sound**. Made for playing with friends.

![Busted](app/assets/icon.png)

## What it does

- **Replay:** always keeps the last *N* minutes (you pick 1–30). Press **Alt+F8** and it saves a clip, **named after the game** you were playing (e.g. *Valorant · 9:14 PM*).
- **Record:** press **Alt+F7** to start a normal recording (for YouTube), and press it again to stop. If Busted or your PC stops in the middle, the recording is **recovered** next time.
- **Voice trigger:** say an English phrase like *“clip that chat”* and it saves a clip. Works offline.
- **Two screens:** optional. Turn on *Record your second screen too* in Settings and **Alt+F6** saves a clip of your other screen (both screens are kept at the same time). Off by default.
- **3 sound tracks:** PC sound, your mic, and Discord, each on its own track plus one mixed track.
- **Library:** all your clips, recordings and edits with previews. Filter, search, star the ones to keep, rename, delete.
- **Share:** make a copy that fits **10 / 25 / 50 / 100 MB**, then **drag it straight into Discord**.
- **Quick editor:** trim, slow-mo a part, add a caption, set each sound's volume, export at full quality or at a size.
- **Safe with your disk:** warns when space gets low and pauses replay before the disk is full. Optional auto-cleanup of old clips (starred ones are never touched).
- Records with your **graphics card** (NVIDIA / AMD / Intel), with a basic fallback if that doesn't work on your PC.
- Everything stays **on your PC**. No account, no cloud.

## Install (for friends)

1. Go to **Releases** and download `Busted-Setup-x.y.z.exe`.
2. Run it. Windows may say *“Windows protected your PC”* because the app isn't signed. Click **More info → Run anyway**.
   If **Smart App Control** is on (Windows Security → App & browser control), Windows can block Busted completely, because the app isn't signed. There is no "Run anyway" for that: the only way is to turn Smart App Control off.
3. Busted opens and sits by the clock (the orange circle). Play a game and press **Alt+F8**.

Clips are saved in **Videos\Busted**. You can uninstall Busted in *Settings → Apps*; your clips stay.

**Tips**
- Use **borderless / windowed fullscreen** in games. Some games give a black clip in exclusive fullscreen.
- The voice trigger needs Windows' English speech: *Settings → Time & language → Language*, add **English (United States)** with **Speech**.
- Separate PC-sound and Discord tracks need Windows 11 (or a recent Windows 10 build that supports per-app audio capture). On older Windows, Discord is mixed into PC sound and Busted tells you so in Settings.
- Only open one copy of Busted. If you open it again, the running one just shows its window; a newer version replaces an older one.

## How it's built

| Part | What it is |
|---|---|
| `app/` | The app itself: [Electron](https://www.electronjs.org/) (tray, dashboard, editor, settings) |
| `app/recorder.js` | Replay buffer and recording. Drives FFmpeg (`ddagrab` screen capture + GPU encoder) |
| `audio/` | `busted-audio.exe` in Go: captures game, mic and Discord separately with Windows audio (WASAPI process loopback) |
| `app/voice.ps1` | Voice trigger using Windows' built-in offline speech engine |
| `installer/` | Setup and uninstaller in Go (installs per user, no admin) |
| `build.sh` | Builds everything into `dist/` |

## Build it yourself

Needs Go 1.24.7+, `curl`, `unzip`, `sha256sum`, and `zip` or Python 3 (Linux, or Git Bash on Windows; on macOS install GNU coreutils for `sha256sum`):

```bash
./build.sh
```

This downloads Electron and FFmpeg the first time, then makes:
- `dist/Busted-Setup-<version>.exe`: the installer
- `dist/Busted-<version>-portable.zip`: no install needed, just unzip and run `Busted.exe`

To make a new release: change `version` in `app/package.json`, run `./build.sh`, and upload the files from `dist/` to a new GitHub Release.

## Credits & licenses

- Busted's own code: MIT license (see `LICENSE`).
- FFmpeg (GPL build from [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds), the exact build is pinned in `build.sh`). It is not in this repository; `build.sh` downloads it. Its license ships in `resources/ffmpeg/LICENSE.txt`. FFmpeg's source: [ffmpeg.org](https://ffmpeg.org/download.html) and the build scripts at BtbN/FFmpeg-Builds.
- Electron / Chromium. Their licenses ship next to `Busted.exe`.
