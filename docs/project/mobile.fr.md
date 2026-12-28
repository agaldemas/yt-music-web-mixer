# Application Android (`mobile/`)

## 📱 Application Android (`mobile/`)


Une coque React Native 0.89.1 (`mobile/App.tsx`) héberge la même UI web dans une `WebView` servie par un serveur loopback NanoHTTPD embarqué (`LocalServer.kt`, `127.0.0.1:18734`). Architecture, schémas et contrat HTTP : `docs/mobile-architecture.md` ; état et routes restantes : `mobile-app-tasks-list.md`.

- La WebView charge `http://localhost:18734/index.html` — `localhost`, jamais `127.0.0.1` : YouTube rejette les origines loopback numériques (erreur iframe 150).
- `mobile/scripts/sync-web-assets.sh` copie les sources web dans `assets/web` à chaque build (`preBuild`), et cette copie est git-ignorée — ne jamais éditer `assets/web` à la main.
- `AudioCache.kt` transforme un id vidéo en MP3 en cache avec yt-dlp (Python 3.13 via Chaquopy, wheel d'extracteur épinglée dans `assets/python/`) et ffmpeg (`dev.ffmpegkit-maintained:ffmpeg-kit-audio`), encodé en LAME `-q:a 0` (VBR ~235 kbps, comme le `--audio-quality 0` du desktop). L'encodage démarre pendant le téléchargement (le fichier en croissance est relayé dans une socket loopback lue par ffmpeg), avec repli sur un ré-encodage complet si le flux casse. Les deux caches (`cache/audio/.encoder`, `cache/audio/encoder.stamp`) portent un tampon d'encodeur et se purgent **une fois** quand la qualité change.
- Les vignettes de playlist lisent le tag par `Range` sur `/api/mobile-folder/file` parce que `FolderLibrary.resolve` y rend une URL de streaming, pas un fichier — tester `typeof file === 'string'` avant `file.slice`, que les chaînes possèdent aussi.
- Tests : `cd mobile && npm test` (Jest, coque + navigation) et `npm run test:android` (contrat instrumenté de `LocalServer`, nécessite un émulateur démarré — la suite se lie au port 0, elle tourne donc pendant que l'app écoute sur 18734).
- **APK livrable** : une fois un changement validé (tests et syntaxe verts), la même passe rafraîchit `mobile/app-yt-mixer.apk` — l'app part de ce fichier, jamais d'un build plus ancien : `cd mobile/android && ANDROID_HOME="$HOME/Library/Android/sdk" ./gradlew :app:assembleRelease`, copier `app/build/outputs/apk/release/app-release.apk` par-dessus `mobile/app-yt-mixer.apk`, puis prouver la copie : `shasum -a 256` identiques, `apksigner verify --print-certs` montrant le DN du projet (`CN=YT Music Web Mixer`, pas `CN=Android Debug`), et le nouvel asset lisible dans l'archive (`unzip -p … assets/web/…`). L'APK reste non suivi et n'est jamais commité ; conserver le build précédent hors du dépôt.
- Les builds release sont signés avec une clé dédiée gardée hors du dépôt (`YTWM_RELEASE_*` dans `~/.gradle/gradle.properties`, repli sur `debug.keystore`).
- Android seulement : aucun travail iOS, et `server/` est la spécification fonctionnelle, pas du code embarqué dans l'APK.
