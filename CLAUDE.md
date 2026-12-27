# YT Music Web Mixer — Agent Guide

Dual-deck web DJ mixer (HTML/vanilla JS + Express backend). The three playback modes are described below; the list here summarizes the YouTube and DJ playback paths:
- **Local Backend Mode (Primary, DSP)**: Audio extracted via local `yt-dlp` (`/api/streams/:id`), relayed same-origin (`/api/audio/:id`), processed in Web Audio API (crossfade, 3-band EQ, DJ filter, spectrum/waveform, BPM, pitch/tempo, cue/loop).
- **Piped Mode (Fallback, DSP)**: Streams from Piped API (`/streams/:id`) via Web Audio API if CORS permits.
- **IFrame Mode (Fallback, Volume-only)**: YouTube IFrame API; crossfade via `setVolume()`. No DSP mixing possible.

## 📋 Coding Principles (KISS, YAGNI, DRY, SRP, ISP)

- **KISS**: Prefer simple working solutions over complex architectures.
- **YAGNI**: Add features only when requested or proven necessary.
- **DRY**: Factor shared logic without premature abstraction.
- **SRP**: One module, one responsibility (player, audio graph, mixer, search).
- **ISP**: Minimal, shared interfaces (`audio-player.js` & `youtube.js` share the same API).

## 🎯 Product Goal

- The header menu selects **YouTube** (`iframe`), **SoundCloud** (`soundcloud`) or **DJ** (`piped`) for both decks. The two embedded players mix by volume only. DJ can mix one source per deck (YouTube, SoundCloud or a local file) through the shared Web Audio graph.
- The SoundCloud widget (`js/soundcloud.js`) requires the local backend and `yt-dlp` for search and track resolution. In DJ, SoundCloud uses the same authenticated MP3 cache and HTTP Range route (`/api/audio/:id?src=sc`); `ffmpeg` and `ffprobe` are required, and preview-only tracks are not cached. The per-deck `YT ↔ SC` switch changes the search catalog without changing the loaded track. See `souncloud-integration-tasks.md` for the implementation and validation status.
- Two side-by-side decks: **A** (left) and **B** (right), each with player + search bar.
- **Playlist** (`js/queue-panel.js`, popup `♫ Playlist`, persisted server-side in `cache/queue.json`): ordered entries (`src: 'yt' | 'sc' | 'local'`) with a start cue and an end cue, JSON export/import. Each row carries an inclusion checkbox, checked by default: unchecked, the entry stays in the list but is skipped by the automatic mix and by the deck playlist head (`PATCH /api/queue/:index` with `included`). **`▶ Lancer le mix`** runs an **automatic mix**, DJ mode only: `js/playlist-mix.js` alternates A→B→A with a 1–15 s equal-power crossfade and preloads the next entry paused on the idle deck. Before switching, the mix measures both ends of the audio (`js/track-silence.js`): it skips the head silence (up to 30 s) so the incoming deck starts where it is heard, and detects the real end from the spectrum (a fade-out stays audible above any silence threshold), so the fade starts at `audible end − fade` and the switch is scheduled on its deadline. The bounds found are written back into the entry (`cueAt`, `cueEndAt`) with a `cueFit` flag: a fitted entry is played as-is, never re-measured, and moving the sliders by hand resets the flag. An entry may point at a **local MP3** (`src: 'local'`, relative `path` inside a folder picked through `js/folder-library.js`), and a local file always wins over a remote reference. `📁 Depuis dossier` builds a playlist from a folder and writes `playlist.json` inside it. The header carries `>>` (`next`), which plays the upcoming entry through the same path as a row's `▶` (idle deck, crossfade), and its **`♫ Playlist`** button turns red (`.header-btn.is-mixing`, same tint as `■ Arrêter le mix`) for as long as the automatic mix runs, popup open or closed — the only readout of the mix state outside the popup — and each deck's **Playlist strip** shows that same upcoming entry — the first included one after the track currently playing (mix head or deck), never a frozen head; it hides when the list is empty or finished. The popup's search field is a playback **scope**, not just a display filter: `QueuePanel.matchesQuery` (with `QueuePanel.query`) narrows `▶ Lancer le mix`, `>>`, the Playlist strips and the playlist head to the matching entries; the mix freezes the query at launch (shown as `Mix 3/49 filtrés « salif »`) and clearing the field restores the whole list. While the mix runs the field is **locked** (`syncSearchLock`, disabled + `tooltips.playlist.searchLocked`, `setQuery` refusing a changed value): the mix plays its frozen snapshot, so a new filter would make `>>` and the strips announce a continuation it will never play. Saving ID3 tags or cover art goes through one hook, `afterSave()` in `js/identify-song.js`: any deck holding that file (by `lastLocalPath` or `localQueuePaths`, old or new path) takes the new title/artist/cover, `PlaylistCovers.forget()` drops the cached thumbnail and `QueuePanel.invalidate()` rebuilds the rows (`path`, `uploader` and `thumbnailUrl` are part of the render signature). A local track served by URL (`/api/library/file`, `/api/mobile-folder/file`) reads its ID3 head itself on load (`readUrlTags()` in `js/audio-player.js`), so the deck shows the tagged title and artwork instead of the file name and ♪. The popup also follows playback: whenever the current entry changes (deck or mix head) its row is highlighted — `.queue-row.is-mixing`, the blue left bar — and scrolled into view once, never on every tick, even when it sits outside the 120 rows currently built from a 1 500-entry list (`paintMixRows` paints what exists, `followPlayingRow` rebuilds the window around the head and the caller repaints); opening the popup aligns the current entry at the top of the list (`block: 'start'`), and moves it back into view only when it changes afterwards.
- Bottom toolbar: **crossfader A↔B** (0=A, 50=balanced, 100=B), transport (play/pause, sync, master volume).
- **DSP Mode (Local/Piped)**: 3-band EQ, sweep filter, pitch/tempo, BPM detection, beatmatch, cue points, loops, visualizer.

## 🔴 Technical Constraints

### Common Constraints (IFrame + DSP)
1. **No YouTube audio stream access via IFrame**: IFrame API cannot supply `AudioBuffer` or `MediaElementAudioSourceNode` (cross-origin, no CORS). Web Audio cannot connect to an iframe. IFrame mode uses volume control only.
2. **Crossfade calculation**: Equal-power curve: `vA = cos(p·π/2)*100`, `vB = sin(p·π/2)*100` (where `p = crossfade/100`).
   - IFrame: `player.setVolume(v)`.
   - DSP: `GainNode.gain.setTargetAtTime()` on deck gains.
3. **Autoplay policy**: Players must start `muted`. Provide an explicit "Enable Sound" (unmute) button per deck. In DSP mode, unlock `AudioContext` with `ctx.resume()` on first user gesture.
4. **Search without hardcoded server keys**:
   - Option 1: User-supplied YouTube Data API v3 key stored in `localStorage`.
   - Option 2 (Keyless): Piped search API (`/search?q=…&filter=videos`) via cascade.
   - Option 3: Manual URL or video ID entry.
   - Never hardcode API keys.
5. **No build/bundler on frontend**: Plain HTML + vanilla JS scripts in `js/`.
6. **Hosting**: `file://` supports minimal IFrame mode only. Express backend (`http://127.0.0.1:5400`) is recommended for DSP mode.

### DSP Mode Constraints (Web Audio API)
7. **CORS & Audio Relay**: Same-origin relay `/api/audio/:id` prevents audio canvas/analyser taint. Piped fallback uses proxied stream URLs if available.
8. **MediaElementAudioSourceNode**: Connecting an `<audio>` element routes all sound through the Web Audio graph to `ctx.destination`. Element must have `crossOrigin="anonymous"`.
9. **Node reuse**: An `<audio>` element can only be connected to `createMediaElementSource` once. When changing tracks, update `audio.src` on the existing element; do not recreate the node.
10. **Stream URL expiration**: Local backend auto-refreshes upstream CDN URLs on 403/410. Piped mode must call `PipedStreams.refreshStream(videoId)` on error and restore `currentTime`.
11. **Audio-only in DSP mode**: DSP uses `audioStreams` (no video rendering).
12. **Pitch preservation**: Set `audio.preservesPitch = true` (with vendor prefixes `mozPreservesPitch`, `webkitPreservesPitch`) when changing `playbackRate`.
13. **Dual-mode transparency**: Auto-switch between DSP and IFrame. Display mode badge per deck. Hide DSP-only controls in IFrame mode.

## 📁 File Architecture

```
yt-music-web-mixer/
├── index.html                   # Shell: header, decks A & B, bottom mixer bar
├── package.json                 # Node dependencies (express) & scripts
├── start.sh / start.bat         # Start script (runs Express server on port 5400)
├── css/styles.css               # Two-column layout, fixed mixer bar, DJ UI controls
├── server/server.js             # Express backend: static files + yt-dlp extraction + audio relay
└── js/
    ├── app.js                   # Bootstrap, mode detection, global state, persistence
    ├── settings-modal.js        # Settings modal: API keys, server limits, crossfade step, auto-XF
    ├── config.js                # Constants, API endpoints, Piped instances, audio defaults
    ├── youtube.js               # YouTube IFrame API wrapper (fallback mode)
    ├── audio-player.js          # HTML5 <audio> player + Web Audio integration (DSP mode)
    ├── audio-engine.js          # Web Audio graph: EQ, filter, gain, analyser
    ├── deck-controls.js         # Per-deck transport bar, now-playing, identify button
    ├── message-send.js          # Deck message bars + "+ ajout" modal (playlist / DJ messages)
    ├── deck-mode.js             # Playback modes: Piped probe, player lifecycle, mode switching
    ├── deck-dj-controls.js      # Per-deck DJ: EQ, filter, trim, pitch, cue points, loops, BPM sync
    ├── deck-playback.js         # Queue row play, local file/URL loading, cue on deck
    ├── piped-streams.js         # Stream client: local backend priority + Piped fallback cascade
    ├── visualizer.js            # Canvas spectrum & waveform visualizer via AnalyserNode
    ├── bpm-detector.js          # Real-time BPM detection (bass band energy peaks)
    ├── scratch.js               # Platter scratch on the shared Web Audio graph (DJ only)
    ├── search.js                # YouTube Data API + Piped search & results rendering
    ├── mixer.js                 # Crossfader logic, transport controls, sync engine
    ├── local-api.js             # Authenticated fetch to the local backend (X-Local-Token)
    ├── local-load.js            # File import binding & local library index
    ├── local-save.js            # Save the cached MP3 / a DJ loop to disk
    ├── music-library.js         # Music folder served by the backend (/api/library/file)
    ├── folder-library.js        # Browser folder handle, audio scan, playlist.json
    ├── id3.js                   # ID3v2.3/2.4 parser: tags, APIC picture, tag length
    ├── audio-info.js            # Technical header of a local file (folder, backend library or cached MP3 URL); format() + renderRows() shared by the ID sheet, deck bar and playlist sheet
    ├── identify-song.js         # Local identification popup, technical sheet, ID3 writing
    ├── shazam-local.js          # In-page Shazam signature (wasm) for the Android app
    ├── playlist-covers.js       # Lazy ID3 cover art for local playlist rows
    ├── id3-write.js             # ID3v2 rewrite in the page (mirror of server/media.js)
    ├── mobile-save.js           # Save/rename/artwork on the device (mobile-* routes)
    ├── playlist-mix.js          # Automatic A→B→A playlist mix with ramped crossfade
    ├── queue-panel.js           # ♫ Playlist popup: search, covers, metadata sheet, play, JSON, mix
    └── track-waveform.js        # Shared waveform SVG (DJ transport and sequencer)
```

### Module Specifications

- **`server/server.js`**: Node/Express local backend on port 5400 (`127.0.0.1`). Endpoints:
  - `GET /api/session`: Session bootstrap / token exchange.
  - `GET /api/health`, `/api/ready`: yt-dlp availability check.
  - `GET /api/streams/:id`: Invokes `yt-dlp -f ba -J`, returns Piped-compatible JSON pointing to `/api/audio/:id`.
  - `GET /api/audio/:id`: Same-origin streaming relay with HTTP Range support.
  - `GET /api/meta/:id`, `GET /api/download/:id`: Metadata & bounded download cache.
- **`audio-engine.js`**: Single shared `AudioContext`.
  - Deck graph: `MediaElementAudioSourceNode -> BiquadFilter(lowshelf 200Hz) -> BiquadFilter(peaking 1kHz) -> BiquadFilter(highshelf 4kHz) -> BiquadFilter(DJ LP/HP filter) -> GainNode(deckGain) -> AnalyserNode(2048) -> GainNode(masterGain) -> destination`.
  - Methods: `applyCrossfade(p)`, `setEQ(deck, band, gainDb)`, `setDjFilter(deck, pos)`, `getAnalyser(deck)`.
- **`audio-player.js`**: Wraps `<audio>` with the same interface as `youtube.js` (`loadVideoById`, `playVideo`, `pauseVideo`, `seekTo`, `setVolume`, `mute`, `unMute`, `getCurrentTime`, `getDuration`, `getPlayerState`).
- **`youtube.js`**: Asynchronously loads YouTube IFrame API (`createPlayer`). Manages loading queue and error callbacks (100, 101, 150).
- **`piped-streams.js`**: Tries local `/api/streams/:id` first when served over HTTP(S), falls back to `PIPED_INSTANCES` cascade. Selects best audio (OPUS > M4A > WEBMA). Manages in-memory cache and expiration.
- **`bpm-detector.js`**: Analyzes 20-150Hz frequency bins, detects beat intervals, computes median BPM (60-200 range, ±2-3 BPM accuracy). `syncBtoA()` adjusts `playbackRate` within ±8%.
- **`mixer.js`**: Crossfader and sync management:
  - **Instant Sync**: Seeks lagging deck to lead deck `currentTime`.
  - **Continuous Sync (optional)**: 1s interval check. Re-seeks if drift > 0.5s (IFrame) or > 0.2s (DSP). Normal residual drift: 200-500ms (IFrame), 50-200ms (DSP).
- **`search.js`**: UI states (`idle`, `loading`, `results`, `error`, `no-results`). Parses search results or direct URLs (`youtu.be`, `watch?v=`, `/shorts/`, `/embed/`, raw ID).
- **`js/identify-song.js` + `server/routes/identify.js`** : identification locale (MP3 et tout format audio, écriture des tags réservée au MP3). Tous les champs sont éditables, y compris après une identification réussie ou sans correspondance. La fenêtre propose d'emblée le **dossier d'origine** de l'audio (ligne en lecture seule, au-dessus du nom final : chemin relatif de la bibliothèque, ou nom du dossier ouvert pour un fichier choisi) : c'est là que le MP3 est réécrit sous le nouveau nom, l'ancien y étant supprimé. La sauvegarde ne réécrit que les tags réellement modifiés, remplace la pochette si l'utilisateur en fournit une (fichier ou URL HTTPS), écrit le fichier sous le nouveau nom, puis supprime l'ancien et met la playlist à jour. Dans l'app Android, le serveur embarqué n'expose ni `/api/identify` ni `fpcalc` : `js/shazam-local.js` calcule la signature Shazam de 12 s dans la WebView (wasm `shazamio-core` copié dans `assets/web/vendor`) et `POST /api/shazam-lookup` ne transmet que la signature ; l'écriture des tags se fait **dans la page** : `js/id3-write.js` réécrit l'ID3v2 avec les mêmes règles que `server/media.js` (version conservée, v2.3 UTF-16/TYER, v2.4 UTF-8, frames tierces et pochette intactes). Le fichier part par `POST /api/mobile-folder/write` — réécrit **dans son sous-dossier d'origine**, ancien document supprimé, `QueuePanel.renameLocal` alignant la playlist et le deck — ou, hors dossier associé, par `POST /api/mobile-save` (Téléchargements, MediaStore). La pochette est récupérée par `GET /api/mobile-artwork?url=` : les serveurs de pochettes n'envoient pas d'en-tête CORS. `identify.saveDesktopOnly` ne reste que pour un tag non réécrivable (ID3v2.2, `unsync`). Le chemin est choisi sur `capabilities.shazamLookup`.
- **Plafonds et transports de la sauvegarde** : un seul plafond de pochette, `MAX_ARTWORK_BYTES` (`server/media.js`, 16 Mio), importé par la route. `/api/identify/save` reçoit un JSON (limite 24 Mo, base64 compris) ; `/api/identify/tagged-file` reçoit un corps encadré `application/x-ytwm-tagged` (`uint32 BE` = taille du JSON, JSON, audio) pour ne jamais dépendre de la limite d'en-tête HTTP (~16 Ko).
- **`app.js`**: Orchestration, startup auto-detection, and `localStorage` persistence (`youtubeApiKey`, `lastVideoIdA/B`, `lastSeekA/B`, `playerMode`, EQ/filter/pitch/cue/loop settings).

## 📜 Code Conventions

- Vanilla JavaScript, zero frontend dependencies/frameworks.
- Local backend: Node/Express (`server/server.js`), port 5400 (`process.env.PORT`).
- Naming: `camelCase` for variables/functions, `UPPER_SNAKE` for constants.
- State: Single global state in `app.js`; modules receive dependencies via arguments.
- Single shared `AudioContext` for all decks (never create one per deck).
- Source-code comments in English (JavaScript, HTML and other maintained source); code/identifiers in English. User-facing copy belongs in localization resources as they are introduced. No `console.log` in production.

## 🧪 Testing

- For new features and bug fixes, run `npm test` and `npm run check:syntax` (plus `npm run i18n:check` when locale files change). For browser/API changes, also smoke-test the live app on `http://127.0.0.1:5410`; confirm the port is free before starting it and stop only the PID you started. `tests/README.md` catalogues the 62 suites: a new `test_*.js` only runs once registered in `tests/run-all.js`, and every fixed incident leaves an assertion that fails without the fix.

## 📱 Android app (`mobile/`)

A React Native 0.89.1 shell (`mobile/App.tsx`) hosts the same web UI in a `WebView` served by an **embedded loopback server** (`mobile/android/app/src/main/java/com/ytmusicmixer/app/LocalServer.kt`, NanoHTTPD on `127.0.0.1:18734`). The WebView loads `http://localhost:18734/index.html` — `localhost`, never `127.0.0.1`: YouTube rejects numeric loopback origins (iframe error 150). `AudioCache.kt` turns a video id into a cached MP3 with yt-dlp (Python 3.13 via Chaquopy — the extractor is a wheel pinned in `assets/python/`, imported ahead of the outdated one the AAR bundles) and ffmpeg (`dev.ffmpegkit-maintained:ffmpeg-kit-audio`). `mobile/scripts/sync-web-assets.sh` copies the web sources into `assets/web` on every build; that copy is git-ignored. Full picture, diagrams and the HTTP contract: [`docs/mobile-architecture.md`](docs/mobile-architecture.md). Implementation status and remaining routes: [`mobile-app-tasks-list.md`](mobile-app-tasks-list.md). Release builds are signed with a dedicated key kept outside the repository (`YTWM_RELEASE_*` in `~/.gradle/gradle.properties`, fallback to `debug.keystore`); `AudioCache.kt` encodes MP3 at LAME `-q:a 0` (VBR ~235 kbps), the same quality as the desktop server's `yt-dlp --audio-quality 0`. `q:a 5` (the old value, ~124 kbps) was measured against the provider's own stream — opus 160 kbps, 48 kHz: spectral SNR only 8.7 dB between 5 and 10 kHz, i.e. the treble nearly as noisy as the signal, which is what « le son DJ est dégradé » described; `q0` raises the same SNR to ~20 dB. The source stream stays the ceiling (its cutoff is ~16.7 kHz). Both caches (desktop `cache/audio/.encoder`, device `cache/audio/encoder.stamp`) carry an encoder stamp and purge themselves **once** when the quality changes, otherwise already-cached tracks would keep the old sound forever.

- Tests: `cd mobile && npm test` (Jest, shell + navigation) and `npm run test:android` (instrumented `LocalServer` contract; needs a running emulator — the suite binds port 0, so it can run while the app itself listens on 18734).
- **Saving on the device**: a WebView downloads nothing (`<a download>` on a `blob:` URL is a no-op) and the embedded server has neither `/api/identify/save` nor `/api/identify/tagged-file`. `js/id3-write.js` therefore rewrites ID3v2 **in the page** and `js/mobile-save.js` posts the bytes: `POST /api/mobile-save` (Downloads via MediaStore) for Save local or an MP3 outside the folder, `POST /api/mobile-folder/write` to rewrite the document **in its original sub-folder** (old one deleted, `QueuePanel.renameLocal` keeps the row in sync). The identify dialog states that destination up front, read-only, above the final name. Playlist thumbnails read the tag by `Range` on `/api/mobile-folder/file` because `FolderLibrary.resolve` returns a streaming URL there, not a file — test `typeof file === 'string'` before `file.slice`, which strings also have.
- **Deliverable APK**: once a change is validated (tests and syntax checks green), the same pass refreshes `mobile/app-yt-mixer.apk` — the app is shipped from that file, never from an older build. `syncWebAssets` is wired into `preBuild`, so the web sources travel with the build: `cd mobile/android && ANDROID_HOME="$HOME/Library/Android/sdk" ./gradlew :app:assembleRelease`, copy `app/build/outputs/apk/release/app-release.apk` over `mobile/app-yt-mixer.apk`, then prove the copy: identical `shasum -a 256`, `apksigner verify --print-certs` showing the project DN (`CN=YT Music Web Mixer`, not `CN=Android Debug`), and the new asset readable inside the archive (`unzip -p … assets/web/…`). The APK stays untracked and is never committed; keep the previous build outside the repository.
- Android only: no iOS work, and `server/` stays the functional specification rather than code shipped in the APK.

## ❌ Forbidden Practices

- ❌ Connecting YouTube iframe to Web Audio API (impossible due to CORS/cross-origin).
- ❌ Attempting DSP processing (EQ, filters, analysis) in IFrame mode.
- ❌ Creating multiple `MediaElementAudioSourceNode` for the same `<audio>` element.
- ❌ Omitting `crossOrigin="anonymous"` on `<audio>` in DSP mode.
- ❌ Hardcoding API keys in source code.
- ❌ Adding frontend bundlers/frameworks (React, Vue, Vite, Webpack).
- ❌ Expanding backend scope beyond extraction, relay, and bounded audio caching.
- ❌ Storing user data anywhere other than `localStorage`.
- ❌ Promising frame-accurate sync or exact integer BPM detection.

## ⚠️ Known UI Limitations

- **IFrame Mode**: Volume crossfade only. No EQ, no visualizer, no tempo sync.
- **DSP Mode**: Full audio mixing features, but audio-only (no video display).
- **Dual Playback Load**: Simultaneous playback is CPU/network intensive; warn users on lower-end devices.
- **YouTube API Quota**: Data API v3 limited to 10,000 units/day (search = 100 units). Piped search avoids this quota.
- **Sync Micro-cuts**: Continuous sync seek causes slight audible buffering interruptions.

## 🔒 Local Backend Security Invariants

- Listen on `0.0.0.0` by default (`HOST`, exported by `start.sh` / `start.bat`) so a phone or tablet on the same LAN can open the app. Access is bounded by `restrictToPrivateNetwork`, the first middleware in `createApp()`: any peer outside loopback, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fe80::/10`, `fc00::/7` gets HTTP 403 `private-network-only`. Never expose this to the public Internet, and keep router port forwarding off.
- The old `validateLocalHost` / HTTP 421 filter is gone on purpose: a LAN request legitimately carries the Mac's IP as `Host`. Do not reintroduce a hostname check — the source-address filter plus `X-Local-Token` are the two layers.
- Use explicit static allowlist; never use `express.static(ROOT)`.
- No wildcard CORS on `/api`; keep `X-Local-Token` in memory only.
- `createApp()` must remain importable without starting the server; `startServer()` handles startup.
- Browser cookies are opt-in, cache is bounded, scratch slices to 10 min. Local files have no duration limit.
- See [`SECURITY.md`](SECURITY.md) for the full Content Security Policy rationale, the worker-src / blob: justification (Tone.js clock), local-host enforcement, and the token model.
