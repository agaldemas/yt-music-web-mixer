# YT Music Web Mixer — Guide des agents

Mixeur DJ web double platine : frontend HTML/JS vanilla, backend Express sur le port 5400 (`HOST` vaut `0.0.0.0` par défaut, voir Sécurité). Trois modes de lecture :
- **Backend local (principal, DSP)** : audio extrait avec `yt-dlp` (`/api/streams/:id`), relayé en same-origin (`/api/audio/:id`), traité dans le graphe Web Audio (crossfade, EQ 3 bandes, filtre DJ, spectre/forme d'onde, BPM, pitch/tempo, cue/boucle).
- **Piped (repli, DSP)** : instances Piped publiques, Web Audio si le CORS le permet.
- **YouTube IFrame (repli, volume seul)** : crossfade par `setVolume()`, aucun DSP.

## 📋 Principes de codage

- **KISS / YAGNI** : la solution la plus simple qui marche ; une fonctionnalité seulement si elle est demandée ou prouvée nécessaire.
- **DRY / SRP / ISP** : une responsabilité par module ; `js/audio-player.js` et `js/youtube.js` exposent la même interface de lecteur.

## 🎯 Objectif produit

- Le menu d'en-tête choisit **YouTube** (`iframe`), **SoundCloud** (`soundcloud`) ou **DJ** (`piped`) pour les deux platines ; les deux lecteurs embarqués se mixent au volume seulement, DJ mixe une source par platine (YouTube, SoundCloud, fichier local) à travers le graphe Web Audio partagé.
- Deux platines côte à côte, **A** (gauche) et **B** (droite), chacune avec son lecteur, sa barre de recherche et sa bande Playlist ; barre d'outils inférieure avec le **crossfader A↔B** (0=A, 50=équilibré, 100=B), le transport (lecture/pause, sync, volume master) et les contrôles DSP (EQ 3 bandes, filtre balayage, pitch/tempo, BPM, points cue, boucles, visualiseur).
- **SoundCloud** (`js/soundcloud.js`) exige le backend local et `yt-dlp` pour la recherche et la résolution des pistes. En DJ, il utilise le même cache MP3 authentifié et la même route Range (`/api/audio/:id?src=sc`) ; `ffmpeg` et `ffprobe` sont requis et les pistes en aperçu seul ne sont pas mises en cache. La bascule par platine `YT ↔ SC` change le catalogue de recherche sans changer la piste chargée. État : `souncloud-integration-tasks.md`.
- **Playlist** (`js/queue-panel.js`, popup `♫ Playlist`, côté serveur `cache/queue.json`) : entrées ordonnées (`src: 'yt' | 'sc' | 'local'`) avec un cue de début et un cue de fin, export/import JSON. Chaque ligne porte une case d'inclusion (cochée par défaut) : décochée, l'entrée reste dans la liste mais est ignorée par le mix et par la tête de playlist des platines (`PATCH /api/queue/:index`).
- **Vignettes des lignes — un seul résolveur** (`js/playlist-covers.js`) : une entrée distante affiche son `thumbnailUrl` (une entrée YouTube qui n'en a pas déduit `i.ytimg.com/vi/<id>/mqdefault.jpg`) ; un MP3 local affiche son APIC ID3, lu par le handle du dossier navigateur quand il existe, sinon par la bibliothèque du backend (`/api/library/file`, HTTP Range) ; `js/audio-info.js` lit la même source pour la fiche technique (tester `typeof file === 'string'` avant `slice` : sur Android `FolderLibrary.resolve` rend une URL de streaming, et les chaînes ont aussi `slice`). Le handle navigateur ne survit pas à un rechargement, donc `QueuePanel` le redemande silencieusement au démarrage et au clic sur ♫ Playlist (geste utilisateur), puis repeint les lignes déjà construites ; `PlaylistCovers.retryMisses()` oublie les verdicts « aucune pochette » devenus faux.
- **Fenêtre Métadonnées** (`#queue-info-modal`) : `.queue-info-top` est une grille de deux colonnes égales — champs du titre jusqu'à `Piste` à gauche, vignette à 90 % de la colonne de droite (depuis `PlaylistCovers` pour un fichier local, la miniature de la source sinon) — et `.queue-info-bottom` porte description, commentaires et métadonnées libres sur une seule colonne pleine largeur.
- **Racine de la bibliothèque locale** (`server/library.js`) : `MUSIC_ROOT` / `limits.musicRoot`, sinon le volume où se résolvent les chemins de `cache/queue.json`, sinon l'unique dossier contenant un `playlist.json` (un volume *ou l'un de ses sous-dossiers de premier niveau*, le dossier choisi étant le plus souvent `/Volumes/DISQUE/Artiste`), sinon — plusieurs candidats — celui dont les entrées recoupent `cache/queue.json`. Une égalité n'est jamais devinée : la route répond alors « aucun dossier ».
- **Mix automatique** (`▶ Lancer le mix`, `js/playlist-mix.js`, mode DJ seulement) : alterne A→B→A avec un fondu equal-power de 1 à 15 s, en préchargeant l'entrée suivante en pause sur la platine libre. Il mesure chaque entrée avant de la jouer (`js/track-silence.js`) : le silence de tête est sauté (jusqu'à 30 s) et la vraie fin vient du spectre (un fade-out reste audible au-dessus de n'importe quel seuil de silence), donc le fondu démarre à `fin audible − fondu` et la bascule est planifiée sur son échéance. Les bornes mesurées sont réécrites en `cueAt`/`cueEndAt` avec un drapeau `cueFit` : une entrée ajustée est jouée telle quelle, jamais re-mesurée, et bouger les curseurs à la main remet le drapeau à zéro.
- **Le mix boucle** : après la dernière entrée de son périmètre, il refait un fondu vers la première, indéfiniment — une playlist d'une seule entrée rejoue simplement A→B→A. Seul `■ Arrêter le mix` l'arrête.
- **Le mix démarre sur ce qui joue déjà** : `start()` cherche une entrée de playlist qu'une platine joue (`playingEntry()`, côté crossfader quand les deux jouent) et passe la main à `resumeFrom()` ; cette piste continue intacte sur sa platine comme tête du mix, et l'entrée suivante est préchargée sur l'autre platine. Si rien de la playlist ne joue, le mix démarre sur la première ligne.
- **Les éditions de playlist ne touchent jamais la lecture** : seuls le `▶` et le `>>` d'une ligne changent ce qu'on entend. `clearAll()` désarme le mix avec `PlaylistMix.stop({ keepPlaying: true })` — la platine de tête et la platine entrante d'un fondu continuent, la sortante n'est mise en pause qu'une fois sa courbe déjà planifiée arrivée à zéro.
- Le champ de recherche de la popup est un **périmètre** de lecture, pas un filtre d'affichage : `QueuePanel.matchesQuery`/`query()` restreignent le mix, `>>`, les bandes et la tête de playlist aux entrées correspondantes ; le mix fige la requête à son lancement (`Mix 3/49 filtrés « salif »`) et **verrouille** le champ tant qu'il tourne (`syncSearchLock` ; `setQuery` refuse une valeur modifiée).
- `>>` (`next`) joue l'entrée suivante par le même chemin que le `▶` d'une ligne (platine libre, fondu). Le bouton d'en-tête **`♫ Playlist`** passe au rouge (`.header-btn.is-mixing`, même teinte que `■ Arrêter le mix`) pendant que le mix tourne, popup ouverte ou fermée — seul témoin du mix hors de la popup ; la bande Playlist de chaque platine montre l'entrée à venir et disparaît quand la liste est vide.
- Entrées locales : `src: 'local'` avec un `path` relatif dans un dossier choisi via `js/folder-library.js` ; un fichier local l'emporte toujours sur une référence distante ; `📁 Depuis dossier` reconstruit la playlist et écrit `playlist.json` dans ce dossier.
- La popup suit la lecture : la ligne de l'entrée en cours est surlignée (`.queue-row.is-mixing`) et amenée à l'écran une fois quand elle change — même hors des 120 lignes construites d'une liste de 1 500 entrées (`paintMixRows` peint ce qui existe, `followPlayingRow` reconstruit la fenêtre) ; à l'ouverture, la popup l'aligne en haut (`block: 'start'`).
- **Identification** (`js/identify-song.js` + `server/routes/identify.js`) : locale, pour MP3 et tout format audio ; l'écriture des tags est réservée au MP3, et chaque champ reste modifiable (avant ou après une correspondance). La boîte de dialogue annonce d'emblée le dossier de destination, en lecture seule, au-dessus du nom final : c'est là que le MP3 est réécrit sous le nouveau nom, l'ancien fichier supprimé. Une sauvegarde ne réécrit que les tags réellement modifiés, remplace la pochette si elle est fournie (fichier ou URL HTTPS), puis met la playlist à jour. Tout passe par un seul crochet, `afterSave()` : toute platine tenant ce fichier (par `lastLocalPath` ou `localQueuePaths`, ancien ou nouveau chemin) prend le nouveau titre/artiste/pochette, `PlaylistCovers.forget()` jette la vignette en cache et `QueuePanel.invalidate()` reconstruit les lignes (`path`, `uploader` et `thumbnailUrl` font partie de la signature de rendu). Une piste locale servie par URL (`/api/library/file`, `/api/mobile-folder/file`) lit sa tête ID3 au chargement (`readUrlTags()` dans `js/audio-player.js`), donc la platine affiche le titre et la pochette taggés au lieu du nom de fichier et de ♪.
- **Identifier sur Android** : le serveur embarqué n'expose ni `/api/identify` ni `fpcalc`. `js/shazam-local.js` calcule la signature Shazam de 12 s dans la WebView (wasm `shazamio-core` dans `assets/web/vendor`) et `POST /api/shazam-lookup` ne transporte que la signature ; les tags sont réécrits **dans la page** par `js/id3-write.js`, avec les mêmes règles que `server/media.js` (version conservée, v2.3 UTF-16/TYER, v2.4 UTF-8, frames et pochette tierces intactes). Les octets sortent par `POST /api/mobile-folder/write` (réécrit dans son sous-dossier d'origine, ancien document supprimé, `QueuePanel.renameLocal` synchronise playlist et platine) ou `POST /api/mobile-save` (Downloads/MediaStore). La pochette voyage par `GET /api/mobile-artwork?url=` — les serveurs de pochettes n'envoient pas d'en-tête CORS. `identify.saveDesktopOnly` ne reste que pour un tag non réécrivable (ID3v2.2, `unsync`) ; le chemin est choisi sur `capabilities.shazamLookup`.
- **Limites et transports de sauvegarde** : un seul plafond de pochette, `MAX_ARTWORK_BYTES` (`server/media.js`, 16 Mio), importé par la route. `/api/identify/save` prend du JSON (limite 24 Mo, base64 incluse) ; `/api/identify/tagged-file` prend un corps tramé `application/x-ytwm-tagged` (`uint32 BE` = longueur du JSON, JSON, audio) pour ne jamais dépendre de la limite d'en-tête HTTP d'environ 16 Ko.
- **Séquenceur** : un séquenceur à pas de 17 pistes de batterie (`js/sequencer-*.js`, Tone.js depuis `js/vendor/`, horloge dans `js/sequencer-transport.js`). 100 % statique — aucune route serveur, aucun changement dans `server/` ; il tourne depuis `file://` comme depuis le backend.

## 🔴 Contraintes techniques

1. **Aucun audio YouTube dans Web Audio** : l'API IFrame ne peut fournir ni `AudioBuffer` ni `MediaElementAudioSourceNode` (cross-origin, pas de CORS) et Web Audio ne peut pas se connecter à une iframe. Le mode IFrame est volume seul et n'a aucun DSP (ni EQ, ni filtre, ni analyse, ni sync tempo).
2. **Fondu equal-power** : `vA = cos(p·π/2)*100`, `vB = sin(p·π/2)*100` avec `p = crossfade/100` ; IFrame utilise `player.setVolume(v)`, le DSP utilise `GainNode.gain.setTargetAtTime()` sur les gains de platine. Une courbe programmée (`rampCrossfade`, `setValueCurveAtTime`) interdit tout `setTargetAtTime` qui la chevauche (NotSupportedError) : `applyDeckGain` la coupe d'abord sur place avec `cancelAndHoldAtTime` (la valeur atteinte est conservée, donc pas de clic), et le recalage qui tombe quelques ms avant la fin d'un fondu ne jette plus.
3. **Politique d'autoplay** : les lecteurs démarrent muets, avec un bouton « Activer le son » explicite par platine ; en DSP, débloquer l'`AudioContext` avec `ctx.resume()` au premier geste utilisateur.
4. **Recherche sans clé codée en dur** : clé API YouTube Data fournie par l'utilisateur dans `localStorage`, recherche Piped sans clé (`/search?q=…&filter=videos`) en cascade, ou URL/ID manuel. Ne jamais coder de clé en dur.
5. **Frontend vanilla** : ni bundler, ni framework (React, Vue, Vite, Webpack sont exclus) ; HTML + `<script>` dans `js/`. Un seul `AudioContext` partagé pour toutes les platines, jamais un par platine.
6. **Plomberie DSP** : le relais same-origin `/api/audio/:id` garde l'analyseur non tainté (le repli Piped utilise les URLs proxifiées si disponibles). L'élément `<audio>` a besoin de `crossOrigin="anonymous"` et ne peut être connecté à `createMediaElementSource` qu'**une seule fois** — au changement de piste, poser `audio.src` sur l'élément existant, jamais recréer le nœud. Sur 403/410, le backend local rafraîchit l'URL CDN ; le mode Piped appelle `PipedStreams.refreshStream(videoId)` et restaure `currentTime`. Le DSP est audio seul (aucun rendu vidéo) et `preservesPitch` (avec les préfixes `moz`/`webkit`) reste actif quand on change `playbackRate`.
7. **Transparence dual-mode** : bascule automatique entre DSP et IFrame, badge de mode par platine, contrôles DSP masqués en mode IFrame.
8. **Hébergement** : `file://` ne supporte que le mode IFrame minimal (et le séquenceur) ; le backend Express est requis pour le DSP.
9. **Persistance** : les données utilisateur vivent dans `localStorage` uniquement. Le backend ne possède que son cache borné (`cache/audio`, `cache/queue.json`).
10. **Périmètre** : le backend extrait, relaie et met en cache l'audio — rien de plus.
11. **Aucune promesse fausse** : ne jamais annoncer une synchronisation à la frame ni une détection de BPM exacte à l'unité (le BPM est à ±2–3, la sync dérive de 50–500 ms).

## 📁 Architecture

```
index.html · css/styles.css · package.json · start.sh / start.bat
server/            server.js (createApp + startServer) · config.js · middleware.js
                   routes/: audio, identify, library, messages, queue, soundcloud, static, system, youtube
                   extract · media · library · queue-store · queues · cache-manager · prefetch
                   progress · music-recognition · soundcloud(-service) · youtube-meta
                   youtube-description · messages · task-queue · paths
js/                app.js (bootstrap, état global) · config.js · i18n.js · mixer.js · settings-modal.js
  players/audio    youtube · soundcloud · audio-player · audio-engine · piped-streams · deck-mode
                   track-silence · track-waveform · visualizer · bpm-detector · scratch · media-buttons
  decks            deck-controls · deck-dj-controls · deck-playback · deck-messages · message-send · search
  playlist         queue-panel · playlist-mix · playlist-covers
  library/ID3      local-api · local-load · local-save · music-library · folder-library · id3 · id3-write
                   audio-info · identify-song · shazam-local · mobile-save · mp3-filename · mp3-slice
  mobile bridge    mobile-command-poll · mobile-debug-log · mobile-keepalive
  sequencer        sequencer-app · -config · -grid · -transport · -mix · -drumkit · -sound · -samples
                   -sample-track · -presets · factory-presets · user-presets · musicca-presets
  vendor/          tone.js (horloge du séquenceur ; le wasm Shazam vit dans `assets/web/vendor` sur Android)
```

- **`server/server.js`** : port 5400 (`process.env.PORT`), `HOST` 0.0.0.0. `createApp()` reste importable sans démarrer le serveur ; `startServer()` le démarre. Routes : `GET /api/session` (jeton), `/api/health`, `/api/ready` (yt-dlp), `/api/streams/:id` (`yt-dlp -f ba -J`, JSON compatible Piped pointant vers `/api/audio/:id`), `/api/audio/:id` (relais same-origin avec Range), `/api/meta/:id`, `/api/download/:id` (cache borné).
- **`js/audio-engine.js`** : `AudioContext` unique et partagé ; graphe par platine `MediaElementAudioSourceNode → lowshelf 200 Hz → peaking 1 kHz → highshelf 4 kHz → filtre DJ LP/HP → deckGain → AnalyserNode(2048) → masterGain → destination`. `applyCrossfade(p)`, `rampCrossfade(to, sec)`, `setEQ`, `setDjFilter`, `setMasterVolume`, `getAnalyser`, `clearDeckBuffer`.
- **`js/piped-streams.js`** : `/api/streams/:id` local d'abord quand l'app est servie en HTTP(S), puis la cascade `PIPED_INSTANCES` ; meilleur audio OPUS > M4A > WEBMA ; cache mémoire avec expiration.
- **`js/mixer.js`** : crossfader plus sync — le sync instantané recale la platine en retard sur la meneuse ; le sync continu (optionnel) recale au-delà de 0,5 s (IFrame) / 0,2 s (DSP) de dérive.
- **`js/search.js`** : états `idle | loading | results | error | no-results` ; accepte des résultats de recherche ou une URL/ID directe (`youtu.be`, `watch?v=`, `/shorts/`, `/embed/`, id brut de 11 caractères).
- **`js/bpm-detector.js`** : pics d'énergie 20–150 Hz, BPM médian 60–200 (±2–3) ; `syncBtoA()` déplace `playbackRate` dans ±8 %.
- **`js/app.js`** : orchestration, détection automatique au démarrage, persistance `localStorage` (`youtubeApiKey`, `lastVideoIdA/B`, `lastSeekA/B`, `playerMode`, réglages EQ/filtre/pitch/cue/boucle).

## 📜 Conventions de code

- JavaScript vanilla, aucune dépendance frontend (sauf Tone.js vendorisé pour le séquenceur).
- Nommage : `camelCase` pour variables/fonctions, `UPPER_SNAKE` pour les constantes.
- État : un seul `window.state` global possédé par `app.js` ; les modules reçoivent leurs dépendances par `init(deps)` ou lisent des globales documentées.
- Commentaires de code en anglais, code et identifiants en anglais ; les textes destinés à l'utilisateur vont dans `locales/` (fr + en). Aucun `console.log` en production.

## 🧪 Tests

- Après tout changement : `npm test` (62 suites via `tests/run-all.js`) et `npm run check:syntax` ; ajouter `npm run i18n:check` quand les fichiers de langue changent.
- Un nouveau `test_*.js` ne tourne qu'une fois inscrit dans `tests/run-all.js` ; `tests/README.md` les catalogue. Chaque incident corrigé laisse une assertion qui échoue sans le correctif.
- Changements navigateur/API : smoke-test de l'app en direct. Démarrer soi-même le serveur sur un port libre (5410 est le choix habituel), ne jamais démarrer, tuer ni réutiliser un serveur lancé par quelqu'un d'autre ; arrêter uniquement le PID qu'on a démarré.

## 📱 Application Android (`mobile/`)

Une coque React Native 0.89.1 (`mobile/App.tsx`) héberge la même UI web dans une `WebView` servie par un serveur loopback NanoHTTPD embarqué (`LocalServer.kt`, `127.0.0.1:18734`). Architecture, schémas et contrat HTTP : `docs/mobile-architecture.md` ; état et routes restantes : `mobile-app-tasks-list.md`.

- La WebView charge `http://localhost:18734/index.html` — `localhost`, jamais `127.0.0.1` : YouTube rejette les origines loopback numériques (erreur iframe 150).
- `mobile/scripts/sync-web-assets.sh` copie les sources web dans `assets/web` à chaque build (`preBuild`), et cette copie est git-ignorée — ne jamais éditer `assets/web` à la main.
- `AudioCache.kt` transforme un id vidéo en MP3 en cache avec yt-dlp (Python 3.13 via Chaquopy, wheel d'extracteur épinglée dans `assets/python/`) et ffmpeg (`dev.ffmpegkit-maintained:ffmpeg-kit-audio`), encodé en LAME `-q:a 0` (VBR ~235 kbps, comme le `--audio-quality 0` du desktop). Les deux caches (`cache/audio/.encoder`, `cache/audio/encoder.stamp`) portent un tampon d'encodeur et se purgent **une fois** quand la qualité change.
- Les vignettes de playlist lisent le tag par `Range` sur `/api/mobile-folder/file` parce que `FolderLibrary.resolve` y rend une URL de streaming, pas un fichier — tester `typeof file === 'string'` avant `file.slice`, que les chaînes possèdent aussi.
- Tests : `cd mobile && npm test` (Jest, coque + navigation) et `npm run test:android` (contrat instrumenté de `LocalServer`, nécessite un émulateur démarré — la suite se lie au port 0, elle tourne donc pendant que l'app écoute sur 18734).
- **APK livrable** : une fois un changement validé (tests et syntaxe verts), la même passe rafraîchit `mobile/app-yt-mixer.apk` — l'app part de ce fichier, jamais d'un build plus ancien : `cd mobile/android && ANDROID_HOME="$HOME/Library/Android/sdk" ./gradlew :app:assembleRelease`, copier `app/build/outputs/apk/release/app-release.apk` par-dessus `mobile/app-yt-mixer.apk`, puis prouver la copie : `shasum -a 256` identiques, `apksigner verify --print-certs` montrant le DN du projet (`CN=YT Music Web Mixer`, pas `CN=Android Debug`), et le nouvel asset lisible dans l'archive (`unzip -p … assets/web/…`). L'APK reste non suivi et n'est jamais commité ; conserver le build précédent hors du dépôt.
- Les builds release sont signés avec une clé dédiée gardée hors du dépôt (`YTWM_RELEASE_*` dans `~/.gradle/gradle.properties`, repli sur `debug.keystore`).
- Android seulement : aucun travail iOS, et `server/` est la spécification fonctionnelle, pas du code embarqué dans l'APK.

## ⚠️ Limites d'interface connues

- **Charge de la double lecture** : deux flux simultanés pèsent sur CPU et réseau ; avertir l'utilisateur sur les appareils modestes.
- **Quota API YouTube** : Data API v3 est limitée à 10 000 unités/jour (une recherche = 100 unités) ; la recherche Piped évite le quota.
- **Micro-coupures de sync** : le recalage du sync continu peut produire un bref trou audible.

## 🔒 Invariants de sécurité du backend local

Justification complète (CSP, `worker-src`/`blob:` pour l'horloge Tone.js, modèle de jeton) : `SECURITY.md`.

- L'accès est borné par `restrictToPrivateNetwork`, le premier middleware de `createApp()` : tout pair hors loopback, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fe80::/10`, `fc00::/7` reçoit HTTP 403 `private-network-only`. Ne jamais exposer ce serveur sur l'Internet public ; garder le transfert de port du routeur désactivé.
- Aucun contrôle de nom d'hôte : une requête du LAN porte légitimement l'IP du Mac comme `Host` (l'ancien filtre `validateLocalHost` / HTTP 421 a été retiré volontairement et ne doit pas revenir). Les deux couches sont le filtre d'adresse source et `X-Local-Token`.
- Liste blanche statique explicite ; jamais `express.static(ROOT)`. Aucun CORS `*` sur `/api` ; le jeton reste en mémoire uniquement, les cookies sont opt-in.
- Cache borné, tranches de scratch plafonnées à 10 min ; les fichiers locaux n'ont pas de limite de durée.
