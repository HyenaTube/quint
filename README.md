<p align="center">
  <img src="docs/images/banner.png" alt="Quint: your music services in the PS5's own music card">
</p>

<p align="center">
  <img alt="License: GPL-3.0-or-later" src="https://img.shields.io/badge/license-GPL--3.0--or--later-ffb454">
  <img alt="Tested on firmware 13.60" src="https://img.shields.io/badge/tested%20on-13.60-1c8f4c">
  <img alt="Status: early" src="https://img.shields.io/badge/status-early-c4232b">
</p>

Quint adds music sources to the music card of a jailbroken PS5. Each source is an addon with its own playlists, covers and queue. You pick songs in the card, control them with the normal buttons, and they keep playing over your game.

- **Add to queue:** highlight a song, press the Options button and pick **Add to queue**. Something from the same addon has to be playing already.
- **Next up:** the list below the player shows what really comes next, queued songs first. Press one to jump straight to it.
- **Your sound:** an equaliser, mono for one earbud, and more loudness for music that drowns in the game.
- **Updates by itself**, but never while you play.

*This is a "vibecoded" project with Opus 5.6, so don't expect 0 glitches. However, in my testing I couldn't find any.*

## Addons

Quint itself brings no addons: you pick the ones you want in its Store.

| | Addon | What it does | State |
|:-:|---|---|---|
| <img src="addons/icons/ytmusic.png" width="48" alt=""> | **YT Music** | Mixes right away; your liked music and playlists after logging in | Works |
| <img src="addons/icons/spotify.png" width="48" alt=""> | **Spotify** | Your playlists, liked songs and queue; the PS5 shows up as a device in the Spotify app. Needs Premium | Login works, playing not tested yet |
| <img src="addons/icons/cast.png" width="48" alt=""> | **Cast** | Makes the PS5 a speaker: AirPlay from an iPhone, iPad or Mac, and DLNA for apps on Android and PC (MP3, WAV, FLAC, M4A, Opus and OGG) | DLNA works, AirPlay not tested with an iPhone yet |
| <img src="addons/icons/radio.png" width="48" alt=""> | **Radio** | Thousands of stations by country and genre, with song titles and favourites. No account | New |
| <img src="addons/icons/gta6.png" width="48" alt=""> | **GTA VI Radio** | Not a source but a place to listen: Quint becomes a station on the radio wheel in GTA VI and plays whatever your other addons play | Works, for game version 01.002.001 |
| <img src="addons/icons/subsonic.png" width="48" alt=""> | **Network Music** | Your own music from a Subsonic server such as Navidrome (http only) | Tested on a PC only |
| <img src="addons/icons/pip.png" width="48" alt=""> | **Picture-in-Picture** | Video from your phone in a small window over the game, with subtitles | New |

<p align="center">
  <img src="docs/images/addons.png" width="49%" alt="The Quint page with the installed addons">
  <img src="docs/images/sound.png" width="49%" alt="The sound page, with an equaliser, presets and mono">
</p>

<p align="center">
  <img src="docs/images/store.png" width="80%" alt="The store with the addons">
</p>

## Install

You need a jailbroken PS5 with an ELF loader on port 9021.

1. Download `quint.elf` from the [latest release](../../releases/latest).
2. Send it to the ELF loader, or run it from a USB drive with your payload manager.
3. The menus restart, and a **Quint** tile appears on the home screen.
4. Open the tile, go to **Store** and install the addons you want. They come from [quint-addons](https://github.com/HyenaTube/quint-addons), so this needs internet. Or download the `.qnt` files there, put them on a USB drive, not into a folder, and press **Look now**.
5. For Spotify and YT Music, open the addon in **My addons** and press **Log in with a code**. You enter the code on your phone or PC.
6. Open the music card and pick your addon in the list of sources.

Run `quint.elf` again after every restart of the console. Your addons and logins stay, and it puts the tile back if it is missing.

**Updates.** Quint looks for new versions once a day. Its addons update when they are not playing. A new Quint is downloaded and takes over the next time you run `quint.elf`, so the old file on your USB drive can stay. You can turn this off in **Settings**.

**Remove it.** Restart the console without running `quint.elf` and nothing of it is active. To clean up, delete the folder `/data/quint` and the Quint tile.

## In GTA VI

1. Install **GTA VI Radio** from the store and start the game. A message says when the station is there.
2. Start music from any other addon, then pick **Quint** on the radio wheel. Tuning in plays the music, L2 and R2 skip on the wheel.
3. The addon's page in **My addons** has settings: whether the station comes by itself when the game starts, how loud it is, and whether the wheel shows the Quint logo or the cover of the song.
4. While GTA VI runs with the station on, music plays **only on the radio in the game**. Without GTA VI, music plays on the PS5 as always.

It takes the place of a hidden station and changes only the running game, not its files. Leonida Enhanced Edition can use the same station: turn off its "Custom radio" (there is a button for it on that page) and start the game again. Don't use it online.

## Video over your game

1. Install **Picture-in-Picture** and start a game. The window only shows over a game or app, not on the home screen.
2. In an app on your phone that casts, pick the PS5. It is called **PS5 Picture-in-Picture**, or has the name from **Settings** with "Video" behind it.
3. On the addon's page in **My addons** you drag the window where you want it, resize it, jump in the video, and choose sound and subtitles. That page opens only on the PS5.

- **With Cast installed too**, DLNA apps show one PS5, under the name of Cast (**PS5**, or the name from **Settings**): music goes to the music card, video to the window. Each addon also works alone.
- **DLNA is the better way** if the app has it: the PS5 gets the original file with its subtitles and fonts.
- **VLC 3** casts, but never sends subtitles.
- **Google Cast** only works in apps that do not ask for a certificate from Google. Chrome, YouTube and protected (DRM) streams do not work.
- FFmpeg and dav1d decode the video, in software: H.264, HEVC, VP9, AV1 and older formats.

## Good to know

- **One console, one firmware.** Quint has only been tested on a single PS5 with firmware 13.60. It hooks into the system menus, so other firmwares may not work. The menus can crash and restart.
- **Your account.** The Spotify and YT Music addons are not official apps and may break the services' terms. An account could be blocked; a second one is safer.
- **Your logins** are stored on the console. Those of Spotify and YT Music are encrypted with a key that belongs to that console.
- **Your network.** The core listens only inside the console, and Quint itself only asks GitHub for the list of addons and new versions. Addons talk to the services they are for. Cast, Picture-in-Picture and Spotify open ports to your home network, because your phone has to find them.
- **Other people's addons.** You can add their [stores](docs/STORE.md). An addon is a program that can do everything on the console, so only install what you trust.

## How it works

```mermaid
flowchart LR
    A["Addons<br>YT Music, Spotify, Cast, ..."] <-->|local HTTP API| B["Core<br>now playing, queue, playlists"]
    B <--> C["Music card<br>in the system menus"]
    B -->|address of the song| E["Sound settings<br>equaliser, mono"]
    E --> D["The PS5's own music player,<br>or the radio in GTA VI"]
```

An addon is a separate program that talks to the core over a small HTTP API. It never touches the console's internals, so you can write and test one on a PC.

| Folder | What is in it |
|---|---|
| `core/` | The core: state, API, addon store, sound settings (C++, no dependencies) |
| `addons/` | The addons, and in `common/` the code they share |
| `console/` | What is specific to the PS5: the card, sound, and `quint.elf`, which holds the core, the menu part and the store |
| `api/openapi.json` | The API for addons |
| `web/` | The page behind the Quint tile |
| `tools/` | Packs addons into `.qnt` files, makes stores and releases |
| `mock/`, `tests/` | A pretend addon and card, and the tests |
| `docs/` | [Your own addon and store](docs/STORE.md) |

What changed is in the [changelog](CHANGELOG.md).

## Build

On Ubuntu, or Ubuntu in WSL, with clang 18, make, Python 3, the [PS5 payload SDK](https://github.com/ps5-payload-dev/sdk) v0.50 and Rust `nightly-2026-10-03` with `rust-src`:

```bash
make all unit     # build for the PC and run the C++ tests
make quint        # build ~/ps5-build/music-bridge/quint.elf
make store        # build the addons; tools/qnt.mjs makes .qnt files of them
make pip          # build the addon Picture-in-Picture; see addons/pip/build.sh for its libraries
npm test          # test against the real core; needs Node 24 and internet
```

Nothing is sent to a console. `PS5_PAYLOAD_SDK` has to point to the SDK.

## Thanks

Quint builds on [librespot-ps5](https://github.com/stupiditytries/librespot-ps5), [ps5-spotify-card](https://github.com/Maksio2019/ps5-spotify-card), [ps5-airplay](https://github.com/rodri0x/ps5-airplay), [librespot](https://github.com/librespot-org/librespot), [Radio 305](https://github.com/ZackBeal/radio305-ps5), [Shairport Sync](https://github.com/mikebrady/shairport-sync), [radio-browser.info](https://www.radio-browser.info) and the [PS5 payload SDK](https://github.com/ps5-payload-dev/sdk). [NOTICE](NOTICE) lists what came from where.

## License

[GPL-3.0-or-later](LICENSE). Quint is not made by, or connected to, Sony, Spotify, Google, Apple or Rockstar Games.
