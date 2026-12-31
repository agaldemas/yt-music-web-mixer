# 📱 YT Music Web Mixer — Architecture de l'app mobile

Application **Android uniquement** : React Native 0.89.1 (Hermes, New Architecture) qui affiche l'interface web existante dans une `WebView`, plus un **serveur HTTP embarqué** (NanoHTTPD) qui rejoue les fonctions du `server/` Express — extraction/cache audio YouTube (yt-dlp en Python via Chaquopy) et transcode MP3 (ffmpeg). Aucun binaire desktop, aucun serveur externe : tout tourne dans l'APK.

## 1. Description textuelle

L'application est un empilement de trois couches dans un seul processus Android (`com.ytmusicmixer.app`) : une couche **React Native** qui sert de coquille, une couche **native Kotlin** qui fait tourner le serveur et la chaîne audio, et une couche **web** (le mixer historique) qui n'est pas réécrite mais embarquée telle quelle et servie par le serveur local.

**Le conteneur.** `MainActivity` hérite de `ReactActivity`. Son cycle de vie pilote le serveur : `onStart()` démarre `LocalServer`, `onDestroy()` l'arrête. `onStop()` ne le coupe pas volontairement : la page passe en `hidden` au même instant, et le relais audio d'arrière-plan démarre son flux `/api/audio/:id` précisément à ce moment-là (voir §4). L'activité accepte les deux orientations (`android:screenOrientation="fullSensor"`) : en paysage les decks A et B s'affichent côte à côte (`.decks` repasse à deux colonnes), en portrait ils restent empilés. Dans tous les modes de lecture et à toute taille, la barre de mixage web est collée au bas du viewport au-dessus des platines ; sur fenêtre étroite (≤ 980 px, portrait comme paysage) elle passe sur plusieurs lignes — jamais de défilement horizontal, qui cachait des commandes — et présente crossfader puis master en premier. Le badge BPM affiche le chiffre seul, l'étiquette « BPM » étant déjà dessous, et rétrécit plutôt que de déborder du cadre du deck. `configChanges` déclare `orientation|screenSize`, donc la rotation ne recrée pas l'activité et n'interrompt pas la lecture. Le retour matériel est intercepté (`enableOnBackInvokedCallback="false"`) pour être traité par la couche web.

**La coquille React Native.** `App.tsx` monte un `SafeAreaProvider` puis un unique `WebView` (react-native-webview 14) pointé sur `http://localhost:18734/index.html`. À chaque page chargée, un `NAVIGATION_HOOK` injecté en JS transforme les liens `target="_blank"` en navigation dans la même WebView et renvoie l'URL courante au natif par `postMessage({type:'page', path})`. Un `BackHandler` consulte ce chemin : sur `/index.html` il quitte l'app, ailleurs il injecte `history.back()`. La coquille ne contient aucune logique métier : tout le mixer est côté web.

**Le bundle web.** `scripts/sync-web-assets.sh`, branché sur `preBuild` dans Gradle, copie `index.html`, `sequencer.html`, `js/`, `css/` et `locales/` dans `android/app/src/main/assets/web`. C'est le même code que la version desktop ; il ne subit aucune transformation ni bundling. Le serveur le sert depuis les assets par une allowlist explicite (pas de `express.static`-like), avec support de `Range` pour l'audio.

**Le serveur embarqué.** `LocalServer` est un `NanoHTTPD` écoutant sur `127.0.0.1:18734`. Il porte deux responsabilités : servir le bundle web, et exposer le contrat `/api/*` que le client appelle déjà (`/api/health`, `/api/session`, `/api/streams/:id`, `/api/audio/:id`, `/api/progress/:id`, `/api/prepare/:id`, `/api/download-ready/:id`, `/api/download/:id`, `/api/meta/:id`, `/api/video-info/:id`, plus les stubs `queue`, `library`, `msg/*`). `GET /api/health` annonce `capabilities.audio = true` : c'est ce drapeau qui autorise le client web à activer le mode DJ. Pour la playlist depuis un dossier, chaque appui sur « Create playlist » appelle le pont natif et `MobileFolderModule` rouvre le sélecteur SAF `ACTION_OPEN_DOCUMENT_TREE` avec droits persistants lecture/écriture ; l’URI sélectionnée est conservée et sert de dossier initial au prochain appui ; `GET /api/mobile-folder?refresh=1` rescane récursivement les pistes, et `GET /api/mobile-folder/file?path=…` sert leur contenu avec `Range`, tandis que `POST /api/mobile-folder/playlist` crée ou remplace `playlist.json`, `POST /api/mobile-folder/write` réécrit un document dans le même sous-dossier (nouveau nom, ancien supprimé, index rescanné), `POST /api/mobile-save` dépose un MP3 dans Téléchargements (MediaStore à partir d'API 29, dossier privé en dessous) et `GET /api/mobile-artwork?url=` va chercher une pochette HTTPS côté natif (16 Mio max), les serveurs de pochettes n'envoyant pas d'en-tête CORS. `GET /api/download/:id?in=&out=` découpe une boucle à la volée avec ffmpeg au lieu d'exporter la piste entière. La file Android est persistée dans `localStorage` de l'origine loopback et restaurée à l'initialisation ; les routes `/api/queue` et `/api/msg/send` restent des stubs. Le parcours SAF et l'action « Ajouter à la playlist » depuis un deck modifient directement `QueuePanel`, qui réécrit son snapshot local. Chaque nouvelle création depuis un dossier force toutes les entrées à `included: true` avant d'écrire le snapshot et `playlist.json`, sans reprendre les exclusions de la file précédente. Une route qui échoue renvoie `502` avec un corps JSON explicite (NanoHTTPD n'a pas de statut 502 dans son enum, d'où un `IStatus` maison). `GET /api/mobile-folder/file?path=…` ne sert jamais un `Content-Length` figé au scan : `MobileFolderStore.open()` rouvre le document, relit sa taille **sur le descripteur** (`statSize`) et rescane l'arbre une fois si le document ne répond plus — une clé USB que le système démonte à l'inactivité puis remonte laissait sinon un flux tronqué (le `<audio>` signalait « fichier local introuvable ou illisible ») ou un 404 définitif. Quand le dossier est associé mais injoignable, la route répond `410 folder-unreachable` (404 reste réservé à l'absence de dossier associé), et `initialize()` conserve l'URI persistée même si le scan échoue au démarrage, quand la clé n'est pas encore montée. Il ne peut pas empêcher Android de démonter un volume OTG laissé inactif : `FolderWatch.kt` sonde donc le tree SAF toutes les 120 s tant qu'un dossier est associé et à chaque changement d'état de volume (`StorageManager.registerStorageVolumeCallback`). La sonde (`MobileFolderStore.probe`) interroge la liste des racines du fournisseur puis le document racine, et publie le résultat — elle tourne sur le worker HTTP (`/api/mobile-folder`, qui expose `reachable`) ou sur le fil de veille, jamais sur le fil principal : une requête au fournisseur pendant `initialize()` figeait l'écran de lancement. Une transition publie `folder-ejected` / `folder-mounted` dans la file de `/api/mobile/command`, que `js/mobile-command-poll.js` remet à `FolderLibrary.setReachable()` ; au remontage, la page **rescane** le dossier (sans quoi `resolve` refusait un chemin absent de son dernier scan) puis relit ses lignes, et `FolderLibrary.resolve` retente un scan unique de rattrapage sur un chemin manquant.

**L'identification des morceaux.** Le serveur embarqué n'a pas `/api/identify` (ni `fpcalc`, ni AcoustID) : la signature Shazam est calculée dans la WebView par le même moteur que le serveur desktop, embarqué en WebAssembly depuis `node_modules/shazamio-core/web` (`assets/web/vendor/shazamio-core`, servi en `application/wasm`, copié par `sync-web-assets.sh`). `js/shazam-local.js` produit la signature de 12 s sur les octets du fichier local (fenêtre jamais plus courte : en dessous, Shazam répond `200` avec zéro correspondance), puis `POST /api/shazam-lookup` ne transmet que la signature — l'audio ne quitte pas le téléphone. La fiche remplie est celle du serveur desktop (titre, artiste, album, année, genre, piste, pochette distante prévisualisée). L'écriture des tags, elle, se fait **dans la page** : `js/id3-write.js` réécrit l'ID3v2 avec les mêmes règles que `server/media.js` (version conservée, v2.3 en UTF-16/TYER, v2.4 en UTF-8, frames tierces et pochette existante intactes), puis `POST /api/mobile-folder/write` réécrit le document dans **le même sous-dossier que l'original** et supprime l'ancien — la nouvelle ligne de playlist et le deck suivent (`QueuePanel.renameLocal`). Un fichier choisi hors du dossier associé part, retagué, dans Téléchargements. La fenêtre annonce cette destination d'emblée, en lecture seule, au-dessus du nom final. `/api/identify/save` et `/api/identify/tagged-file` restent réservés au desktop ; `capabilities.shazamLookup` choisit le chemin d'identification, et `identify.saveDesktopOnly` ne s'applique plus qu'aux fichiers dont le tag n'est pas réécrivable (ID3v2.2, tag `unsync`).

**La chaîne audio.** `AudioCache` matérialise une piste YouTube en MP3 local, en trois étapes exposées à l'UI par `/api/progress/:id` : `extract` (yt-dlp résout la vidéo et renvoie l'URL googlevideo), `download` (yt-dlp télécharge le flux audio en ranges chunkés), `convert` (`FFmpegKit` transcode en MP3 LAME `-q:a 0`, VBR ~235 kbps, et renomme atomiquement le fichier). Un verrou par identifiant empêche deux extractions concurrentes de la même piste ; `prune(keep = 12)` borne le cache disque. Le réglage LAME est estampillé (`cache/audio/encoder.stamp`) : quand il change, `invalidateOutdatedCaches()` supprime une fois les MP3 de l'ancien encodage (jamais un `.tmp.mp3` en cours de conversion), sinon une piste déjà en cache garderait l'ancien son pour toujours. Ce réglage est celui du serveur desktop (`yt-dlp --audio-quality 0`) : les deux plateformes encodent à l'identique.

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
| **Arrière-plan (tous les modes)** | `PlaybackService` garde le processus vivant et la `MediaSession` active ; `js/mobile-keepalive.js` maintient la page éveillée | la touche du casque agit même app quittée : la page relève la commande native (`/api/mobile/command`) et pilote son lecteur, sans lecteur natif donc sans contourner le DSP. |
| **Casque Bluetooth / écran verrouillé** | `MediaSession` du `PlaybackService` → file `/api/mobile/command` → `js/mobile-command-poll.js` → `window.MediaButtons` | play/pause sur le morceau en cours, premier plan comme arrière-plan. |

Le mode DJ s'active quand `GET /api/health` renvoie `capabilities.audio = true` ; sans cela le client affiche « Mode DJ indisponible » et garde le mode courant.

## 4. Lecture en arrière-plan (Android)

Le son doit continuer quand l'utilisateur change d'app ou éteint l'écran. Trois pièces doivent être en place, sinon le son meurt en quelques secondes :

1. **Service de premier plan.** `PlaybackService` (type `mediaPlayback`, wake lock partiel, notification) est démarré par `PlaybackModule.start()` dès qu'une voie produit du son, mis en pause (`PlaybackModule.pause()`, service et session maintenus, wake lock libéré) tant qu'un morceau reste chargé, et arrêté seulement quand plus rien n'est chargé. Sans lui, Android gèle le processus : c'est ce qui coupait le son au bout de quelques secondes.
2. **Media Session.** Le hook JS injecté maintient `navigator.mediaSession` (`metadata` + `playbackState`) : sans session active, Chromium abandonne l'audio focus d'une page `hidden`.
3. **Transport, une seule voie.** `js/media-buttons.js` ne connaît que `pause()`, `play()` et `toggle()` sur les lecteurs réels des deux voies. `pause()` retient les voies qu'il a arrêtées ; `play()` relance exactement celles-là. `toggle()` applique l'inverse du dernier appui, sinon l'état réel : en arrière-plan l'iframe YouTube rapporte « en pause » alors que le son continue, et s'y fier rendait la pause inatteignable.

4. **Touche du casque en arrière-plan.** Deux faits mesurés sur appareil, qui dictent l'architecture :
   - Chromium **diffère l'exécution du JavaScript injecté** depuis React Native (`injectJavaScript`) jusqu'au retour au premier plan — la touche semblait perdue. La page **relève** donc la commande elle-même : `PlaybackService` la dépose dans une file, `GET /api/mobile/command` la vide, `js/mobile-command-poll.js` interroge toutes les 300 ms et appelle `MediaButtons`.
   - La page n'est pas gelée tant qu'un média y joue : `js/mobile-keepalive.js` boucle un WAV de silence dès qu'un morceau est chargé, ce qui maintient le graphe Web Audio (EQ, filtre, crossfade, pitch) intact — aucun lecteur natif, donc aucun traitement contourné. Sa condition de déclenchement est la règle unique du projet, `MediaButtons.hasTrack()` : un fichier local **servi par URL** (playlist d'un dossier, clé USB, mix automatique) n'a ni `state.videoIds` ni `state.localQueuePaths` — `loadLocalUrlOnDeck` les vide, seul le lecteur garde `lastLocalPath`. Testée sur ces deux champs, la veille s'arrêtait donc au lancement du mix (« veille · arrêtée ») et, la page gelée quelques minutes plus tard, la touche du casque arrivait au service sans que personne ne la relève. La veille relance par ailleurs son `<audio>` si une interruption système l'a mis en pause, et `js/mobile-command-poll.js` journalise tout trou de plus de 3 s entre deux relevés (« relevé suspendu N s ») : c'est la preuve, dans le journal de l'app, d'une page gelée plutôt que d'une touche perdue.

Le hook natif demande l'état au module (`MediaButtons.isPlaying()`) parce qu'en mode YouTube aucun `<audio>` de la page ne joue : sans cela le service ne démarrait jamais.

### Casque Bluetooth (touches média)

Une WebView ne reçoit jamais les touches matérielles : le play/pause AVRCP d'un casque ou l'écran verrouillé s'adressent à une **Media Session** Android. Le chemin complet est donc natif → page :

1. `PlaybackService` crée une `MediaSession` (`android.media.session`, API 21+, aucune dépendance Gradle) et la garde active tant qu'un morceau est chargé. Son callback couvre `onPlay`/`onPause` et `onMediaButtonEvent` (`KEYCODE_MEDIA_PLAY`, `PAUSE`, `PLAY_PAUSE`, `HEADSETHOOK`) ; le bouton unique envoie la commande `toggle` et **c'est la page qui décide**, jamais le service : un état mémorisé côté natif retarde d'un cran et coûtait un second appui pour revenir en lecture. Les autres touches sont consommées pour qu'aucune autre app n'y réagisse.
2. La commande est déposée dans une file (`PlaybackService.takePendingCommand()`), lue par la page via `GET /api/mobile/command` toutes les 300 ms (`js/mobile-command-poll.js`). Aucune injection JavaScript : Chromium la diffère jusqu'au retour au premier plan, ce qui rendait la touche inopérante app quittée.
4. `js/media-buttons.js` est l'entrée unique du transport externe : pause arrête toutes les voies audibles, play reprend toute voie qui tient un morceau sans jouer. En mode YouTube relayé, le son est d'abord rendu à l'embed (`MobileBackgroundAudio.handBack()`) avant la pause, et le relais reprend au play si la page est cachée.

Les deux commandes sont idempotentes et anti-rebondies (200 ms) : la session native et les handlers `navigator.mediaSession` de la page peuvent livrer la même touche sans basculer l'état deux fois. La session survit volontairement à la pause — la relâcher serait ce qui rendrait la touche play du casque sans destinataire.

La touche arrive par deux chemins, parce que le premier ne suffit pas : tant que l'app joue, notre `MediaSession` est la session média du téléphone et reçoit les touches ; après une pause elle ne l'est plus, et Android diffuse alors `ACTION_MEDIA_BUTTON` au dernier récepteur déclaré — d'où `MediaButtonReceiver` (déclaré au manifeste, `exported`), qui passe la touche au service. C'est ce qui manquait : la pause arrivait, la reprise n'arrivait nulle part. Trois pièges, tous constatés sur appareil :

- **Android 13+ ne joint pas toujours le `KeyEvent` à l'intent du callback.** `super.onMediaButtonEvent()` répond alors « non traité », et le système ne rediffuse la touche que s'il n'existe aucune session : en pause, l'appui disparaissait. Une touche destinée à notre session est donc toujours `toggle`, quelle qu'elle soit.
- **Le même appui arrive deux fois** (callback de session + broadcast au receiver) : `dispatch()` absorbe la répétition de la même commande à moins de 400 ms, sinon deux bascules s'annulent.
- **La ligne `touches : N k85`** (sous-texte de la notification) ne peut pas être écrasée par la page : elle dit si la touche est arrivée au service, ce que le titre — réécrit par la page — ne peut pas dire.

Les commandes ne tiennent aucun état côté page : `pause()` arrête tout ce qui produit du son, `play()` reprend toute voie qui tient un morceau sans jouer, `toggle()` lit l'état réel des lecteurs. Pendant la pause, la notification affiche ce résumé (`A⏸c B·` : voie A en pause, relais compagnon prêt, voie B vide) — c'est aussi le seul diagnostic lisible sans câble quand une touche ne relance pas.

Reprendre est plus fragile que mettre en pause (une pause est toujours permise, un `play` peut être refusé sans erreur exploitable) ; trois garde-fous, appris d'un « le 2e appui ne relance pas » constaté sur téléphone :

- **Contexte Web Audio suspendu** (`js/audio-player.js`) : `ctx.resume()` reste en attente sans jamais se résoudre quand la page est cachée. `playVideo()` ne l'attend donc plus avant `audio.play()` — c'est l'élément qui débloque le contexte — puis retente `resume()` une fois la lecture lancée.
- **Reprise refusée par un embed** (`js/media-buttons.js` + `MobileBackgroundAudio.relay()`) : YouTube exige une activation utilisateur pour reprendre, et une touche de casque n'en produit aucune. 600 ms après le `play`, toute voie encore muette repart par le MP3 compagnon (`<audio>`, toujours autorisé par la WebView). L'embed n'est coupé qu'une fois le MP3 lancé : jamais de silence, et rien n'est tenté hors mode embed (DJ et fichiers locaux jouent déjà par `<audio>`).
- **Relais d'arrière-plan** : `handOff()` n'est appelé qu'après un délai de 300 ms, car le relais se croit inutile tant que l'état du lecteur n'a pas basculé (page cachée sinon muette).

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
| `mobile/android/.../PlaybackModule.kt`, `PlaybackPackage.kt` | pont `start(title)` / `pause(title)` / `update(title)` / `stop()` vers le service, et événement `ytwmMediaCommand` vers la WebView (enregistré à la main dans `MainApplication`) |
| `mobile/android/.../src/main/res/mipmap-*` | icône de l'app : `adaptive-icon` (`mipmap-anydpi-v26/ic_launcher{,_round}.xml`) sur fond blanc + `ic_launcher_foreground` mdpi → xxxhdpi, dérivés du `favicon.ico` web. Aucune icône bitmap par densité : `minSdk` 26, et un PNG de densité l'emporterait sur l'`anydpi-v26` à la sélection de ressource |
| `mobile/scripts/make-launcher-icons.sh` | régénère l'avant-plan depuis `favicon.ico` (détourage du champ blanc, motif à 48 % du canevas 108dp pour tenir dans le cercle de 72dp) |
| `mobile/android/.../LocalServer.kt` | routes `/api/*`, service statique de `assets/web` (allowlist), `Range` audio, 502 custom |
| `mobile/android/.../Soundcloud.kt` | recherche `scsearch` et résolution de pistes SoundCloud via yt-dlp, validation id/URL, détection des pistes en aperçu |
| `mobile/android/.../AudioCache.kt` | extraction yt-dlp, téléchargement, transcode ffmpeg, cache disque, étapes de progression |
| `mobile/android/.../MobileFolderStore.kt` | dossier SAF : scan récursif, `playlist.json`, streaming, écriture dans le sous-dossier d'origine, export Téléchargements (MediaStore) |
| `js/id3-write.js` | réécriture ID3v2 dans la page (Android) : miroir de `server/media.js`, aucune dépendance |
| `js/mobile-save.js` | sauvegarde sur l'appareil : `save`/`rename`/`artwork` vers les routes `mobile-*` |
| `js/mobile-debug-log.js` | journal dans l'app, masqué par défaut : le bouton 📋 de l'en-tête l'ouvre et le referme ; lit ce que la page a réellement fait |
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
| `HEAD /api/download-ready/:id`, `GET /api/download/:id` | disponibilité / export du MP3 ; `?in=&out=` découpe la plage demandée (ffmpeg) |
| `POST /api/mobile-save?name=` | corps audio écrit sur l'appareil : `{ok, target:'folder'|'downloads', location, name}` |
| `POST /api/mobile-folder/write?path=` | réécrit un document du dossier SAF sous le nom final, supprime l'ancien, rescanne : `{ok, path, size}` |
| `GET /api/mobile-artwork?url=` | pochette HTTPS relue côté natif (`image/*`, 16 Mio max), pour contourner l'absence de CORS |

## 9. Tests

Trois suites, côté JS, relais d'arrière-plan et serveur Android réel :

| Suite | Commande | Ce qu'elle prouve |
|---|---|---|
| Unitaire (Jest, 17 tests) | `cd mobile && npm test` | `App.tsx` : origine `localhost:18734`, verrouillage de la WebView, hook de navigation, retour matériel (mixer → `exitApp`, autre écran → `history.back()`), messages malformés ignorés, démarrage/arrêt de `PlaybackService` (sans redémarrage à état égal), splash, écrans d'erreur `onError`/`onHttpError` |
| Journal dans l'app (15 vérifs) | `node tests/test_mobile_debug_log.js` | `js/mobile-debug-log.js` : lignes horodatées, plafond de 60, panneau fermé par défaut et ouvert/fermé par l'icône |
| Instrumentée (Android, 24 tests) | `cd mobile && npm run test:android` | `LocalServer` en HTTP loopback réel : `health` (`audio:true`), token de session, 501 sur route absente, ids vidéo invalides, `/` → `index.html`, 404 asset, HEAD sans corps, `Range` → 206 borné sur l'audio en cache, path traversal refusé, dossier SAF vide renvoyé comme non configuré, échec d'écriture sans dossier sélectionné, URI du dernier dossier passée comme dossier initial SAF, asset hors allowlist refusé ; `SoundcloudTest` : validation id/URL, normalisation des lignes `scsearch`, détection des aperçus, pagination |

La suite instrumentée démarre le serveur sur le **port 0**, donc elle tourne même quand l'app écoute déjà sur 18734. Elle a mis au jour trois défauts du serveur, corrigés depuis :

1. `Range` sur un asset texte renvoyait le fichier entier — NanoHTTPD gzippe `text/*` et `/json`, ce qui force un transfert *chunked* de tout le flux ;
2. `HEAD` annonçait `Content-Length: 0` pour un asset (le corps vide servait de longueur) ;
3. `HEAD` gzippé écrivait un corps que l'appelant ne lit jamais : les octets restaient dans la connexion keep-alive et corrompaient la réponse suivante. `useGzipWhenAccepted` refuse désormais le gzip sur `HEAD` — c'est le `HEAD /api/download-ready/:id` du client web qui était exposé.

Côté web, les chemins mobiles sont couverts par `tests/test_id3_write_browser.js` (writer ID3 relu par les deux parseurs, page et desktop), `tests/test_local_save.js` (aucun `<a download>` : un POST `/api/mobile-save` aux octets du cache), `tests/test_identify_song.js` (MP3 retagué envoyé au serveur ; fichier du dossier réécrit sur place avec le dossier d'origine proposé) et `tests/test_playlist_covers.js` (pochette lue par `Range` sur `/api/mobile-folder/file`).

Non couvert : `AudioCache` (yt-dlp + ffmpeg, dépend de YouTube et du réseau), les trois routes d'écriture en instrumenté (elles se valident aujourd'hui par la page, pas par un test Kotlin) et les vues du mixer web, déjà testées côté dépôt desktop.

## 10. Points d'attention

- **Ne jamais couper `LocalServer` en `onStop()`** : la page devient `hidden` au même instant et le relais démarre son flux à ce moment ; le serveur perdait sa source au bout du tampon (« le son continue quelques secondes puis s'arrête »). Il ne s'arrête qu'en `onDestroy()`.
- **SoundCloud n'expose pas tout son catalogue en entier** : beaucoup de titres officiels ne sortent qu'en aperçu de 30 s. L'extraction est refusée avec un message explicite plutôt que de cacher un MP3 tronqué ; le mode widget reste utilisable pour ces titres.
- **Origine `localhost`, jamais `127.0.0.1`** : YouTube refuse une origine loopback numérique (erreur 150 « embedding disabled »).
- **Retour matériel** : `injectJavaScript('history.back(); true;')`, car `Commands.goBack` est un no-op sous la New Architecture avec react-native-webview 14.
- **Téléchargement par yt-dlp, pas par `HttpURLConnection`** : googlevideo bride une requête unique à quelques Ko/s ; yt-dlp découpe les ranges (4,5 Mo en 1,3 s).
- **Mise à jour de l'extracteur** : remplacer le wheel dans `assets/python/` et la constante `YT_DLP_WHEEL` dans `AudioCache.kt`, puis rebuilder.
- **Vignettes de la playlist sur l'appareil** : `FolderLibrary.resolve` y renvoie une **URL de streaming**, pas un `File` — `js/playlist-covers.js` lit donc le tag par `Range` (256 Kio) sur `/api/mobile-folder/file`. Tester `typeof file === 'string'` *avant* `file.slice` : les chaînes possèdent aussi `slice`, et l'appel renvoyait une chaîne sans `arrayBuffer`, donc aucune vignette au lieu de la pochette.
- **Identité d'une piste locale = son chemin relatif, jamais son nom** : sur l'appareil, `loadQueuedLocalFile` reçoit l'URL du dossier, donc `state.localFiles[deck]` contient une **chaîne** (`.name` indéfini) et `state.localQueuePaths[deck]` / `player.lastLocalPath` portent seuls le chemin. `PlaylistMix.deckHas()` comparait au nom : « Start mix » ne trouvait aucune tête et repartait du haut de la liste en rechargeant la première ligne, et un mix en cours s'arrêtait dès qu'une ligne était lancée à la main. Tout module qui doit reconnaître « la piste que cette voie joue » lit ces deux champs, ou `MediaButtons.hasTrack`.
- **Le mix obéit à la sélection vivante, sur Android comme sur desktop** : la WebView exécute le même bundle (`js/`), donc `PlaylistMix` déplie les compilations en une lecture par piste cochée et relit la popup à chaque bascule. La file Android est `ephemeral` (aucune route `/api/queue`) mais `setChapterEnabled` écrit la structure dans `state.items` **et** `persistMobileQueue()` ; `livePlay()` lit ces mêmes objets, donc décocher une piste pendant le mix la fait enjamber sans code spécifique mobile. Ce qui ne change pas : le libellé « Mix n/N » compte les lectures (pistes d'une compilation incluses) et un mix arrêté faute de sélection laisse le morceau en cours finir (`keepPlaying`).
- **Reprise de la position au rechargement** : `js/resume-position.js` écrit `lastSeekA/B` dans le `localStorage` de l'origine `http://localhost:18734` (persisté par la WebView d'une session à l'autre) et rend la position à `createDeckPlayer`, en pause. Sur Android compte tenu du gel de la page en arrière-plan, l'enregistrement repose surtout sur le tick de 5 s (`pagehide`/`beforeunload` ne sont pas garantis quand le système tue l'app) : au pire 5 s de décalage, jamais zéro. L'autoplay n'est pas tenté — l'utilisateur appuie sur play, comme avant.
- **Reste à faire** : `/api/scratch/:id` (scratch vinyle), `/api/audio-info/:id` (ffprobe), `/api/msg/*` réels, et les tests instrumentés des routes `mobile-save` / `mobile-folder/write` / `mobile-artwork`.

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

| Métrique | Référence (256 kbps CBR) | Release d'alors (VBR q5) |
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

L'extraction `yt-dlp` et le téléchargement sont réseau : leur dispersion (1,7–3,9 s) domine le total froid (8,6–9,5 s), pas la conversion. Seul le réglage LAME est reproductible : sur un WAV de 246 s, `-q:a 5` encode en 0,68 s contre 1,40 s pour `-b:a 256k` (2× plus rapide, 8× plus petit sur un signal simple).

**Qualité : q5 → q0 (mesuré, pas supposé).** Ce tableau compare un CBR 256 kbps au VBR q5 alors livré. À l'usage, q5 s'entendait comme un son dégradé ; la comparaison bande par bande du MP3 produit contre le flux d'origine du fournisseur (opus ~160 kbps, 48 kHz), sur un morceau réel, l'a confirmé : SNR de **8,7 dB entre 5 et 10 kHz** (le bruit de l'encodage est presque au niveau du signal) et 11,2 dB entre 10 et 16 kHz. En `-q:a 0`, le même signal remonte à **19,9 dB** (5–10 kHz) et **20,4 dB** (10–16 kHz) — ~10 dB, soit quatre fois moins d'erreur — pour un MP3 de ~235 kbps (11,1 Mo pour 6:18 au lieu de 5,9 Mo). Le serveur desktop encode désormais à l'identique (`yt-dlp --audio-quality 0`), et les deux caches portent un tampon d'encodeur qui les purge une fois quand la qualité change. Le plafond reste le flux du fournisseur, dont la coupure est à ~16,7 kHz : aucun réglage MP3 ne peut la dépasser.

### Optimisations essayées puis écartées (mesurées)

- **`defer` sur les 31 scripts de `index.html`** : le téléchargement devient bien parallèle, mais les médianes ne bougent pas (mixeur 429 ms contre 437 ms, `/api/health` 379 ms contre 381 ms) : le coût dominant est l'analyse/exécution des ~600 Ko de JS, pas les allers-retours loopback. Reverti.
- **R8/minification** (`enableProguardInReleaseBuilds = true`) : APK 146,3 → 143,0 Mo, mais aucune amélioration de démarrage (123 → 118 ms `TotalTime`, mixeur 438 ms). Gain de taille seul, risque de réflexion (Chaquopy, NanoHTTPD) non justifié → reverti.
- **Préchauffage Python au lancement** : `python init` coûte 101–144 ms mais ajoute ~38 Mo de PSS (126 → 164 Mo) pour la durée de vie du processus. Refusé.
- **`MobileFolderStore.initialize()` par requête** : sortie immédiate une fois le dossier connu ; rendu paresseux sans effet mesurable, reverti.

Piste restante, **implémentée le 2026-12-28** (mesures ci-dessous) : recouvrir téléchargement et conversion (ffmpeg alimenté en flux pendant que `yt-dlp` écrit), ce qui retire jusqu'à ~2,6 s du chemin froid sans changer la qualité.

### Recouvrement téléchargement → conversion (2026-12-28)

`AudioCache` n'attend plus le dernier octet : `PartStream` relaie le fichier `.src.*` en croissance dans une socket loopback et ffmpeg lit `tcp://127.0.0.1:<port>` (avec `-probesize 32768 -analyzeduration 100000` — un probe de 1 Mo passait tout le téléchargement dans la boucle de probe et n'apportait rien). La socket se ferme en fin de téléchargement : c'est cet EOF qui termine l'encodage, un écrivain arrêté ressemblerait sinon à une panne.

A/B intercalé sur le même AVD, piste SoundCloud `88335161` (246 s), cache vidé par `pm clear` entre chaque essai, 3 à 5 essais par APK :

|Étape|Conversion après téléchargement|Recouvrement|
|---|---|---|
|téléchargement + conversion|12,4 s (11,9–14,2)|11,7 s (11,0–12,0)|
|conversion restante après la fin du téléchargement|8,4–9,6 s|5,8–8,9 s|

Le gain reste modeste sur l'émulateur parce que le téléchargement et LAME se disputent le même CPU ; le meilleur essai retirait tout de même 3,8 s à la conversion restante. Sur un fMP4 SoundCloud (`m4a_dash`), ffmpeg ne sort sa première trame qu'une fois la structure complète : le recouvrement y est presque nul, sans régression. Contrôle de sortie : MP3 de 246,39 s à 231,9 kbps, décodage intégral par `ffmpeg -f null` sans erreur. Si le flux casse (socket, fichier tronqué, ffmpeg en échec), le fichier entier est ré-encodé et `pipeline fallback` est journalisé : un incident coûte du temps, jamais la qualité.