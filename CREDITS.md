# CREDITS

Credits for bundled assets, external tools, and online services used by
YT Music Web Mixer. See each entry for its source and license where known.

---

## 🥁 Drum samples (`assets/sounds/drums/`)

All drum samples in `assets/sounds/drums/acoustic/` and
`assets/sounds/drums/electronic/` are sourced from the
[stayves/air-drums](https://github.com/stayves/air-drums) project, which
itself credits two upstream sources:

### Acoustic kit — `acoustic/`

- **Source**: [TidalCycles / Dirt-Samples](https://github.com/tidalcycles/Dirt-Samples) — `gretsch/` subdirectory
- **Original kit**: Gretsch acoustic drum kit (kick, snare, hihat, toms, ride, crash)
- **License**: **CC0 1.0 (public domain dedication)**
- **Files**: `kick.wav`, `snare-hard.wav`, `snare-brush.wav`, `hihat-closed.wav`,
  `hihat-open.wav`, `tom-hi.wav`, `tom-lo.wav`, `tom-mid.wav` (alias of
  `electronic/tom-mid.wav` — see note below), `ride.wav`, `crash.wav`,
  `tom-brush-hi.wav`, `tom-brush-lo.wav`
- **Renaming**: `013_kick.wav` → `kick.wav`, `019_ridecymbal.wav` → `ride.wav`, etc.

### Electronic kit — `electronic/`

- **Source**: [oramics / sampled](https://github.com/oramics/sampled) — `DM/LM-2` subdirectory
- **Original kit**: LM-2 drum machine samples (Classic Roland TR-808-style)
- **License**: **Public Domain**
- **Files**: `kick.wav`, `snare.wav`, `clap.wav`, `hihat-closed.wav`,
  `hihat-open.wav`, `tom-hi.wav`, `tom-mid.wav`, `tom-lo.wav`, `crash.wav`, `ride.wav`
- **Renaming**: `snare-h.wav` → `snare.wav`, `tom-h/m/l` → `tom-hi/mid/lo`, etc.

### Note on `acoustic/tom-mid.wav`

The Gretsch acoustic source does not provide a discrete mid-tom sample (it
ships only `tom-hi.wav` and `tom-lo.wav` plus brush variants). The
`acoustic/tom-mid.wav` file in this repository is a copy of
`electronic/tom-mid.wav` (LM-2 drum machine, public domain) used as a
stand-in so the 9-track sequencer (Kick, Snare, HC, HO, T-Hi, T-Mid,
T-Lo, Crash, Ride) has a distinct mid-tom sample in the acoustic kit.
If you want strict 100% Gretsch samples, replace
`acoustic/tom-mid.wav` with a pitch-shifted version of `tom-hi.wav` or
`tom-lo.wav`.

---

## 🖼️ Drum kit background image (`battery-set-above.jpeg`)

The top-down drum kit view used in `sequencer.html` is a stock
photograph. **Origin not yet attributed.** If you know the original
photographer, please open a PR to add credit here. If this is your
photograph and you want a specific license, please contact the
maintainers.

---

## 🎵 Tone.js (`js/vendor/tone.js`)

- **Source**: https://github.com/Tonejs/Tone.js
- **Version**: 14.7.77
- **License**: MIT
- Vendored locally to comply with the project's Content Security Policy
  (`script-src 'self'` blocks the unpkg.com CDN by design).

---

## 📦 stayves/air-drums

The drum samples in this project were retrieved from
[stayves/air-drums](https://github.com/stayves/air-drums) (see its
`assets/audio/CREDITS.md`), which packaged the original CC0/PD sources
above with renamed files for web use. We thank stayves for that
intermediary work.

---

## External tools and services

- **[yt-dlp](https://github.com/yt-dlp/yt-dlp)** — maintained by the yt-dlp contributors.
  The local server uses a separately installed copy for SoundCloud search and
  for metadata and DJ audio extraction from YouTube and SoundCloud. Upstream
  source license: [The Unlicense](https://github.com/yt-dlp/yt-dlp/blob/master/LICENSE).
- **Shazam** — primary local-track recognition. The mixer sends a locally generated Shazam signature (not the MP3) to Shazam’s undocumented public discovery endpoint and receives metadata plus an artwork URL hosted by Apple’s `mzstatic.com` CDN. This reverse-engineered integration is unofficial and has no availability guarantee; its endpoint or terms may change.
- **Chromaprint (`fpcalc`)** — separately installed command-line tool used to fingerprint the local MP3 only when Shazam returns no match and AcoustID fallback is configured. It is not bundled with the application.
- **[AcoustID Web Service](https://acoustid.org/webservice)** — optional fallback, free for non-commercial use. It receives only the Chromaprint fingerprint and duration, never the source MP3. The application key is registered at https://acoustid.org/new-application; a personal user key is optional through December 31, 2026 and required from January 1, 2027 (https://acoustid.org/api-key).
- **[MusicBrainz Web Service](https://musicbrainz.org/doc/MusicBrainz_API) and [Cover Art Archive](https://coverartarchive.org/)** — enrich AcoustID recording matches with metadata and artwork. The external metadata and artwork remain subject to their respective services’ terms.
- **`shazamio-core`** — npm dependency used to generate Shazam-compatible signatures locally from MP3 bytes. Source: https://github.com/inrixia/shazamio-core. Upstream license: MIT.
- **YouTube** — the [IFrame Player API](https://developers.google.com/youtube/iframe_api_reference)
  provides embedded playback, and the [YouTube Data API v3](https://developers.google.com/youtube/data)
  provides optional search with a user-supplied API key.
- **SoundCloud** — the [Widget API](https://developers.soundcloud.com/docs/api/html5-widget)
  provides embedded playback in SoundCloud mode.

The embedded players are loaded from their respective services, not bundled
in this repository. Media and artwork accessed through these services are
not covered by the mixer’s license. YT Music Web Mixer is not affiliated with
or endorsed by YouTube or SoundCloud.

---

## 🛠️ Modified or original work

The mixer UI, audio engine, server integration, sequencer, scratch
implementation, ID3/cover embedding, Piped fallback integration, and CSS
themes are original work by the YT Music Web Mixer contributors and are
covered by this project's license.
