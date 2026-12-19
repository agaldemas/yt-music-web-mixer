# 📱 YT Music Web Mixer — Architecture de l'app mobile

Application **Android uniquement** : React Native 0.89.1 (Hermes, New Architecture) qui affiche l'interface web existante dans une `WebView`, plus un **serveur HTTP embarqué** (NanoHTTPD) qui rejoue les fonctions du `server/` Express — extraction/cache audio YouTube (yt-dlp en Python via Chaquopy) et transcode MP3 (ffmpeg). Aucun binaire desktop, aucun serveur externe : tout tourne dans l'APK.

## 1. Description textuelle

L'application est un empilement de trois couches dans un seul processus Android (`com.ytmusicmixer.app`) : une couche **React Native** qui sert de coquille, une couche **native Kotlin** qui fait tourner le serveur et la chaîne audio, et une couche **web** (le mixer historique) qui n'est pas réécrite mais embarquée telle quelle et servie par le serveur local.

**Le conteneur.** `MainActivity` hérite de `ReactActivity`. Son cycle de vie pilote le serveur : `onStart()` démarre `LocalServer`, `onDestroy()` l'arrête. `onStop()` ne le coupe pas volontairement : la page passe en `hidden` au même instant, et le relais audio d'arrière-plan démarre son flux `/api/audio/:id` précisément à ce moment-là (voir §4). L'activité accepte les deux orientations (`android:screenOrientation="fullSensor"`) : en paysage les decks A et B s'affichent côte à côte (`.decks` repasse à deux colonnes), en portrait ils restent empilés. Dans tous les modes de lecture et à toute taille, la barre de mixage web est collée au bas du viewport au-dessus des platines ; sur fenêtre étroite elle devient une ligne horizontalement défilante qui présente d'abord crossfader et master. `configChanges` déclare `orientation|screenSize`, donc la rotation ne recrée pas l'activité et n'interrompt pas la lecture. Le retour matériel est intercepté (`enableOnBackInvokedCallback="false"`) pour être traité par la couche web.

**La coquille React Native.** `App.tsx` monte un `SafeAreaProvider` puis un unique `WebView` (react-native-webview 14) pointé sur `http://localhost:18734/index.html`. À chaque page chargée, un `NAVIGATION_HOOK` injecté en JS transforme les liens `target="_blank"` en navigation dans la même WebView et renvoie l'URL courante au natif par `postMessage({type:'page', path})`. Un `BackHandler` consulte ce chemin : sur `/index.html` il quitte l'app, ailleurs il injecte `history.back()`. La coquille ne contient aucune logique métier : tout le mixer est côté web.

**Le bundle web.** `scripts/sync-web-assets.sh`, branché sur `preBuild` dans Gradle, copie `index.html`, `sequencer.html`, `js/`, `css/` et `locales/` dans `android/app/src/main/assets/web`. C'est le même code que la version desktop ; il ne subit aucune transformation ni bundling. Le serveur le sert depuis les assets par une allowlist explicite (pas de `express.static`-like), avec support de `Range` pour l'audio.

**Le serveur embarqué.** `LocalServer` est un `NanoHTTPD` écoutant sur `127.0.0.1:18734`. Il porte deux responsabilités : servir le bundle web, et exposer le contrat `/api/*` que le client appelle déjà (`/api/health`, `/api/session`, `/api/streams/:id`, `/api/audio/:id`, `/api/progress/:id`, `/api/prepare/:id`, `/api/download-ready/:id`, `/api/download/:id`, `/api/meta/:id`, `/api/video-info/:id`, plus les stubs `queue`, `library`, `msg/*`). `GET /api/health` annonce `capabilities.audio = true` : c'est ce drapeau qui autorise le client web à activer le mode DJ. Pour la playlist depuis un dossier, chaque appui sur « Create playlist » appelle le pont natif et `MobileFolderModule` rouvre le sélecteur SAF `ACTION_OPEN_DOCUMENT_TREE` avec droits persistants lecture/écriture ; l’URI sélectionnée est conservée et sert de dossier initial au prochain appui ; `GET /api/mobile-folder?refresh=1` rescane récursivement les pistes, et `GET /api/mobile-folder/file?path=…` sert leur contenu avec `Range`, tandis que `POST /api/mobile-folder/playlist` crée ou remplace `playlist.json`. La file Android est persistée dans `localStorage` de l'origine loopback et restaurée à l'initialisation ; les routes `/api/queue` et `/api/msg/send` restent des stubs. Le parcours SAF et l'action « Ajouter à la playlist » depuis un deck modifient directement `QueuePanel`, qui réécrit son snapshot local. Chaque nouvelle création depuis un dossier force toutes les entrées à `included: true` avant d'écrire le snapshot et `playlist.json`, sans reprendre les exclusions de la file précédente. Une route qui échoue renvoie `502` avec un corps JSON explicite (NanoHTTPD n'a pas de statut 502 dans son enum, d'où un `IStatus` maison).

**L'identification des morceaux.** Le serveur embarqué n'a pas `/api/identify` (ni `fpcalc`, ni AcoustID) : la signature Shazam est calculée dans la WebView par le même moteur que le serveur desktop, embarqué en WebAssembly depuis `node_modules/shazamio-core/web` (`assets/web/vendor/shazamio-core`, servi en `application/wasm`, copié par `sync-web-assets.sh`). `js/shazam-local.js` produit la signature de 12 s sur les octets du fichier local (fenêtre jamais plus courte : en dessous, Shazam répond `200` avec zéro correspondance), puis `POST /api/shazam-lookup` ne transmet que la signature — l'audio ne quitte pas le téléphone. La fiche remplie est celle du serveur desktop (titre, artiste, album, année, genre, piste, pochette distante prévisualisée), mais l'écriture des tags reste hors de portée : elle passe par `/api/identify/save` et `/api/identify/tagged-file`, absents de l'APK. `js/identify-song.js` décide donc du chemin sur `capabilities.shazamLookup` et laisse les champs en lecture seule avec le message `identify.saveDesktopOnly`.

**La chaîne audio.** `AudioCache` matérialise une piste YouTube en MP3 local, en trois étapes exposées à l'UI par `/api/progress/:id` : `extract` (yt-dlp résout la vidéo et renvoie l'URL googlevideo), `download` (yt-dlp télécharge le flux audio en ranges chunkés), `convert` (`FFmpegKit` transcode en MP3 256 kbps et renomme atomiquement le fichier). Un verrou par identifiant empêche deux extractions concurrentes de la même piste ; `prune(keep = 12)` borne le cache disque.

**Python et yt-dlp.** Le Python 3.13 est fourni par Chaquopy via l'AAR `yt-dlp-android:2.0.2`, qui embarque aussi une version ancienne de yt-dlp (2026.6.9). Cette version renvoie `403 Forbidden` sur toutes les URL média depuis que YouTube a changé ses clients, et son mécanisme de mise à jour in-app est refusé. L'app embarque donc son propre wheel **yt_dlp-2026.12.12** dans `assets/python` : au premier usage, le wheel est copié dans `filesDir/python`, inséré en tête de `sys.path` (import direct depuis le zip, sans extraction) et les modules `yt_dlp*` déjà importés par l'AAR sont purgés. Mettre à jour l'extracteur = remplacer le wheel et la constante `YT_DLP_WHEEL`.

**ffmpeg.** `dev.ffmpegkit-maintained:ffmpeg-kit-audio:8.1.9` fournit le binaire ffmpeg (arm64-v8a et x86_64) et l'API Java `com.arthenica.ffmpegkit.*` (`FFmpegKit.execute*`, `FFmpegSession`). Le fork est nécessaire : le groupe historique `com.arthenica` a été retiré de Maven Central.

**Les flux, en clair.**

1. Lancement : `MainActivity` démarre `LocalServer` → la `WebView` charge `http://localhost:18734/index.html` → le bundle web interroge `/api/health` et choisit son mode de lecture.
2. Mode **iframe** : la WebView charge directement `youtube.com/embed/<id>` et joue la vidéo ; le mixer agit uniquement sur le volume (pas de DSP possible, CORS oblige) ; les vignettes viennent de `i.ytimg.com`.
3. Mode **DJ** : le client appelle `/api/streams/:id`, reçoit `audioStreams[].url = /api/audio/:id`, déclenche `/api/prepare/:id` et suit `/api/progress/:id` ; `AudioCache` interroge yt-dlp (Chaquopy) qui parle à googlevideo, télécharge, fait transcoder par FFmpegKit, puis sert le MP3 avec `Range`.
4. Lecture DJ : le MP3 est injecté dans un `<audio>` (`crossOrigin="anonymous"`), routé une seule fois dans `MediaElementAudioSourceNode` du graphe Web Audio partagé (EQ 3 bandes → filtre DJ → gains de deck et master → analyseur), d'où crossfade égalisé, pitch/tempo, BPM, cue/loop et visualiseur.
5. Mise à jour ou retour : le wheel est remplaçable sans toucher au code ; le bundle web se resynchronise au build suivant via `syncWebAssets`.

**Lecture en arrière-plan.** Android gèle un processus mis en arrière-plan : sans service de premier plan, le son s'arrête, et un embed YouTube lâche même l'audio focus dès que la page devient `hidden`. L'app combine donc trois mécanismes : un `PlaybackService` (`foregroundServiceType="mediaPlayback"`, wake lock partiel, notification permanente) démarré par un hook JS injecté qui signale l'état de lecture ; un `navigator.mediaSession` tenu à jour pour que Chromium ne coupe pas le média d'une page cachée ; et, pour le mode YouTube, un `<audio>` relais same-origin qui prend le relais de l'embed à position et volume égaux (voir §4).

## 2. Schéma — vue d'ensemble (couches, dépendances, flux)

![Vue d'ensemble de l'architecture mobile](mobile-architecture-overview.png)

> Source éditable : `mobile-architecture-overview.mmd` (rendus : `mobile-architecture-overview.png` / `.svg`).
> Rendu, depuis la racine du dépôt : `mmdc -i docs/mobile-architecture-overview.mmd -o docs/mobile-architecture-overview.png -b white -w 1800 -s 2`

## 3. Les deux chemins de lecture

| Mode | Chemin | Ce qui est possible |
|---|---|---|
| **YouTube (iframe)** | `WebView` → `youtube.com/embed/<id>` directement | lecture, volume par deck, crossfade par `setVolume()`. Aucun DSP (CORS). |
| **DJ / DSP** | `WebView` → `/api/streams/:id` → `/api/audio/:id` → `AudioCache` (yt-dlp + ffmpeg) → MP3 → `MediaElementAudioSourceNode` | EQ 3 bandes, filtre DJ, pitch/tempo, BPM, cue/loop, visualiseur, scratch. |

| **SoundCloud** | `WebView` → `w.soundcloud.com/player` (widget) pour l'écoute, et `js/search.js` → `/api/sc/search` → `Soundcloud.kt` (yt-dlp `scsearch`) pour la recherche | recherche, résolution, volume par deck. Aucun DSP via le widget ; en mode DJ la piste passe par le même cache MP3 (`?src=sc`). |
| **Arrière-plan (tous les modes)** | `PlaybackService` garde le processus vivant ; en mode YouTube, `js/mobile-background-audio.js` bascule la voie sur un `<audio>` `/api/audio/:id` | le son continue app quittée, écran éteint ; le relais YouTube est resynchronisé au retour. |

Le mode DJ s'active quand `GET /api/health` renvoie `capabilities.audio = true` ; sans cela le client affiche « Mode DJ indisponible » et garde le mode courant.

## 4. Lecture en arrière-plan (Android)

Le son doit continuer quand l'utilisateur change d'app ou éteint l'écran. Trois pièces doivent être en place, sinon le son meurt en quelques secondes :

1. **Service de premier plan.** `PlaybackService` (type `mediaPlayback`, wake lock partiel, notification) est démarré par `PlaybackModule.start()` dès qu'une voie produit du son, et arrêté au silence. Sans lui, Android gèle le processus : c'est ce qui coupait le son au bout de quelques secondes.
2. **Media Session.** Le hook JS injecté maintient `navigator.mediaSession` (`metadata` + `playbackState`) : sans session active, Chromium abandonne l'audio focus d'une page `hidden`.
3. **Relais des lecteurs distants.** Un embed cross-origin (YouTube, et le widget SoundCloud) ne peut pas être forcé à continuer : `js/mobile-background-audio.js` prépare un `<audio src="/api/audio/:id">` (avec `?src=sc` pour une voie SoundCloud) pendant la lecture au premier plan (`POST /api/prepare/:id` pour que la conversion soit déjà faite), puis au passage en `hidden` démarre le relais à la position de l'embed et mute celui-ci — mais uniquement quand le relais est réellement jouable (`readyState >= 3`), sinon l'embed garde le son. Au retour, l'embed est seeké sur la position du relais, réactivé et relancé.

Le hook natif demande l'état au module (`MobileBackgroundAudio.isPlaying()`) parce qu'en mode YouTube aucun `<audio>` de la page ne joue : sans cela le service ne démarrait jamais.

Mesures sur l'émulateur API 37, bascule automatique par `KEYCODE_HOME` : relais en lecture 8 s puis 33 s après le passage en arrière-plan (36,8 → 69,3 s de piste), service au premier plan, `/api/health` 200, mémoire stable (383 Mo app / 298 Mo renderer). Validé sur téléphone.

## 5. Schéma — pipeline DJ (lecture d'une piste)

![Pipeline DJ : préparation d'une piste](mobile-architecture-dj-pipeline.png)

> Source éditable : `mobile-architecture-dj-pipeline.mmd` (rendus : `mobile-architecture-dj-pipeline.png` / `.svg`).
> Rendu, depuis la racine du dépôt : `mmdc -i docs/mobile-architecture-dj-pipeline.mmd -o docs/mobile-architecture-dj-pipeline.png -b white -w 1800 -s 2`

Mesures sur l'émulateur API 37 : extraction à froid **7,5 s** (3,2 Mo), piste en cache **80 ms**, `Range` → `206`.

## 6. Dépendances

| Couche | Dépendance | Rôle |
|---|---|---|
| Front | React 19.3.0 / React Native 0.89.1 (Hermes) | app hôte |
| Front | react-native-webview 14.0.1 | héberge l'UI web, injection JS, `postMessage` |
| Front | react-native-safe-area-context 5.11.1 | marges d'écran |
| Android | `org.nanohttpd:nanohttpd:2.3.1` | serveur HTTP loopback |
| Android | `dev.ffmpegkit-maintained:yt-dlp-android:2.0.2` | Python 3.13 (Chaquopy) + `libpython3.13.so` |
| Android | wheel `yt_dlp-2026.12.12` (`assets/python`) | extracteur réellement utilisé : l'AAR embarque 2026.6.9, qui renvoie `403` sur toutes les URL média et refuse la mise à jour in-app |
| Android | `dev.ffmpegkit-maintained:ffmpeg-kit-audio:8.1.9` | binaire ffmpeg + API Java `FFmpegKit` |
| Build | `compileSdk`/`targetSdk` 37, `minSdk` 26, NDK 28.2, Gradle 9.4.1 | cible Android 17 |

## 7. Inventaire des fichiers

| Fichier | Rôle |
|---|---|
| `mobile/App.tsx` | écran unique : `SafeAreaProvider` + `WebView` sur `http://localhost:18734/index.html`, injection du hook de navigation, `BackHandler` |
| `mobile/android/.../MainActivity.kt` | démarre `LocalServer` (`onStart`) et ne l'arrête qu'en `onDestroy` — le couper en `onStop` tuait le relais audio d'arrière-plan |
| `mobile/android/.../PlaybackService.kt` | service de premier plan `mediaPlayback` + wake lock + notification : maintient le processus vivant pendant la lecture |
| `mobile/android/.../PlaybackModule.kt`, `PlaybackPackage.kt` | pont `start(title)` / `stop()` vers le service (enregistré à la main dans `MainApplication`) |
| `mobile/android/.../LocalServer.kt` | routes `/api/*`, service statique de `assets/web` (allowlist), `Range` audio, 502 custom |
| `mobile/android/.../Soundcloud.kt` | recherche `scsearch` et résolution de pistes SoundCloud via yt-dlp, validation id/URL, détection des pistes en aperçu |
| `mobile/android/.../AudioCache.kt` | extraction yt-dlp, téléchargement, transcode ffmpeg, cache disque, étapes de progression |
| `js/mobile-background-audio.js` | relais des voies YouTube (iframe) vers un `<audio>` same-origin quand la page passe en `hidden` ; expose `isPlaying()` au hook natif |
| `mobile/scripts/sync-web-assets.sh` | copie `index.html`, `sequencer.html`, `js/`, `css/`, `locales/` vers `assets/web` (tâche `preBuild`) |
| `mobile/android/app/src/main/assets/python/` | wheel yt-dlp épinglé |
| `mobile/android/app/src/main/res/xml/network_security_config.xml` | cleartext autorisé pour `localhost` uniquement |
| `mobile/android/app/src/main/AndroidManifest.xml` | portrait **et** paysage (`fullSensor`), `enableOnBackInvokedCallback="false"`, pas de `ACCESS_LOCAL_NETWORK` |

## 8. Contrat HTTP du serveur embarqué

| Route | Réponse |
|---|---|
| `GET /api/session`, `/api/config`, `/api/queue`, `/api/library`, `/api/msg/*` | stubs (client tolérant) |
| `GET /api/health` | `{ok, ready, port, host, capabilities:{metadata, audio, soundcloud, shazamLookup, scPreviewBatch}}` |
| `GET /api/streams/:id` | JSON compatible Piped : titre, durée, vignette, `audioStreams[].url = /api/audio/:id` |
| `GET /api/meta/:id`, `/api/video-info/:id` | métadonnées yt-dlp |
| `GET /api/audio/:id`, `?src=sc` | MP3 256 k (cache `sc-<id>.mp3` pour SoundCloud), `Range` → `206`, `502` si l'extraction échoue ou si la piste n'existe qu'en aperçu |
| `GET /api/sc/search?q=&page=` | résultats SoundCloud (10 par page, 10 pages), ordre stable entre deux lots |
| `GET /api/sc/resolve?url=` | `{track}` pour un identifiant numérique ou un permalien |
| `GET /api/sc/streams/:id` | piste + `audioStreams[].url = /api/audio/:id?src=sc` |
| `POST /api/shazam-lookup` | relais du JSON `signature` vers `amp.shazam.com` (pas de CORS côté fournisseur) : 200 avec la réponse Shazam brute, 400 `shazam-signature`, 429 `shazam-rate-limited`, 502 `shazam-http`, 504 `recognition-timeout` |
| `POST /api/sc/prefetch-flags` | `{previewOnly:[]}` (l'app n'annonce aucun aperçu connu) |
| `GET /api/progress/:id` | `{videoId, ready, progress:{stage,percent}}` |
| `POST /api/prepare/:id` | `202`, lance l'extraction en tâche de fond |
| `HEAD /api/download-ready/:id`, `GET /api/download/:id` | disponibilité / export du MP3 |

## 9. Tests

Trois suites, côté JS, relais d'arrière-plan et serveur Android réel :

| Suite | Commande | Ce qu'elle prouve |
|---|---|---|
| Unitaire (Jest, 15 tests) | `cd mobile && npm test` | `App.tsx` : origine `localhost:18734`, verrouillage de la WebView, hook de navigation, retour matériel (mixer → `exitApp`, autre écran → `history.back()`), messages malformés ignorés, démarrage/arrêt de `PlaybackService` (sans redémarrage à état égal), splash, écrans d'erreur `onError`/`onHttpError` |
| Relais d'arrière-plan (26 vérifs) | `node tests/test_mobile_background_audio.js` | `js/mobile-background-audio.js` : aucun relais en mode DJ, bascule à position/volume égaux, embed non muté tant que le relais n'est pas jouable, resynchronisation au retour, `isPlaying()` exposé au natif |
| Instrumentée (Android, 24 tests) | `cd mobile && npm run test:android` | `LocalServer` en HTTP loopback réel : `health` (`audio:true`), token de session, 501 sur route absente, ids vidéo invalides, `/` → `index.html`, 404 asset, HEAD sans corps, `Range` → 206 borné sur l'audio en cache, path traversal refusé, dossier SAF vide renvoyé comme non configuré, échec d'écriture sans dossier sélectionné, URI du dernier dossier passée comme dossier initial SAF, asset hors allowlist refusé ; `SoundcloudTest` : validation id/URL, normalisation des lignes `scsearch`, détection des aperçus, pagination |

La suite instrumentée démarre le serveur sur le **port 0**, donc elle tourne même quand l'app écoute déjà sur 18734. Elle a mis au jour trois défauts du serveur, corrigés depuis :

1. `Range` sur un asset texte renvoyait le fichier entier — NanoHTTPD gzippe `text/*` et `/json`, ce qui force un transfert *chunked* de tout le flux ;
2. `HEAD` annonçait `Content-Length: 0` pour un asset (le corps vide servait de longueur) ;
3. `HEAD` gzippé écrivait un corps que l'appelant ne lit jamais : les octets restaient dans la connexion keep-alive et corrompaient la réponse suivante. `useGzipWhenAccepted` refuse désormais le gzip sur `HEAD` — c'est le `HEAD /api/download-ready/:id` du client web qui était exposé.

Non couvert : `AudioCache` (yt-dlp + ffmpeg, dépend de YouTube et du réseau) et les vues du mixer web, déjà testées côté dépôt desktop.

## 10. Points d'attention

- **Ne jamais couper `LocalServer` en `onStop()`** : la page devient `hidden` au même instant et le relais démarre son flux à ce moment ; le serveur perdait sa source au bout du tampon (« le son continue quelques secondes puis s'arrête »). Il ne s'arrête qu'en `onDestroy()`.
- **SoundCloud n'expose pas tout son catalogue en entier** : beaucoup de titres officiels ne sortent qu'en aperçu de 30 s. L'extraction est refusée avec un message explicite plutôt que de cacher un MP3 tronqué ; le mode widget reste utilisable pour ces titres.
- **Origine `localhost`, jamais `127.0.0.1`** : YouTube refuse une origine loopback numérique (erreur 150 « embedding disabled »).
- **Retour matériel** : `injectJavaScript('history.back(); true;')`, car `Commands.goBack` est un no-op sous la New Architecture avec react-native-webview 14.
- **Téléchargement par yt-dlp, pas par `HttpURLConnection`** : googlevideo bride une requête unique à quelques Ko/s ; yt-dlp découpe les ranges (4,5 Mo en 1,3 s).
- **Mise à jour de l'extracteur** : remplacer le wheel dans `assets/python/` et la constante `YT_DLP_WHEEL` dans `AudioCache.kt`, puis rebuilder.
- **Reste à faire** : `/api/scratch/:id` (scratch vinyle), `/api/audio-info/:id` (ffprobe), SoundCloud, playlist/queue persistées, `/api/msg/*` réels.

## 11. Release signée et mesures de performance

### Signature

La clé de release vit **hors du dépôt** : `~/.ytwm-keys/ytwm-release.jks` (RSA 4096, validité 30 ans, alias `ytwm`), avec les quatre propriétés `YTWM_RELEASE_STORE_FILE`, `YTWM_RELEASE_STORE_PASSWORD`, `YTWM_RELEASE_KEY_ALIAS`, `YTWM_RELEASE_KEY_PASSWORD` dans `~/.gradle/gradle.properties` (chmod 600). `app/build.gradle` les lit par `findProperty` et retombe sur la clé debug quand elles sont absentes, donc un arbre fraîchement cloné reste compilable sans secret. Vérification :

```
apksigner verify --print-certs app/build/outputs/apk/release/app-release.apk
# CN=YT Music Web Mixer, OU=Personal, O=yt-music-web-mixer, C=FR
```

Une mise à jour de l'app exige la même clé : un APK signé debug doit être désinstallé avant d'installer la release signée.

### Mesures (émulateur Pixel 9, API 37)

Protocole : `adb shell am force-stop` puis `am start -W`, 10 essais, horodatage des requêtes `LocalServer` pour situer la fin du chargement de `app.js`, `/api/health` et `/api/library`. Piste audio de référence : SoundCloud `88335161` (246 s), cache vidé par `pm clear`.

| Métrique | Référence (256 kbps CBR) | Release livrée (VBR q5) |
|---|---|---|
| `TotalTime` au lancement (médiane) | 123 ms | 123 ms |
| `index.html` → `app.js` (médiane) | 271 ms | 269 ms |
| `index.html` → `/api/health` (médiane) | 381 ms | 385 ms |
| `index.html` → mixeur alimenté (médiane) | 437 ms | 435 ms |
| Extraction froide (extract/download/convert) | 1,7 s / 2,9 s / 3,2 s | 3,9 s / 2,8 s / 2,6 s |
| MP3 produit pour 246 s | 7 886 316 o (~256 kbps) | 4 047 976 o (~131 kbps) |
| Lecture en cache, premier octet | 23 ms | 22 ms |
| PSS après chargement | 127 MB | 111 MB |
| Images saccadées (défilement) | 2,35 % | 1,14 % |

L'extraction `yt-dlp` et le téléchargement sont réseau : leur dispersion (1,7–3,9 s) domine le total froid (8,6–9,5 s), pas la conversion. Seul le réglage LAME est reproductible : sur un WAV de 246 s, `-q:a 5` encode en 0,68 s contre 1,40 s pour `-b:a 256k` (2× plus rapide, 8× plus petit sur un signal simple), et `-q:a 5` est exactement `yt-dlp --audio-quality 5`, donc la qualité MP3 rejointe est celle du serveur desktop.

### Optimisations essayées puis écartées (mesurées)

- **`defer` sur les 31 scripts de `index.html`** : le téléchargement devient bien parallèle, mais les médianes ne bougent pas (mixeur 429 ms contre 437 ms, `/api/health` 379 ms contre 381 ms) : le coût dominant est l'analyse/exécution des ~600 Ko de JS, pas les allers-retours loopback. Reverti.
- **R8/minification** (`enableProguardInReleaseBuilds = true`) : APK 146,3 → 143,0 Mo, mais aucune amélioration de démarrage (123 → 118 ms `TotalTime`, mixeur 438 ms). Gain de taille seul, risque de réflexion (Chaquopy, NanoHTTPD) non justifié → reverti.
- **Préchauffage Python au lancement** : `python init` coûte 101–144 ms mais ajoute ~38 Mo de PSS (126 → 164 Mo) pour la durée de vie du processus. Refusé.
- **`MobileFolderStore.initialize()` par requête** : sortie immédiate une fois le dossier connu ; rendu paresseux sans effet mesurable, reverti.

Piste restante, non implémentée : recouvrir téléchargement et conversion (ffmpeg alimenté en flux pendant que `yt-dlp` écrit), ce qui retirerait jusqu'à ~2,6 s du chemin froid sans changer la qualité.
