# 📱 YT Music Web Mixer — Architecture de l'app mobile

Application **Android uniquement** : React Native 0.89.1 (Hermes, New Architecture) qui affiche l'interface web existante dans une `WebView`, plus un **serveur HTTP embarqué** (NanoHTTPD) qui rejoue les fonctions du `server/` Express — extraction/cache audio YouTube (yt-dlp en Python via Chaquopy) et transcode MP3 (ffmpeg). Aucun binaire desktop, aucun serveur externe : tout tourne dans l'APK.

## 1. Description textuelle

L'application est un empilement de trois couches dans un seul processus Android (`com.ytmusicmixer.app`) : une couche **React Native** qui sert de coquille, une couche **native Kotlin** qui fait tourner le serveur et la chaîne audio, et une couche **web** (le mixer historique) qui n'est pas réécrite mais embarquée telle quelle et servie par le serveur local.

**Le conteneur.** `MainActivity` hérite de `ReactActivity`. Son cycle de vie pilote le serveur : `onStart()` démarre `LocalServer`, `onStop()` l'arrête. L'activité est verrouillée en portrait, le retour matériel est intercepté (`enableOnBackInvokedCallback="false"`) pour être traité par la couche web.

**La coquille React Native.** `App.tsx` monte un `SafeAreaProvider` puis un unique `WebView` (react-native-webview 14) pointé sur `http://localhost:18734/index.html`. À chaque page chargée, un `NAVIGATION_HOOK` injecté en JS transforme les liens `target="_blank"` en navigation dans la même WebView et renvoie l'URL courante au natif par `postMessage({type:'page', path})`. Un `BackHandler` consulte ce chemin : sur `/index.html` il quitte l'app, ailleurs il injecte `history.back()`. La coquille ne contient aucune logique métier : tout le mixer est côté web.

**Le bundle web.** `scripts/sync-web-assets.sh`, branché sur `preBuild` dans Gradle, copie `index.html`, `sequencer.html`, `js/`, `css/` et `locales/` dans `android/app/src/main/assets/web`. C'est le même code que la version desktop ; il ne subit aucune transformation ni bundling. Le serveur le sert depuis les assets par une allowlist explicite (pas de `express.static`-like), avec support de `Range` pour l'audio.

**Le serveur embarqué.** `LocalServer` est un `NanoHTTPD` écoutant sur `127.0.0.1:18734`. Il porte deux responsabilités : servir le bundle web, et exposer le contrat `/api/*` que le client appelle déjà (`/api/health`, `/api/session`, `/api/streams/:id`, `/api/audio/:id`, `/api/progress/:id`, `/api/prepare/:id`, `/api/download-ready/:id`, `/api/download/:id`, `/api/meta/:id`, `/api/video-info/:id`, plus les stubs `queue`, `library`, `msg/*`). `GET /api/health` annonce `capabilities.audio = true` : c'est ce drapeau qui autorise le client web à activer le mode DJ. Une route qui échoue renvoie `502` avec un corps JSON explicite (NanoHTTPD n'a pas de statut 502 dans son enum, d'où un `IStatus` maison).

**La chaîne audio.** `AudioCache` matérialise une piste YouTube en MP3 local, en trois étapes exposées à l'UI par `/api/progress/:id` : `extract` (yt-dlp résout la vidéo et renvoie l'URL googlevideo), `download` (yt-dlp télécharge le flux audio en ranges chunkés), `convert` (`FFmpegKit` transcode en MP3 96 kbps et renomme atomiquement le fichier). Un verrou par identifiant empêche deux extractions concurrentes de la même piste ; `prune(keep = 12)` borne le cache disque.

**Python et yt-dlp.** Le Python 3.13 est fourni par Chaquopy via l'AAR `yt-dlp-android:2.0.2`, qui embarque aussi une version ancienne de yt-dlp (2026.6.9). Cette version renvoie `403 Forbidden` sur toutes les URL média depuis que YouTube a changé ses clients, et son mécanisme de mise à jour in-app est refusé. L'app embarque donc son propre wheel **yt_dlp-2026.12.12** dans `assets/python` : au premier usage, le wheel est copié dans `filesDir/python`, inséré en tête de `sys.path` (import direct depuis le zip, sans extraction) et les modules `yt_dlp*` déjà importés par l'AAR sont purgés. Mettre à jour l'extracteur = remplacer le wheel et la constante `YT_DLP_WHEEL`.

**ffmpeg.** `dev.ffmpegkit-maintained:ffmpeg-kit-audio:8.1.9` fournit le binaire ffmpeg (arm64-v8a et x86_64) et l'API Java `com.arthenica.ffmpegkit.*` (`FFmpegKit.execute*`, `FFmpegSession`). Le fork est nécessaire : le groupe historique `com.arthenica` a été retiré de Maven Central.

**Les flux, en clair.**

1. Lancement : `MainActivity` démarre `LocalServer` → la `WebView` charge `http://localhost:18734/index.html` → le bundle web interroge `/api/health` et choisit son mode de lecture.
2. Mode **iframe** : la WebView charge directement `youtube.com/embed/<id>` et joue la vidéo ; le mixer agit uniquement sur le volume (pas de DSP possible, CORS oblige) ; les vignettes viennent de `i.ytimg.com`.
3. Mode **DJ** : le client appelle `/api/streams/:id`, reçoit `audioStreams[].url = /api/audio/:id`, déclenche `/api/prepare/:id` et suit `/api/progress/:id` ; `AudioCache` interroge yt-dlp (Chaquopy) qui parle à googlevideo, télécharge, fait transcoder par FFmpegKit, puis sert le MP3 avec `Range`.
4. Lecture DJ : le MP3 est injecté dans un `<audio>` (`crossOrigin="anonymous"`), routé une seule fois dans `MediaElementAudioSourceNode` du graphe Web Audio partagé (EQ 3 bandes → filtre DJ → gains de deck et master → analyseur), d'où crossfade égalisé, pitch/tempo, BPM, cue/loop et visualiseur.
5. Mise à jour ou retour : le wheel est remplaçable sans toucher au code ; le bundle web se resynchronise au build suivant via `syncWebAssets`.

## 2. Schéma — vue d'ensemble (couches, dépendances, flux)

![Vue d'ensemble de l'architecture mobile](mobile-architecture-overview.png)

> Source éditable : `mobile-architecture-overview.mmd` (rendus : `mobile-architecture-overview.png` / `.svg`).
> Rendu, depuis la racine du dépôt : `mmdc -i docs/mobile-architecture-overview.mmd -o docs/mobile-architecture-overview.png -b white -w 1800 -s 2`

## 3. Les deux chemins de lecture

| Mode | Chemin | Ce qui est possible |
|---|---|---|
| **YouTube (iframe)** | `WebView` → `youtube.com/embed/<id>` directement | lecture, volume par deck, crossfade par `setVolume()`. Aucun DSP (CORS). |
| **DJ / DSP** | `WebView` → `/api/streams/:id` → `/api/audio/:id` → `AudioCache` (yt-dlp + ffmpeg) → MP3 → `MediaElementAudioSourceNode` | EQ 3 bandes, filtre DJ, pitch/tempo, BPM, cue/loop, visualiseur, scratch. |

Le mode DJ s'active quand `GET /api/health` renvoie `capabilities.audio = true` ; sans cela le client affiche « Mode DJ indisponible » et garde le mode courant.

## 4. Schéma — pipeline DJ (lecture d'une piste)

![Pipeline DJ : préparation d'une piste](mobile-architecture-dj-pipeline.png)

> Source éditable : `mobile-architecture-dj-pipeline.mmd` (rendus : `mobile-architecture-dj-pipeline.png` / `.svg`).
> Rendu, depuis la racine du dépôt : `mmdc -i docs/mobile-architecture-dj-pipeline.mmd -o docs/mobile-architecture-dj-pipeline.png -b white -w 1800 -s 2`

Mesures sur l'émulateur API 37 : extraction à froid **7,5 s** (3,2 Mo), piste en cache **80 ms**, `Range` → `206`.

## 5. Dépendances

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

## 6. Inventaire des fichiers

| Fichier | Rôle |
|---|---|
| `mobile/App.tsx` | écran unique : `SafeAreaProvider` + `WebView` sur `http://localhost:18734/index.html`, injection du hook de navigation, `BackHandler` |
| `mobile/android/.../MainActivity.kt` | démarre/arrête `LocalServer` avec le cycle de vie de l'activité |
| `mobile/android/.../LocalServer.kt` | routes `/api/*`, service statique de `assets/web` (allowlist), `Range` audio, 502 custom |
| `mobile/android/.../AudioCache.kt` | extraction yt-dlp, téléchargement, transcode ffmpeg, cache disque, étapes de progression |
| `mobile/scripts/sync-web-assets.sh` | copie `index.html`, `sequencer.html`, `js/`, `css/`, `locales/` vers `assets/web` (tâche `preBuild`) |
| `mobile/android/app/src/main/assets/python/` | wheel yt-dlp épinglé |
| `mobile/android/app/src/main/res/xml/network_security_config.xml` | cleartext autorisé pour `localhost` uniquement |
| `mobile/android/app/src/main/AndroidManifest.xml` | portrait, `enableOnBackInvokedCallback="false"`, pas de `ACCESS_LOCAL_NETWORK` |

## 7. Contrat HTTP du serveur embarqué

| Route | Réponse |
|---|---|
| `GET /api/session`, `/api/config`, `/api/queue`, `/api/library`, `/api/msg/*` | stubs (client tolérant) |
| `GET /api/health` | `{ok, ready, port, host, capabilities:{metadata, audio, scPreviewBatch}}` |
| `GET /api/streams/:id` | JSON compatible Piped : titre, durée, vignette, `audioStreams[].url = /api/audio/:id` |
| `GET /api/meta/:id`, `/api/video-info/:id` | métadonnées yt-dlp |
| `GET /api/audio/:id` | MP3 96 k, `Range` → `206`, `502` si l'extraction échoue |
| `GET /api/progress/:id` | `{videoId, ready, progress:{stage,percent}}` |
| `POST /api/prepare/:id` | `202`, lance l'extraction en tâche de fond |
| `HEAD /api/download-ready/:id`, `GET /api/download/:id` | disponibilité / export du MP3 |

## 8. Tests

Deux suites, l'une côté JS, l'autre contre le serveur réel :

| Suite | Commande | Ce qu'elle prouve |
|---|---|---|
| Unitaire (Jest, 10 tests) | `cd mobile && npm test` | `App.tsx` : origine `localhost:18734`, verrouillage de la WebView, hook de navigation, retour matériel (mixer → `exitApp`, autre écran → `history.back()`), messages malformés ignorés, splash, écrans d'erreur `onError`/`onHttpError` |
| Instrumentée (Android, 13 tests) | `cd mobile && npm run test:android` | `LocalServer` en HTTP loopback réel : `health` (`audio:true`), token de session, 501 sur route absente, ids vidéo invalides, `/` → `index.html`, 404 asset, HEAD sans corps, `Range` → 206 borné sur l'audio en cache, path traversal refusé, asset hors allowlist refusé |

La suite instrumentée démarre le serveur sur le **port 0**, donc elle tourne même quand l'app écoute déjà sur 18734. Elle a mis au jour trois défauts du serveur, corrigés depuis :

1. `Range` sur un asset texte renvoyait le fichier entier — NanoHTTPD gzippe `text/*` et `/json`, ce qui force un transfert *chunked* de tout le flux ;
2. `HEAD` annonçait `Content-Length: 0` pour un asset (le corps vide servait de longueur) ;
3. `HEAD` gzippé écrivait un corps que l'appelant ne lit jamais : les octets restaient dans la connexion keep-alive et corrompaient la réponse suivante. `useGzipWhenAccepted` refuse désormais le gzip sur `HEAD` — c'est le `HEAD /api/download-ready/:id` du client web qui était exposé.

Non couvert : `AudioCache` (yt-dlp + ffmpeg, dépend de YouTube et du réseau) et les vues du mixer web, déjà testées côté dépôt desktop.

## 9. Points d'attention

- **Origine `localhost`, jamais `127.0.0.1`** : YouTube refuse une origine loopback numérique (erreur 150 « embedding disabled »).
- **Retour matériel** : `injectJavaScript('history.back(); true;')`, car `Commands.goBack` est un no-op sous la New Architecture avec react-native-webview 14.
- **Téléchargement par yt-dlp, pas par `HttpURLConnection`** : googlevideo bride une requête unique à quelques Ko/s ; yt-dlp découpe les ranges (4,5 Mo en 1,3 s).
- **Mise à jour de l'extracteur** : remplacer le wheel dans `assets/python/` et la constante `YT_DLP_WHEEL` dans `AudioCache.kt`, puis rebuilder.
- **Reste à faire** : `/api/scratch/:id` (scratch vinyle), `/api/audio-info/:id` (ffprobe), SoundCloud, playlist/queue persistées, `/api/msg/*` réels.
