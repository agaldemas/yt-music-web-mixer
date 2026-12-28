# YT Music Web Mixer — Agent Guide

Dual-deck web DJ mixer: vanilla HTML/JS frontend, Express backend on port 5400 (`HOST` defaults to `0.0.0.0`, see `docs/project/security.en.md`). Three playback modes:
- **Local Backend (primary, DSP)**: audio extracted with `yt-dlp` (`/api/streams/:id`), relayed same-origin (`/api/audio/:id`), processed in the Web Audio graph (crossfade, 3-band EQ, DJ filter, spectrum/waveform, BPM, pitch/tempo, cue/loop).
- **Piped (fallback, DSP)**: public Piped instances, Web Audio if CORS permits.
- **YouTube IFrame (fallback, volume only)**: `setVolume()` crossfade, no DSP at all.

This file is an index, not a rule book. Open the page that owns the area you are about to touch.

| Page | Contents |
| --- | --- |
| `docs/project/product.en.md` | Coding principles and product goal: header menu, the two decks, SoundCloud, playlist and its popup, row thumbnails, metadata window, local library root, automatic mix, identification, save caps, sequencer. |
| `docs/project/engineering.en.md` | The eleven technical constraints, the architecture tree with every module's role, code conventions, how tests are run, known UI limitations. |
| `docs/project/security.en.md` | Local backend invariants: private-network filter, token model, static allowlist, cache bounds. Rationale in `SECURITY.md`. |
| `docs/project/mobile.en.md` | Android shell (`mobile/`): embedded loopback server, `AudioCache`, tests, APK deliverable and signing. |

- French mirrors: `docs/project/*.fr.md` — same content, keep both in step.
- Every page exists in both languages. Changing one and not its twin is a half-done doc.
- Task lists stay at the repository root (`*-tasks-list.md`, `<topic>-feature.md`); `SECURITY.md` and the two READMEs are not duplicated here.
- Project rules, traps and verification recipes — including how a validated change publishes the APK — live in the Hermes skill `yt-music-web-mixer`. Do not add them here: this file is meant to stay an index.
