# Android app (`mobile/`)

## 📱 Android app (`mobile/`)


A React Native 0.89.1 shell (`mobile/App.tsx`) hosts the same web UI in a `WebView` served by an embedded NanoHTTPD loopback server (`LocalServer.kt`, `127.0.0.1:18734`). Architecture, diagrams and HTTP contract: `docs/mobile-architecture.md`; status and remaining routes: `mobile-app-tasks-list.md`.

- The WebView loads `http://localhost:18734/index.html` — `localhost`, never `127.0.0.1`: YouTube rejects numeric loopback origins (iframe error 150).
- **Edge-to-edge drawing (Android 15+)**: the system forces content under the status bar and the gesture bar. `MixerScreen` therefore applies `useSafeAreaInsets()` as `paddingTop`/`paddingBottom` on the container — without those margins the app header, and with it the title that opens the About window, sat under the clock and could not be tapped. `mobile/__tests__/App.test.tsx` pins both paddings.
- `mobile/scripts/sync-web-assets.sh` copies the web sources into `assets/web` on every build (`preBuild`), and that copy is git-ignored — never edit `assets/web` by hand.
- `AudioCache.kt` turns a video id into a cached MP3 with yt-dlp (Python 3.13 through Chaquopy, extractor wheel pinned in `assets/python/`) and ffmpeg (`dev.ffmpegkit-maintained:ffmpeg-kit-audio`), encoded at LAME `-q:a 0` (VBR ~235 kbps, like the desktop `--audio-quality 0`). The encode starts during the download (the growing file is relayed through a loopback socket that ffmpeg reads), and falls back to a whole-file re-encode if the stream breaks. Both caches (`cache/audio/.encoder`, `cache/audio/encoder.stamp`) carry an encoder stamp and purge **once** when the quality changes.
- Playlist thumbnails read the tag by `Range` on `/api/mobile-folder/file` because `FolderLibrary.resolve` returns a streaming URL there, not a file — test `typeof file === 'string'` before `file.slice`, which strings also have.
- Tests: `cd mobile && npm test` (Jest, shell + navigation) and `npm run test:android` (instrumented `LocalServer` contract, needs a running emulator — the suite binds port 0, so it runs while the app listens on 18734).
- **Deliverable APK**: once a change is validated (tests and syntax green), the same pass refreshes `mobile/app-yt-mixer.apk` — the app ships from that file, never from an older build: `cd mobile/android && ANDROID_HOME="$HOME/Library/Android/sdk" ./gradlew :app:assembleRelease`, copy `app/build/outputs/apk/release/app-release.apk` over `mobile/app-yt-mixer.apk`, then prove the copy: identical `shasum -a 256`, `apksigner verify --print-certs` showing the project DN (`CN=YT Music Web Mixer`, not `CN=Android Debug`), and the new asset readable inside the archive (`unzip -p … assets/web/…`). The APK stays untracked and is never committed; keep the previous build outside the repository.
- Release builds are signed with a dedicated key kept outside the repository (`YTWM_RELEASE_*` in `~/.gradle/gradle.properties`, fallback to `debug.keystore`).
- Android only: no iOS work, and `server/` is the functional specification, not code shipped in the APK.
