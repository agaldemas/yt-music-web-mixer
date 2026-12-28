# YT Music Web Mixer — Agent Guide

Dual-deck web DJ mixer: vanilla HTML/JS frontend, Express backend on port 5400 (`HOST` defaults to `0.0.0.0`, see Security). Three playback modes:
- **Local Backend (primary, DSP)**: audio extracted with `yt-dlp` (`/api/streams/:id`), relayed same-origin (`/api/audio/:id`), processed in the Web Audio graph (crossfade, 3-band EQ, DJ filter, spectrum/waveform, BPM, pitch/tempo, cue/loop).
- **Piped (fallback, DSP)**: public Piped instances, Web Audio if CORS permits.
- **YouTube IFrame (fallback, volume only)**: `setVolume()` crossfade, no DSP at all.

## 📋 Coding principles

- **KISS / YAGNI**: simplest working solution; features only when asked or proven necessary.
- **DRY / SRP / ISP**: one responsibility per module; `js/audio-player.js` and `js/youtube.js` expose the same player interface.

## 🎯 Product goal

- The header menu selects **YouTube** (`iframe`), **SoundCloud** (`soundcloud`) or **DJ** (`piped`) for both decks; the two embedded players mix by volume only, DJ mixes one source per deck (YouTube, SoundCloud, local file) through the shared Web Audio graph.
- Two side-by-side decks, **A** (left) and **B** (right), each with its player, search bar and Playlist strip; bottom toolbar with the **crossfader A↔B** (0=A, 50=balanced, 100=B), transport (play/pause, sync, master volume) and the DSP controls (3-band EQ, sweep filter, pitch/tempo, BPM, cue points, loops, visualizer).
- **SoundCloud** (`js/soundcloud.js`) requires the local backend and `yt-dlp` for search and track resolution. In DJ it uses the same authenticated MP3 cache and Range route (`/api/audio/:id?src=sc`); `ffmpeg` and `ffprobe` are required and preview-only tracks are not cached. The per-deck `YT ↔ SC` switch changes the search catalog without changing the loaded track. Status: `souncloud-integration-tasks.md`.
- **Playlist** (`js/queue-panel.js`, popup `♫ Playlist`, server-side `cache/queue.json`): ordered entries (`src: 'yt' | 'sc' | 'local'`) with a start cue and an end cue, JSON export/import. Each row has an inclusion checkbox (checked by default): unchecked stays in the list but is skipped by the mix and by the deck playlist head (`PATCH /api/queue/:index`).
- **Row thumbnails — one resolver** (`js/playlist-covers.js`): a remote entry shows its `thumbnailUrl` (a YouTube entry without one derives `i.ytimg.com/vi/<id>/mqdefault.jpg`); a local MP3 shows its ID3 APIC, read through the browser folder handle when there is one, otherwise through the backend library (`/api/library/file`, HTTP Range); `js/audio-info.js` reads the same source for the technical sheet (test `typeof file === 'string'` before `slice`: on Android `FolderLibrary.resolve` returns a streaming URL, and strings have `slice` too). The browser handle does not survive a reload, so `QueuePanel` re-asks for it silently at startup and on the ♫ Playlist click (a user gesture), then repaints the rows already built; `PlaylistCovers.retryMisses()` drops the stale “no cover” verdicts.
- **Metadata window** (`#queue-info-modal`): `.queue-info-top` is a two-equal-column grid — fields from the title down to `Track` on the left, artwork at 90% of the right column (from `PlaylistCovers` for a local file, the source thumbnail otherwise) — and `.queue-info-bottom` holds description, comments and free metadata on one full-width column.
- **Local library root** (`server/library.js`): `MUSIC_ROOT` / `limits.musicRoot`, else the volume where `cache/queue.json` paths resolve, else the single folder holding a `playlist.json` (a volume *or one of its first-level sub-folders*, since the picked folder is usually `/Volumes/DISK/Artist`), else — several candidates — the one whose entries overlap `cache/queue.json`. A tie is never guessed: the route then answers “no folder”.
- **Automatic mix** (`▶ Lancer le mix`, `js/playlist-mix.js`, DJ mode only): alternates A→B→A with a 1–15 s equal-power crossfade, preloading the next entry paused on the idle deck. It measures each entry before playing it (`js/track-silence.js`): head silence is skipped (up to 30 s) and the real end comes from the spectrum (a fade-out stays audible above any silence threshold), so the fade starts at `audible end − fade` and the switch is scheduled on its deadline. Measured bounds are written back as `cueAt`/`cueEndAt` with a `cueFit` flag: a fitted entry is played as-is, never re-measured, and moving the sliders by hand resets the flag.
- **The mix loops**: after the last entry of its scope it crossfades back to the first, forever — a one-entry playlist simply replays A→B→A. Only `■ Arrêter le mix` ends it.
- **The mix starts on what is already playing**: `start()` looks for a playlist entry a deck is playing (`playingEntry()`, crossfader side when both play) and hands over to `resumeFrom()`; that track keeps playing untouched on its own deck as the mix head, and the next entry is preloaded on the other deck. With nothing from the playlist playing, the mix starts on the first row.
- **Playlist edits never touch playback**: only a row's `▶` and `>>` change what is heard. `clearAll()` disarms the mix with `PlaylistMix.stop({ keepPlaying: true })` — the head deck and the incoming deck of a fade keep playing, the outgoing one is paused only once its already-scheduled curve reaches zero.
- The popup search field is a playback **scope**, not a display filter: `QueuePanel.matchesQuery`/`query()` narrow the mix, `>>`, the strips and the playlist head to the matching entries; the mix freezes the query at launch (`Mix 3/49 filtrés « salif »`) and **locks** the field while it runs (`syncSearchLock`; `setQuery` refuses a changed value).
- `>>` (`next`) plays the upcoming entry through the same path as a row's `▶` (idle deck, crossfade). The header **`♫ Playlist`** button turns red (`.header-btn.is-mixing`, same tint as `■ Arrêter le mix`) while the mix runs, popup open or closed — the only mix readout outside the popup; each deck's Playlist strip shows the upcoming entry and hides when the list is empty.
- Local entries: `src: 'local'` with a relative `path` inside a folder picked through `js/folder-library.js`; a local file always wins over a remote reference; `📁 Depuis dossier` rebuilds the playlist and writes `playlist.json` inside that folder.
- The popup follows playback: the current entry's row is highlighted (`.queue-row.is-mixing`) and scrolled into view once when it changes — even outside the 120 rows built from a 1 500-entry list (`paintMixRows` paints what exists, `followPlayingRow` rebuilds the window); opening the popup aligns it at the top (`block: 'start'`).
- **Identification** (`js/identify-song.js` + `server/routes/identify.js`): local, for MP3 and any audio format; tag writing is MP3-only, and every field stays editable (before or after a match). The dialog states the destination folder up front, read-only, above the final name: that is where the MP3 is rewritten under the new name, the old file deleted. A save rewrites only the tags actually changed, replaces the artwork if one is supplied (file or HTTPS URL), then updates the playlist. Everything lands through one hook, `afterSave()`: any deck holding that file (by `lastLocalPath` or `localQueuePaths`, old or new path) takes the new title/artist/cover, `PlaylistCovers.forget()` drops the cached thumbnail and `QueuePanel.invalidate()` rebuilds the rows (`path`, `uploader` and `thumbnailUrl` are part of the render signature). A local track served by URL (`/api/library/file`, `/api/mobile-folder/file`) reads its ID3 head on load (`readUrlTags()` in `js/audio-player.js`), so the deck shows the tagged title and artwork instead of the file name and ♪.
- **Identify on Android**: the embedded server exposes neither `/api/identify` nor `fpcalc`. `js/shazam-local.js` computes the 12 s Shazam signature in the WebView (wasm `shazamio-core` in `assets/web/vendor`) and `POST /api/shazam-lookup` carries only the signature; tags are rewritten **in the page** by `js/id3-write.js`, with the same rules as `server/media.js` (version kept, v2.3 UTF-16/TYER, v2.4 UTF-8, third-party frames and artwork untouched). Bytes go out through `POST /api/mobile-folder/write` (rewritten in its original sub-folder, old document deleted, `QueuePanel.renameLocal` syncs playlist and deck) or `POST /api/mobile-save` (Downloads/MediaStore). Artwork travels via `GET /api/mobile-artwork?url=` — cover servers send no CORS header. `identify.saveDesktopOnly` remains only for a non-rewritable tag (ID3v2.2, `unsync`); the path is chosen on `capabilities.shazamLookup`.
- **Save caps and transports**: one artwork cap, `MAX_ARTWORK_BYTES` (`server/media.js`, 16 MiB), imported by the route. `/api/identify/save` takes JSON (24 MB limit, base64 included); `/api/identify/tagged-file` takes an `application/x-ytwm-tagged` framed body (`uint32 BE` = JSON length, JSON, audio) so it never depends on the ~16 KB HTTP header limit.
- **Sequencer**: a 17-track drum step sequencer (`js/sequencer-*.js`, Tone.js from `js/vendor/`, clock in `js/sequencer-transport.js`). 100% static — no server route, no `server/` change; it runs from `file://` as well as from the backend.

## 🔴 Technical constraints

1. **No YouTube audio in Web Audio**: the IFrame API cannot supply an `AudioBuffer` or a `MediaElementAudioSourceNode` (cross-origin, no CORS) and Web Audio cannot connect to an iframe. IFrame mode is volume-only and gets no DSP (no EQ, filter, analysis, tempo sync).
2. **Equal-power crossfade**: `vA = cos(p·π/2)*100`, `vB = sin(p·π/2)*100` with `p = crossfade/100`; IFrame uses `player.setVolume(v)`, DSP uses `GainNode.gain.setTargetAtTime()` on the deck gains. A scheduled curve (`rampCrossfade`, `setValueCurveAtTime`) forbids any overlapping `setTargetAtTime` (NotSupportedError): `applyDeckGain` first cuts it in place with `cancelAndHoldAtTime` (value reached is kept), so the recalage landing a few ms before a fade ends never throws.
3. **Autoplay policy**: players start muted, with an explicit "Enable Sound" button per deck; in DSP, unlock the `AudioContext` with `ctx.resume()` on the first user gesture.
4. **Search without hardcoded keys**: user-supplied YouTube Data API key in `localStorage`, keyless Piped search (`/search?q=…&filter=videos`) by cascade, or manual URL/ID. Never hardcode a key.
5. **Vanilla frontend**: no bundler, no framework (React, Vue, Vite, Webpack are out); plain HTML + `<script>` in `js/`. One single shared `AudioContext` for all decks, never one per deck.
6. **DSP plumbing**: the same-origin relay `/api/audio/:id` keeps the analyser untainted (Piped fallback uses proxied URLs if available). The `<audio>` element needs `crossOrigin="anonymous"` and can be connected to `createMediaElementSource` **once** — on a track change, set `audio.src` on the existing element, never recreate the node. On 403/410 the local backend refreshes the CDN URL; Piped mode calls `PipedStreams.refreshStream(videoId)` and restores `currentTime`. DSP is audio-only (no video rendering), and `preservesPitch` (with `moz`/`webkit` prefixes) stays on when changing `playbackRate`.
7. **Dual-mode transparency**: auto-switch between DSP and IFrame, show a mode badge per deck, hide DSP-only controls in IFrame mode.
8. **Hosting**: `file://` only supports the minimal IFrame mode (and the sequencer); the Express backend is required for DSP.
9. **Persistence**: user data lives in `localStorage` only. The backend owns just its bounded cache (`cache/audio`, `cache/queue.json`).
10. **Scope**: the backend extracts, relays and caches audio — nothing more.
11. **No false promises**: never claim frame-accurate sync or exact integer BPM detection (BPM is ±2–3, sync drifts 50–500 ms).

## 📁 Architecture

```
index.html · css/styles.css · package.json · start.sh / start.bat
server/            server.js (createApp + startServer) · config.js · middleware.js
                   routes/: audio, identify, library, messages, queue, soundcloud, static, system, youtube
                   extract · media · library · queue-store · queues · cache-manager · prefetch
                   progress · music-recognition · soundcloud(-service) · youtube-meta
                   youtube-description · messages · task-queue · paths
js/                app.js (bootstrap, global state) · config.js · i18n.js · mixer.js · settings-modal.js
  players/audio    youtube · soundcloud · audio-player · audio-engine · piped-streams · deck-mode
                   track-silence · track-waveform · visualizer · bpm-detector · scratch · media-buttons
  decks            deck-controls · deck-dj-controls · deck-playback · deck-messages · message-send · search
  playlist         queue-panel · playlist-mix · playlist-covers
  library/ID3      local-api · local-load · local-save · music-library · folder-library · id3 · id3-write
                   audio-info · identify-song · shazam-local · mobile-save · mp3-filename · mp3-slice
  mobile bridge    mobile-command-poll · mobile-debug-log · mobile-keepalive
  sequencer        sequencer-app · -config · -grid · -transport · -mix · -drumkit · -sound · -samples
                   -sample-track · -presets · factory-presets · user-presets · musicca-presets
  vendor/          tone.js (sequencer clock; the Shazam wasm lives in `assets/web/vendor` on Android)
```

- **`server/server.js`**: port 5400 (`process.env.PORT`), `HOST` 0.0.0.0. `createApp()` stays importable without starting the server; `startServer()` starts it. Endpoints: `GET /api/session` (token), `/api/health`, `/api/ready` (yt-dlp), `/api/streams/:id` (`yt-dlp -f ba -J`, Piped-compatible JSON pointing at `/api/audio/:id`), `/api/audio/:id` (same-origin relay with Range), `/api/meta/:id`, `/api/download/:id` (bounded cache).
- **`js/audio-engine.js`**: single shared `AudioContext`; deck graph `MediaElementAudioSourceNode → lowshelf 200 Hz → peaking 1 kHz → highshelf 4 kHz → DJ LP/HP filter → deckGain → AnalyserNode(2048) → masterGain → destination`. `applyCrossfade(p)`, `rampCrossfade(to, sec)`, `setEQ`, `setDjFilter`, `setMasterVolume`, `getAnalyser`, `clearDeckBuffer`.
- **`js/piped-streams.js`**: local `/api/streams/:id` first when served over HTTP(S), then the `PIPED_INSTANCES` cascade; best audio OPUS > M4A > WEBMA; in-memory cache with expiration.
- **`js/mixer.js`**: crossfader plus sync — instant sync seeks the lagging deck to the leader; continuous sync (opt-in) re-seeks above 0.5 s (IFrame) / 0.2 s (DSP) drift.
- **`js/search.js`**: states `idle | loading | results | error | no-results`; accepts search results or a direct URL/ID (`youtu.be`, `watch?v=`, `/shorts/`, `/embed/`, raw 11-char id).
- **`js/bpm-detector.js`**: 20–150 Hz energy peaks, median BPM 60–200 (±2–3); `syncBtoA()` moves `playbackRate` within ±8%.
- **`js/app.js`**: orchestration, startup auto-detection, `localStorage` persistence (`youtubeApiKey`, `lastVideoIdA/B`, `lastSeekA/B`, `playerMode`, EQ/filter/pitch/cue/loop settings).

## 📜 Code conventions

- Vanilla JavaScript, zero frontend dependency (except the vendored Tone.js used by the sequencer).
- Naming: `camelCase` for variables/functions, `UPPER_SNAKE` for constants.
- State: a single global `window.state` owned by `app.js`; modules receive their dependencies through `init(deps)` or read documented globals.
- Source-code comments in English, code and identifiers in English; user-facing copy belongs in `locales/` (fr + en). No `console.log` in production.

## 🧪 Testing

- After any change: `npm test` (62 suites via `tests/run-all.js`) and `npm run check:syntax`; add `npm run i18n:check` when locale files change.
- A new `test_*.js` only runs once registered in `tests/run-all.js`; `tests/README.md` catalogues them. Every fixed incident leaves an assertion that fails without the fix.
- Browser/API changes: smoke-test the live app. Start the server yourself on a free port (5410 is the usual choice), never start, kill or reuse a server someone else runs; stop only the PID you started.

## 📱 Android app (`mobile/`)

A React Native 0.89.1 shell (`mobile/App.tsx`) hosts the same web UI in a `WebView` served by an embedded NanoHTTPD loopback server (`LocalServer.kt`, `127.0.0.1:18734`). Architecture, diagrams and HTTP contract: `docs/mobile-architecture.md`; status and remaining routes: `mobile-app-tasks-list.md`.

- The WebView loads `http://localhost:18734/index.html` — `localhost`, never `127.0.0.1`: YouTube rejects numeric loopback origins (iframe error 150).
- `mobile/scripts/sync-web-assets.sh` copies the web sources into `assets/web` on every build (`preBuild`), and that copy is git-ignored — never edit `assets/web` by hand.
- `AudioCache.kt` turns a video id into a cached MP3 with yt-dlp (Python 3.13 through Chaquopy, extractor wheel pinned in `assets/python/`) and ffmpeg (`dev.ffmpegkit-maintained:ffmpeg-kit-audio`), encoded at LAME `-q:a 0` (VBR ~235 kbps, like the desktop `--audio-quality 0`). Both caches (`cache/audio/.encoder`, `cache/audio/encoder.stamp`) carry an encoder stamp and purge **once** when the quality changes.
- Playlist thumbnails read the tag by `Range` on `/api/mobile-folder/file` because `FolderLibrary.resolve` returns a streaming URL there, not a file — test `typeof file === 'string'` before `file.slice`, which strings also have.
- Tests: `cd mobile && npm test` (Jest, shell + navigation) and `npm run test:android` (instrumented `LocalServer` contract, needs a running emulator — the suite binds port 0, so it runs while the app listens on 18734).
- **Deliverable APK**: once a change is validated (tests and syntax green), the same pass refreshes `mobile/app-yt-mixer.apk` — the app ships from that file, never from an older build: `cd mobile/android && ANDROID_HOME="$HOME/Library/Android/sdk" ./gradlew :app:assembleRelease`, copy `app/build/outputs/apk/release/app-release.apk` over `mobile/app-yt-mixer.apk`, then prove the copy: identical `shasum -a 256`, `apksigner verify --print-certs` showing the project DN (`CN=YT Music Web Mixer`, not `CN=Android Debug`), and the new asset readable inside the archive (`unzip -p … assets/web/…`). The APK stays untracked and is never committed; keep the previous build outside the repository.
- Release builds are signed with a dedicated key kept outside the repository (`YTWM_RELEASE_*` in `~/.gradle/gradle.properties`, fallback to `debug.keystore`).
- Android only: no iOS work, and `server/` is the functional specification, not code shipped in the APK.

## ⚠️ Known UI limitations

- **Dual playback load**: two streams at once is CPU/network heavy; warn users on low-end devices.
- **YouTube API quota**: Data API v3 is limited to 10 000 units/day (search = 100 units); Piped search avoids the quota.
- **Sync micro-cuts**: continuous sync re-seeking can cause a brief audible buffer.

## 🔒 Local backend security invariants

Full rationale (CSP, `worker-src`/`blob:` for the Tone.js clock, token model): `SECURITY.md`.

- Access is bounded by `restrictToPrivateNetwork`, the first middleware in `createApp()`: any peer outside loopback, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fe80::/10`, `fc00::/7` gets HTTP 403 `private-network-only`. Never expose this to the public Internet; keep router port forwarding off.
- No hostname check: a LAN request legitimately carries the Mac's IP as `Host` (the old `validateLocalHost` / HTTP 421 filter was removed on purpose and must not come back). The two layers are the source-address filter and `X-Local-Token`.
- Explicit static allowlist; never `express.static(ROOT)`. No wildcard CORS on `/api`; the token stays in memory only, cookies are opt-in.
- Bounded cache, scratch slices capped at 10 min; local files have no duration limit.
