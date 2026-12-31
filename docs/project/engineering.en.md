# Technical constraints, architecture, conventions, tests

## 🔴 Technical constraints


1. **No YouTube audio in Web Audio**: the IFrame API cannot supply an `AudioBuffer` or a `MediaElementAudioSourceNode` (cross-origin, no CORS) and Web Audio cannot connect to an iframe. IFrame mode is volume-only and gets no DSP (no EQ, filter, analysis, tempo sync).
2. **Equal-power crossfade**: `vA = cos(p·π/2)*100`, `vB = sin(p·π/2)*100` with `p = crossfade/100`; IFrame uses `player.setVolume(v)`, DSP uses `GainNode.gain.setTargetAtTime()` on the deck gains. A scheduled curve (`rampCrossfade`, `setValueCurveAtTime`) forbids any overlapping `setTargetAtTime` (NotSupportedError): `applyDeckGain` first cuts it in place with `cancelAndHoldAtTime` (value reached is kept), so the recalage landing a few ms before a fade ends never throws.
3. **Autoplay policy**: the `AudioContext` is unlocked with `ctx.resume()` on the first user gesture, and each deck carries a mute toggle whose default is « 🔊 Son activé ». The embedded SoundCloud widget starts muted internally; the deck unmutes it on `onReady`, so both decks come up with sound on, like the other modes.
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
                   youtube-description · youtube-chapters · messages · task-queue · paths
js/                app.js (bootstrap, global state) · config.js · i18n.js · mixer.js · settings-modal.js
  players/audio    youtube · soundcloud · audio-player · audio-engine · piped-streams · deck-mode
                   track-silence · track-waveform · visualizer · bpm-detector · scratch · media-buttons
  decks            deck-controls · deck-dj-controls · deck-playback · deck-runtime · deck-messages · message-send · search
  playlist         queue-panel · playlist-mix · playlist-covers · resume-position
  library/ID3      local-api · local-load · local-save · music-library · folder-library · id3 · id3-write
                   audio-info · identify-song · shazam-local · mobile-save · mp3-filename · mp3-slice
  mobile bridge    mobile-command-poll · mobile-debug-log · mobile-keepalive
  sequencer        sequencer-app · -config · -grid · -transport · -mix · -drumkit · -sound · -samples
                   -sample-track · -presets · factory-presets · user-presets · musicca-presets
  vendor/          tone.js (sequencer clock; the Shazam wasm lives in `assets/web/vendor` on Android)
```

- **`server/server.js`**: port 5400 (`process.env.PORT`), `HOST` 0.0.0.0. `createApp()` stays importable without starting the server; `startServer()` starts it. Endpoints: `GET /api/session` (token), `/api/health`, `/api/ready` (yt-dlp), `/api/streams/:id` (`yt-dlp -f ba -J`, Piped-compatible JSON pointing at `/api/audio/:id`), `/api/audio/:id` (same-origin relay with Range), `/api/meta/:id`, `/api/download/:id` (bounded cache).
- **`js/audio-engine.js`**: single shared `AudioContext`; deck graph `MediaElementAudioSourceNode → lowshelf 200 Hz → peaking 1 kHz → highshelf 4 kHz → DJ LP/HP filter → deckGain → AnalyserNode(2048) → masterGain → destination`. `applyCrossfade(p)`, `rampCrossfade(to, sec)`, `setEQ`, `setDjFilter`, `setMasterVolume`, `getAnalyser`, `clearDeckBuffer`.
- **`server/queue-store.js`**: the playlist is the only state shared by two windows. Every entry carries a `ver` token, bumped on each mutation; `PATCH`/`DELETE` accept `ifVer` and answer `409` with the fresh entry when the version changed. The client re-reads, warns, and replays **once** — never a loop.
- **`js/queue-panel.js`**: the popup is described by a **view-model** (`{ key, position, item, expanded, current, next, chapter, chapters }`) that `render()` reconciles by `data-key`: a recognised node is updated, never rebuilt. No other function touches rows — no `paint*`, no per-position cache.
- **`js/deck-playback.js`**: only three playback verbs — `play(intent)` (load, seek to cue, set the stop point, play, fade), `next(deck)` (chaining) and `stop(deck)` (pause + cleared stop point). Everything else loads without playing: `loadLocal(deck, { file, handle } | { url, name } | { file, path, cueAt, pause })` is THE local loader, and `loadQueueItemOnDeck` is only the policy (which source, which errors).
- **`js/playlist-mix.js`**: automatic A↔B mix — it owns the clock and the preload, `DeckRuntime` owns deck coordination (a takeover is `owner: 'manual'` plus `follow`). `order` is not a list of entries but a list of **plays**: `plan()` expands a compilation into one play per ticked track (its `start`/`end` bounds, `track: true`), so an unticked track simply does not exist in the scope. The selection is **re-read from the popup on every switch** (`nextIndex()` → `livePlay()`): unticking an entry, a compilation track, or changing the filter while the mix runs skips that play — even when it was already preloaded; `state.loaded` (the rank actually loaded on a deck) invalidates the preload and the free deck is reloaded with the right span. Nothing selected any more → `stop({ keepPlaying: true })`: the current track finishes, the mix disarms and the status says why. The label names the track, not the file, and "Mix n/N" counts plays.
- **`js/deck-runtime.js`**: "who plays what", in one place, and **a deck's source** (`setSource`: `sourceKind`, `videoIds`, `videoInfo`, `localFiles`, `localQueuePaths` now have a single writer); `next` carries a compilation's continuation (`{ position, chapterIndex }`), consumed by `DeckPlayback.next` — chaining is a property of the deck, not application state — one record per deck (`key` = `yt:<id>` / `sc:<id>` / `local:<path>`, `span` = requested range, `owner` = `manual`/`chain`), `keyOf()` as the **only** identity implementation, `find(key)`, a single subscription (`onChange`, used by the popup). Written **only** by `updateNowPlaying` (app.js) and by playback (`DeckPlayback.play`); no module guesses it.
- **`js/queue-panel.js`**: `entryKey(item)` relays to `DeckRuntime.keyOf`, the only identity of an entry (`window.QueuePanel.entryKey`, consumed by the mix). Three named index spaces, never confused: `entryIndex` (server rank, the only one a `PATCH`/`DELETE` accepts), `orderIndex` (mix scope) and the displayed rank (derived from `state.visiblePositions`). A compilation's expanded state follows the entry, not the rank.
- **`js/local-api.js`**: local session (`/api/session`, `X-Local-Token`) and a **single call envelope** `request(url, { method, body, timeoutMs, retries })` — 8 s timeout through `AbortController`, one retry on a replayable failure (network, timeout, 5xx, 429), typed result `{ ok, status, data, code, retryable }`, never throws. `authorizedFetch` stays exported for callers that do not need that policy.
- **`js/piped-streams.js`**: local `/api/streams/:id` first when served over HTTP(S), then the `PIPED_INSTANCES` cascade; best audio OPUS > M4A > WEBMA; in-memory cache with expiration.
- **`js/mixer.js`**: crossfader plus sync — instant sync seeks the lagging deck to the leader; continuous sync (opt-in) re-seeks above 0.5 s (IFrame) / 0.2 s (DSP) drift.
- **`js/search.js`**: states `idle | loading | results | error | no-results`; accepts search results or a direct URL/ID (`youtu.be`, `watch?v=`, `/shorts/`, `/embed/`, raw 11-char id).
- **`js/bpm-detector.js`**: 20–150 Hz energy peaks, median BPM 60–200 (±2–3); `syncBtoA()` moves `playbackRate` within ±8%.
- **`server/youtube-chapters.js`**: compilation structure. Three sources in that order: the MP3's `CHAP` frames (`readFileChapters` / `embedFileChapters`, 4 MiB head read, idempotent write), `chapters` from `yt-dlp -J`, then the description timestamps (`parseDescriptionChapters`, pure and tested in both orders). `GET /api/chapters/:id` returns the file's structure when the cached MP3 has one (source `file`, no network), otherwise analyses and stamps the cached file on the way; `GET /api/library/chapters?path=` reads a local library MP3; without `CHAP` it reads the YouTube id from the file's tags (`readFileYouTubeId`: `YTWM` comment, `purl`, plain URL), serves the video's structure and writes it into the file; 200 with `tracks: []` when there is none; `POST /api/chapters/:id/embed` no longer exists. `POST /api/queue/:index/chapters/resolve` **fills** it: the server reads the file, otherwise analyses, stamps `CHAP` into the MP3 then stores the structure on the entry, and answers `unchanged: true` when the entry already carries its tracks or there is nothing to structure. The client asks once per entry — the entry's `addedAt` is part of the key, so a compilation removed then re-added asks again — and never writes `chapters` to make tracks appear. `PATCH /api/queue/:index/chapters` stores the structure on the **entry** (now the only client write, to tick or untick a track): tracks are never playlist rows, so `visiblePositions`, `syncIncludeVisible` and `renderMixUi` keep counting entries. Chapter rows carry `.queue-chapter-row`, never `.queue-row`, and the title keeps layout priority over the time block (flex-wrap, no ellipsis). The metadata window lists the tracks read-only. One writer: `js/id3-write.js` (`chapters`/`readChapters`). Playback: a `▶` on a track sets `track: true` and plays that span alone (`PlaylistMix.stop({ keepPlaying: true })`, never `adopt()`); `deckHoldingItem()` reuses the deck already holding the file so no source is reloaded, `AudioEngine.fadeDeck(deck, 0|1, 1.2)` fades the outgoing then the incoming track on the same deck, and `app.js` `stopAtTick` calls `QueuePanel.advanceTrackChain(deck)` 1.2 s before the end, which loads the next track on the **other** deck through `DeckPlayback.chainTrack()` and ramps the crossfader over the same 1.2 s.
- **`js/youtube.js`**: IFrame API wrapper. One deck is one frame: a leftover frame from a partial teardown is removed before `YT.Player` gets the element id (two widgets on the same id steal each other's messages), a missing container raises an explicit error instead of creating an orphan widget posting into the void, and `dispose()` removes the frame it created. The player is still built by `YT.Player(id, { videoId, playerVars })`: building the iframe ourselves and passing the element triggers `embedder.identity.missing.referrer` (the frame lacks the identity parameters YouTube adds, `forigin`/`vfy`).
- **`js/resume-position.js`**: playback position resume across reloads. Per deck, `lastSeekA/B` stores `{ id, t }` — the id is part of the key, so a new track never inherits the previous position. Nothing is stored at the start of a track nor past `duration − 3 s` (the track is done, not to be resumed). It never restarts playback on its own: boot passes the `restore` object to `DeckMode.createDeckPlayer`, which seeks to it on `onReady`, **paused** (autoplay policy). Saved every 5 s, on `pagehide`, `beforeunload` and `visibilitychange:hidden` — a tab or WebView killed without unload keeps at most 5 s of drift.
- **`js/app.js`**: orchestration, startup auto-detection, `localStorage` persistence (`youtubeApiKey`, `lastVideoIdA/B`, `lastSeekA/B` — through `ResumePosition` —, `playerMode`, EQ/filter/pitch/cue/loop settings).

## 📜 Code conventions


- Vanilla JavaScript, zero frontend dependency (except the vendored Tone.js used by the sequencer).
- Naming: `camelCase` for variables/functions, `UPPER_SNAKE` for constants.
- State: a single global `window.state` owned by `app.js`; modules receive their dependencies through `init(deps)` or read documented globals.
- Source-code comments in English, code and identifiers in English; user-facing copy belongs in `locales/` (fr + en). No `console.log` in production.

## 🧪 Testing


- After any change: `npm test` (62 suites via `tests/run-all.js`) and `npm run check:syntax`; add `npm run i18n:check` when locale files change.
- A new `test_*.js` only runs once registered in `tests/run-all.js`; `tests/README.md` catalogues them. Every fixed incident leaves an assertion that fails without the fix.
- Browser/API changes: smoke-test the live app. Start the server yourself on a free port (5410 is the usual choice), never start, kill or reuse a server someone else runs; stop only the PID you started.

## ⚠️ Known UI limitations


- **Dual playback load**: two streams at once is CPU/network heavy; warn users on low-end devices.
- **YouTube API quota**: Data API v3 is limited to 10 000 units/day (search = 100 units); Piped search avoids the quota.
- **Sync micro-cuts**: continuous sync re-seeking can cause a brief audible buffer.