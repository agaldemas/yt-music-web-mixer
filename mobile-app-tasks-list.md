# 📱 YT Music Web Mixer — Application Android (React Native + serveur embarqué)

Plan de création d'une application **Android uniquement** en React Native. L'interface existante (`index.html` + `css/` + `js/`) reste affichée dans une WebView, mais le backend actuel est également embarqué dans l'application et lancé localement. La WebView appelle ce serveur local pour les fonctions aujourd'hui assurées par Express, notamment l'extraction/cache audio MP3, les conversions et les autres API du serveur.

**Cible v1 : Android seulement, Android 17 (API 37) comme cible de compilation.** Les fonctions serveur sont réimplémentées en natif Android (`FFmpegKit`, `yt-dlp-android`) : les exécutables desktop du `server/` ne sont pas portables tels quels.

## État de l'implémentation (15/12/2026, complété le 16/12/2026)

Socle en place et vérifié sur `emulator-5556` (Android 17 / API 37) :

- `mobile/` : projet React Native 0.89.1 (CLI), Hermes, newArch, `compileSdk`/`targetSdk` 37, `minSdk` 26, `buildTools` 37.0.0, NDK 28.2.
- `LocalServer` côté RN : serveur NanoHTTPD sur `127.0.0.1:18734`, sert `assets/web` (dont `Range` pour l'audio), avec les routes session/health/config et audio ; `/api/queue`, `/api/library` et `/api/msg/*` restent des stubs, et l'identification passe par le relais `POST /api/shazam-lookup` (voir « Identification Shazam embarquée »). Le queue client Android est persistant dans le `localStorage` de la WebView ; les routes `/api/mobile-folder*` gèrent le SAF, le scan récursif, le streaming des fichiers et l'écriture de `playlist.json`.
- `MainActivity` démarre/arrête le serveur autour du cycle de vie de l'activité.
- `App.tsx` : WebView plein écran sur `http://localhost:18734/index.html` (le hostname `localhost` et non `127.0.0.1` : YouTube refuse les embeds depuis une adresse loopback numérique, erreur iframe 150, alors qu'il accepte `localhost`), splash, écran d'erreur, `BackHandler`.
- `scripts/sync-web-assets.sh` + tâche Gradle `:app:syncWebAssets` (branchée sur `preBuild`) : copie `index.html`, `css/`, `js/`, `locales/`, `assets/`, `sequencer.html`, `favicon.ico`, plus le moteur d'identification `node_modules/shazamio-core/web` → `vendor/shazamio-core`.
- Manifeste : portrait, `network_security_config` limitant le cleartext à `127.0.0.1`/`localhost`, `ACCESS_LOCAL_NETWORK` retirée (inutile pour le loopback, vérifié) et `enableOnBackInvokedCallback=false` pour que `BackHandler` reçoive le bouton retour.
- Navigation dans la WebView : le lien « Séquenceur » (`target="_blank"`) est ouvert dans la même WebView, « ← Retour au Mixer » remonte l'historique, et le bouton retour Android ramène au mixer puis quitte l'app. Debug : bundle JS embarqué (`debuggableVariants = []`, `useDevSupport = false`) et WebView inspectable via `chrome://inspect`.

Vérifié : build debug et release OK, l'app charge la page et exécute le JS (`app.js`, locales, `/api/session`, `/api/health`, stubs `/api/queue`, `/api/library`, `/api/msg/*`), aucune erreur JS. Le parcours playlist mobile est client-side : ajout deck direct, persistance/restauration `localStorage`, scan SAF qui coche tout et écrit `playlist.json`; tests couvrent 1 586 éléments + un ajout après redémarrage simulé. Navigation mixer ↔ séquenceur et lecture YouTube restent vérifiées dans la WebView (durée 272 s, état `PLAYING`, temps qui avance).

### Mode DJ embarqué (16/12/2026)

- `AudioCache.kt` : yt-dlp (API Python) → téléchargement → `ffmpeg-kit` → MP3 LAME `-q:a 0` (VBR ~235 kbps) dans `cache/audio/<id>.mp3`, un verrou par piste, étapes `extract`/`download`/`convert` exposées par `/api/progress/:id`.
- Routes servies : `/api/streams/:id` (JSON compatible Piped, `audioStreams[].url = /api/audio/:id`), `/api/meta/:id`, `/api/video-info/:id`, `/api/audio/:id` (Range, 206), `/api/progress/:id`, `/api/prepare/:id` (202), `/api/download-ready/:id` (HEAD 200/204), `/api/download/:id`. `/api/health` annonce `capabilities.audio = true`, ce qui active le mode DJ côté client.
- yt-dlp est épinglé en wheel dans `assets/python/` (`yt_dlp-2026.12.12-py3-none-any.whl`, importé par zipimport et placé avant la version de l'AAR). Raison : l'AAR `yt-dlp-android:2.0.2` embarque yt-dlp 2026.6.9, qui renvoie `HTTP 403` sur toutes les URL média, et refuse la mise à jour in-app. Mettre à jour = remplacer le wheel dans `assets/python` + la constante `YT_DLP_WHEEL`.
- `dev.ffmpegkit-maintained:ffmpeg-kit-audio:8.1.9` fournit l'API Java `com.arthenica.ffmpegkit.*` et le binaire ffmpeg (arm64-v8a, x86_64) ; le bundle `bundle-audio-shared-lgpl` seul ne contient que `libffmpegkit.so`, sans classes Java.
- Mesures sur l'émulateur API 37 : extraction à froid 7,5 s (3,2 Mo), piste en cache 80 ms, `Range` → 206.
- Reste : `/api/scratch/:id` (tranche pour le scratch vinyle), `/api/audio-info/:id` (ffprobe), les endpoints natifs persistants `/api/queue` et `/api/library`, et `/api/msg/*` réels. Le scratch n'attend plus cette route : la fenêtre ±60 s passe par `Range` sur `/api/audio/:id` et `/api/mobile-folder/file`, et `js/scratch.js` ne réécrit l'URL vers `/api/scratch` que hors shell Android — dans l'app le repli décode le flux au lieu de recevoir un 501 JSON (verrouillé par `tests/test_scratch.js`). La playlist mobile (ajout depuis deck, SAF, inclusion et cues) est déjà persistée côté WebView dans `localStorage`; elle ne dépend pas de ces stubs.

### Mode SoundCloud embarqué (17/12/2026)

- `Soundcloud.kt` : même extracteur que le mode DJ (wheel yt-dlp épinglé, `scsearch` pour la recherche, `api.soundcloud.com/tracks/<id>` pour la résolution), avec la même validation qu'en desktop — identifiant numérique ou permalien `soundcloud.com/<auteur>/<piste>`, profils/playlists/recherches refusés, pagination 10 par page sur 10 pages, cache de recherche 10 min, ordre stable entre deux lots.
- Routes servies : `GET /api/sc/search?q=&page=`, `GET /api/sc/resolve?url=`, `GET /api/sc/streams/:id`, `POST /api/sc/prefetch-flags` (lot de 4 identifiants, verdicts gardés 1 h, relevés espacés de 12 s, `{"previewOnly":[...]}` ; `/api/health` annonce `scPreviewBatch: 4` pour activer le badge côté `js/search.js`), plus `?src=sc` sur `/api/audio/:id`, `/api/download/:id`, `/api/download-ready/:id`, `/api/progress/:id`, `/api/prepare/:id`.
- `AudioCache` gère maintenant deux sources : clé de cache `sc:<id>`, fichier `sc-<id>.mp3` (les MP3 YouTube gardent leur nom historique `<id>.mp3`, le cache existant reste valide), verrou et progression par (source, identifiant), format `bestaudio` sans les variantes *preview*.
- Pistes en aperçu : SoundCloud ne sert qu'un extrait de 30 s pour beaucoup de titres officiels. `Soundcloud.checkPlayable` refuse l'extraction avec un message explicite (« SoundCloud ne fournit qu'un extrait pour cette piste ») au lieu de cacher un MP3 tronqué, et applique la limite de 30 min du mode DJ.
- `/api/health` annonce `capabilities.soundcloud` et `dependencies.ytDlp` : c'est ce drapeau qui fait apparaître le mode SoundCloud dans le menu du header (`state.soundCloudAvailable`).
- Relais d'arrière-plan retiré (24/12) : il dépendait d'une conversion yt-dlp qui échoue (« Sign in to confirm you're not a bot »), donc le `<audio>` `/api/audio/:id` restait en `readyState 0` et la bascule n'avait jamais lieu. `js/media-buttons.js` pilote désormais uniquement les lecteurs réels ; l'état de la chaîne se lit dans le journal de l'app (`js/mobile-debug-log.js`).
- Vérifié sur l'émulateur API 37 : recherche « daft punk » → 10 résultats (le premier, *Get Lucky*, 246 s) en 20 s à froid puis 2 s ; `resolve` 1,9 s ; extraction audio 8,7 s pour 246 s → MP3 256 kbps de 7,9 Mo (durée 246,39 s) ; `Range` → 206 ; lecture du widget SoundCloud (`w.soundcloud.com/player`, état `PLAYING`, 246 s) ; bascule en DJ sur la même piste (audio 21,4 s après 10 s, état `PLAYING`).
- Tests : `SoundcloudTest` (instrumenté, 8 tests sur les helpers purs) + `tests/test_mobile_background_audio.js` étendu au mode SoundCloud (31 vérifs).

### Identification Shazam embarquée (19/12/2026)

- Le serveur embarqué n'implémente pas `/api/identify` (pas de `fpcalc`, pas de repli AcoustID) : la signature Shazam est calculée **dans la page** par le wasm de `shazamio-core` 1.3.1 (le paquet que `server/music-recognition.js` utilise en Node), copié dans `assets/web/vendor/shazamio-core` par `sync-web-assets.sh` et servi en `application/wasm`.
- `js/shazam-local.js` : signature de **12 s** sur les octets du fichier (jamais moins : à 8 s et 10 s Shazam répond 200 avec zéro correspondance, sans erreur), `POST /api/shazam-lookup` pour la recherche, normalisation identique à `normalizeTrack` (titre, artiste, album, année, genre, piste, pochette distante).
- `POST /api/shazam-lookup` (Kotlin) : relais `HttpURLConnection` vers `amp.shazam.com/discovery/v5/…` — le fournisseur ne renvoie pas d'en-têtes CORS, donc la requête ne peut pas partir de la WebView. Signature validée (préfixe `data:audio/vnd.shazam.sig;base64,`, `samplems > 0`, 200 k caractères max), réponse plafonnée à 2 Mio, codes 400 `shazam-signature`, 429 `shazam-rate-limited`, 502 `shazam-http`, 504 `recognition-timeout`.
- `/api/health` annonce `capabilities.shazamLookup` : c'est ce drapeau qui fait choisir le chemin local dans `js/identify-song.js`, sans jamais appeler une route absente.
- Écriture des tags **portée dans la page** : `js/id3-write.js` réécrit l'ID3v2 avec les mêmes règles que `server/media.js` (version conservée, v2.3 UTF-16/TYER, v2.4 UTF-8, frames tierces et pochette intactes) ; `/api/identify/save` et `/api/identify/tagged-file` restent desktop, mais ne sont plus appelés depuis l'appareil. Le fichier retagué est écrit par `POST /api/mobile-folder/write` **dans son sous-dossier d'origine** (ancien document supprimé, `QueuePanel.renameLocal` met la ligne et le deck à jour) ou, hors dossier associé, par `POST /api/mobile-save` dans Téléchargements. Le dossier d'origine est annoncé en lecture seule dès l'ouverture de la fenêtre. `identify.saveDesktopOnly` ne reste que pour un tag non réécrivable (ID3v2.2, `unsync`).
- Vérifié sur l'émulateur API 37, dans la WebView de l'app (APK debug piloté par CDP) : MP3 de 3,3 Mo lu depuis le cache → signature 11 997 ms calculée sur l'appareil → relais 200 → « Pourquoi n'essaies-tu pas ? (Remasterisé en 2015) — Téléphone / Au cœur de la nuit », 1,9 s. Popup ouverte depuis l'app : titre, album, année et genre remplis, champs en lecture seule, bouton d'écriture désactivé.
- Tests : `tests/test_shazam_local.js` (relais, codes d'erreur, normalisation, jsdom), cas « appareil » dans `tests/test_identify_song.js` (aucun POST `/api/identify`, retour au serveur desktop quand la capacité disparaît) et 3 tests instrumentés (`shazamLookup` annoncé, signature refusée hors format, wasm servi en `application/wasm`).

Reste à faire pour la v1 : `/api/scratch/:id`, `/api/audio-info/:id`, éventuels endpoints natifs `/api/queue`/`/api/library` et `/api/msg/*` réels. La file actuellement utilisée par l'app est persistée dans WebView `localStorage`, et le parcours SAF écrit `playlist.json`. `/api/scratch/:id` n'est pas bloquant pour la platine : la fenêtre ±60 s se sert par `Range` et le repli mobile décode le flux au lieu d'appeler la route absente.

### Sauvegarde sur l'appareil et vignettes de playlist (24/12/2026)

Trois défauts constatés dans l'APK, corrigés ensemble parce qu'ils partagent la même cause : la page suppose un bureau.

- **« Save local » inopérant.** `js/local-save.js` cliquait un `<a download>` sur une URL `blob:` ; une WebView ne télécharge rien (aucun `DownloadListener`, et `DownloadManager` ne lit pas `blob:`). `js/mobile-save.js` envoie désormais les octets à `POST /api/mobile-save`, qui écrit dans le dossier SAF associé s'il existe, sinon dans Téléchargements (`MediaStore` dès API 29, `Music` en dessous) : `{ok, target, location, name}`. Le bouton affiche « 💾 Enregistré » et l'emplacement pendant 6 s, l'erreur réelle sinon. L'export de boucle passe `?in=&out=` et est réellement découpé par ffmpeg sur l'appareil (il exportait la piste entière), avec le stamp `YTWM:` posé avant écriture.
- **Sauvegarde d'une identification impossible.** `saveAllowed` était forcé à `false` sur l'appareil et les routes `identify/*` renvoient 501. Le writer `js/id3-write.js` (marques 2.3/2.4, encodage, frames tierces, APIC) réécrit le fichier, `POST /api/mobile-folder/write` le dépose sous le nouveau nom **dans le même sous-dossier** et supprime l'ancien document, `QueuePanel.renameLocal` aligne la playlist et le deck. Hors dossier : `POST /api/mobile-save`. La pochette Shazam est récupérée par `GET /api/mobile-artwork?url=` (pas de CORS chez le fournisseur, 16 Mio max).
- **Vignettes absentes de la playlist.** `FolderLibrary.resolve` renvoie sur Android l'URL de streaming, pas un `File`, et il n'y a pas de `MusicLibrary` : `js/playlist-covers.js` lit maintenant le tag par `Range` (256 Kio, seconde requête seulement si le tag déborde) sur `/api/mobile-folder/file`. Piège corrigé au passage : `typeof file === 'string'` doit être testé **avant** `file.slice`, que les chaînes possèdent aussi.
- **Dossier restauré sans son autorisation.** `FolderLibrary.mobileFolder` démarrait à `false` et `GET /api/mobile-folder` n'était jamais redemandé : `restoreMobileFolder()` le fait au chargement et dans `ensureAccess()`, avec `writeFile`/`renameFile`/`requestWriteAccess` natifs.

Tests web : `tests/test_id3_write_browser.js` (writer relu par `js/id3.js` **et** `server/media.js`, sabotage vérifié), `tests/test_local_save.js` (aucun clic `<a download>`, un seul POST, octets du cache, confirmation puis retour du libellé), `tests/test_identify_song.js` (MP3 retagué envoyé au serveur ; fichier du dossier réécrit sur place, dossier d'origine affiché), `tests/test_queue_panel.js` (`renameLocal` sans appel serveur, persistance `ytwm.mobileQueue.v1`), `tests/test_playlist_covers.js` (pochette par `Range` sur l'URL mobile) et `tests/test_folder_library.js` (dossier retrouvé au lancement). Suite complète : 60/60.

- [x] Route de sauvegarde sur l'appareil (`POST /api/mobile-save`), boucle découpée par ffmpeg.
- [x] Écriture ID3 dans la page + écriture dans le sous-dossier d'origine (`POST /api/mobile-folder/write`), pochette via `/api/mobile-artwork`.
- [x] Vignettes de playlist par `Range` sur `/api/mobile-folder/file`, dossier SAF restauré au lancement.
- [ ] Tests instrumentés (émulateur) des trois routes d'écriture : `mobile-save`, `mobile-folder/write`, `mobile-artwork`.
- [ ] Vérifier sur téléphone l'affichage des vignettes et une sauvegarde d'identification réelle (dossier SAF avec sous-dossiers).

### Playlist mobile : tête du mix et dossier démonté (28/12/2026)

Deux défauts signalés sur l'APK, une seule cause de fond : une piste locale servie par **URL** n'a pas la même identité qu'un `File` du bureau.

- **« Lancer le mix » repartait du haut de la liste.** `PlaylistMix.deckHas()` identifiait un fichier local par `state.localFiles[deck].name`. Sur Android, `FolderLibrary.resolve` rend l'URL `/api/mobile-folder/file?path=…`, donc `loadQueuedLocalFile` reçoit une **chaîne** : `localFiles[deck]` est cette chaîne, `.name` vaut `undefined`, et aucune ligne ne « correspondait » à la voie qui jouait. `playingEntry()` renvoyait `null` → `startFromTop()`, qui rechargeait la première ligne **et remplaçait le morceau en cours**. Le même trou faisait arrêter net un mix en cours dès qu'une ligne était lancée à la main (`interrupted()` voyait une tête qui n'était plus là). L'identité est maintenant le **chemin relatif exact** (`state.localQueuePaths[deck]`, puis `player.lastLocalPath`), le nom ne servant plus que de repli pour un fichier choisi au sélecteur. Vérifié sur émulateur au vrai tap : ▶ sur la 2ᵉ ligne puis « Start mix » → `Mix 2/3 · A · Piste-1 — suite : Piste-2`, voie A jamais rechargée (le temps a continué de 4,2 s à 14,2 s), Piste-2 préchargée en pause sur B. Avant correctif, la même manip donnait `1/3 · Piste-0` avec Piste-1 remplacé.
- **Clé USB « démontée » après une période d'inactivité, puis « Fichier local introuvable ou illisible ».** `GET /api/mobile-folder/file` servait la **taille figée du dernier scan** et un URI en cache : après remontage, le `Content-Length` dépassait le fichier réel (flux tronqué → erreur du `<audio>`) ou le document ne répondait plus du tout (404 définitif, playlist morte jusqu'au prochain choix de dossier). Reproduit sur émulateur en remplaçant un MP3 de 180 s par un de 60 s sans rescanner : la lecture s'arrêtait à l'ancienne longueur. Correctifs : `MobileFolderStore.open()` rouvre le document, relit la taille **sur le descripteur** (`statSize`) et **rescane l'arbre une fois** si le document ne répond plus (auto-réparation au remontage) ; `refresh()` ne détruit plus l'instantané quand le fournisseur est injoignable ; `initialize()` **garde l'URI persistée** au lieu de `clear()` si le scan échoue au démarrage (clé pas encore montée) ; la route répond `410 folder-unreachable` (et non `404 not_found`) quand le dossier est associé mais injoignable, ce que `loadQueueItemOnDeck` traduit par « Dossier ou clé USB injoignable (démontée). Rebranchez-la puis rejouez la piste. » Une sonde HEAD précède désormais le chargement d'une URL de dossier. Preuve après correctif : `Content-Length: 546889` (taille réelle) là où l'instantané annonçait 1 626 196, `Range: bytes=0-1023/546889` correct, et la piste joue ses 60 s.

Tests : `tests/test_playlist_mix.js` (6 assertions neuves : tête = morceau joué, voie intacte, suite préchargée, tête tenue au tick suivant, adoption d'une autre ligne sans arrêt du mix — toutes rouges sans le correctif), `tests/test_queue_row_play.js` (sonde HEAD, 410 annoncé, rien de chargé sur dossier injoignable, chargement nominal après sonde), `tests/test_audio_player.js` (erreur en cours de lecture d'une piste de dossier : `410` → « clé USB injoignable », `404` → « fichier absent », sonde muette → message générique ; 2 rouges sans le correctif) et `LocalServerTest` (test instrumenté `folderFileAnswersGoneWhileTheSelectedTreeIsUnreachable`, 410 + `folder-unreachable` avec une URI persistée injoignable ; suite Android 38 tests, 0 échec).

Éprouvé sur l'émulateur avec le dossier réellement disparu (déplacé hors de `Download`, équivalent d'une clé débranchée) : appui sur `▶` → « Dossier ou clé USB injoignable (démontée). Rebranchez-la puis rejouez la piste. » et rien de chargé ; dossier remis en place → le même appui rejoue la piste (fondu vers B) sans réassocier le dossier.

- [x] Identité d'une piste locale par chemin relatif : le mix démarre sur le morceau en cours, la suite est programmée.
- [x] Route de fichier SAF : taille relue à chaque requête, rescan d'auto-réparation, `410 folder-unreachable`, URI persistée conservée.
- [ ] Rejouer le scénario sur un vrai téléphone avec une clé USB qui se démonte (l'émulateur ne peut pas éjecter son stockage).

### Veille du dossier et événements de volume (28/12/2026)

Le démontage vient du système, pas d'un débranchement : aucune application ne peut épingler un volume USB OTG sans root. Deux moyens réduisent la panne à défaut de l'empêcher :

- **Veille** (`FolderWatch.kt`, lancé depuis `MainActivity.onStart`) : tant qu'un dossier est associé, la racine du tree SAF est interrogée toutes les 120 s (`MobileFolderStore.probe`). Un volume sollicité est bien moins souvent traité comme inactif ; c'est le seul levier côté app, aucune application ne pouvant épingler un volume USB OTG sans root. Coût : deux requêtes de provider toutes les deux minutes (liste des racines + document racine), aucune lecture de fichier.
- **Écoute des volumes** : `StorageManager.registerStorageVolumeCallback` (API 24+) déclenche une sonde immédiate à chaque changement d'état de volume, donc à l'éjection comme au remontage.
- **Conséquence côté page** : une transition publie `folder-ejected` / `folder-mounted` dans la même file unique que les touches média (`/api/mobile/command`, lue toutes les 300 ms) ; `js/mobile-command-poll.js` les remet à `FolderLibrary.setReachable()`, trace « dossier démonté · clé USB injoignable » / « dossier remonté · playlist relue » et, au remontage, **rescane le dossier** avant de relire les lignes (`QueuePanel.invalidate`) : sans ce rescan, `FolderLibrary.resolve` refusait un chemin absent de son dernier scan et la piste restait « introuvable ». `PlaylistMix.status().folderMissing` tient compte du drapeau : la popup affiche « dossier des MP3 non associé (📁 Depuis dossier) » et le lien vers le sélecteur. `/api/mobile-folder` expose `reachable` (sonde faite sur le worker HTTP, jamais sur le fil principal) et la page le lit dès la restauration du dossier, pour ne pas afficher « joignable » après une relance pendant que la clé est absente.
- **Rescan de rattrapage** : `FolderLibrary.resolve` retente un scan unique quand le chemin manque au dernier scan (clé remontée entre-temps), avec un garde-fou pour ne jamais boucler.
- **Distinction 410 / 404** : quand un fichier ne s'ouvre pas, la route sonde la racine — elle répond → `404 not_found` (morceau renommé ou retiré), elle ne répond pas → `410 folder-unreachable` (dossier ou clé hors d'atteinte). Le bandeau couvre les deux cas : « Dossier ou clé USB injoignable (démontée ou dossier renommé). Rebranchez la clé ou réassociez le dossier, puis rejouez la piste. », annoncé en `role="alert"` (Modern Web Guidance : une erreur de lecture bloque la suite de l'écoute, donc assertive).

Tests : `tests/test_mobile_command_poll.js` (7 assertions : publication, journaux, aucune action sur les touches, relecture des lignes au remontage — 5 rouges sans le correctif), `tests/test_playlist_mix.js` (`folderMissing` vrai sur dossier injoignable, faux sur dossier joignable — rouge sans le correctif), `LocalServerTest` (`probeReportsAnUnreachableTreeAndPublishesTheFlag` : sonde fausse, drapeau publié, `"reachable":false` dans la réponse).

- [x] Veille périodique du tree SAF et détection immédiate par changement de volume.
- [x] Commandes `folder-ejected` / `folder-mounted` jusqu'à la page, `folderMissing` alimenté.
- [ ] Mesurer sur téléphone l'effet réel de la veille sur la durée de montage d'une clé USB OTG (l'émulateur ne démonte pas son stockage).

## Tests

Deux suites, exécutables séparément :

| Suite | Commande | Portée |
|---|---|---|
| Unitaire (Jest) | `cd mobile && npm test` | `App.tsx` : URL `localhost:18734`, verrouillage de la WebView, hook de navigation, retour matériel (mixer → `exitApp`, ailleurs → `history.back()`), messages malformés ignorés, splash, écrans d'erreur `onError`/`onHttpError` (17 tests ; **16 verts le 28/12/2026** — `forwards a Bluetooth media key` attend encore l'ancien pont `ytwmMediaCommand`, remplacé le 24/12 par la file `GET /api/mobile/command`) |
| Instrumentée (Android) | `cd mobile && npm run test:android` | `LocalServer` en HTTP loopback réel : `health` annonce `audio:true`, token de session, 501 sur route non implémentée, identifiants vidéo invalides, `/` → `index.html`, 404 sur asset absent, HEAD sans corps, `Range` → 206 borné sur l'audio en cache, refus du path traversal (39 tests `@Test` : contrat loopback, assets/Range, path traversal, routes SAF, helpers SoundCloud, relais `POST /api/shazam-lookup` et wasm d'identification servi en `application/wasm`) |

Suite web du dépôt (desktop) au 28/12/2026 : `npm test` **62/62** — dont `tests/test_scratch_slice.js`, réécrit sur une fixture MP3 déterministe (voir `improve-test-coveraga.md`, phase 8).

À savoir :

- `npm test` a besoin de `transformIgnorePatterns` (react-native-webview et safe-area-context livrent de l'ESM non transpilé), sinon Jest échoue au parsing avant le premier test.
- `npm run test:android` démarre `LocalServer` sur le **port 0** : la suite peut tourner pendant que l'app écoute déjà sur 18734.
- La suite instrumentée a trouvé trois défauts réels, corrigés dans `LocalServer.kt` :
  1. un `Range` sur un asset texte renvoyait tout le fichier (NanoHTTPD gzippe les `text/*` et `/json`, ce qui force le transfert *chunked* de la totalité du flux) ;
  2. une réponse `HEAD` annonçait `Content-Length: 0` pour un asset (le corps vide était pris pour la longueur) ;
  3. un `HEAD` gzippé écrivait un corps que le client ne lit jamais : les octets restaient dans la connexion keep-alive et corrompaient la réponse suivante (`Unexpected status line: ‹gzip›`). Désormais `useGzipWhenAccepted` refuse le gzip sur `HEAD`.
- Non couvert : `AudioCache` (extraction yt-dlp + ffmpeg, dépend du réseau et de YouTube), et les vues web du mixer (couvertes par la suite du dépôt desktop).

## Versions cibles (relevées le 15/12/2026)

| Composant | Version retenue | Notes |
|---|---|---|
| React Native | 0.89.1 | retenu pour le socle (CLI, pas Expo) |
| react-native-webview | 14.0.1 | |
| compileSdk / targetSdk | 37 (Android 17) | plateformes dispo : 37.0, 37.1, 37.2 |
| build-tools | 37.0.0 | |
| minSdk | 26 | impose les binaires ffmpeg-kit (API 26+) |
| ffmpeg | `dev.ffmpegkit-maintained:ffmpeg-kit-audio:8.1.9` | binaire ffmpeg + API Java `com.arthenica.ffmpegkit.*` ; `ffmpeg-kit-extended` n'a pas été retenu (bundle sans classes Java) |
| yt-dlp | `dev.ffmpegkit-maintained:yt-dlp-android:2.0.2` + wheel `yt_dlp-2026.12.12` dans `assets/python` | l'AAR embarque 2026.6.9 qui renvoie 403 ; le wheel épinglé est importé en premier (zipimport) |
| JDK / Node | JDK 17, Node 24 | déjà installés |

Contraintes Android 17 (targetSdk 37) à intégrer dès la conception :

- **Verrouillage portrait (écarté)** : pour les apps ciblant 37, les contraintes d'orientation sont ignorées sur les grands écrans (sw ≥ 600 dp), sans possibilité de désactivation. L'app ne verrouille donc rien : `fullSensor` sur téléphone, et le layout adaptatif (2 colonnes … 1 colonne) porte la lisibilité à toutes les tailles.
- **Audio en arrière-plan** : si la lecture continue app en arrière-plan, il faut un service de premier plan avec type d'usage actif (`mediaPlayback`).
- **Mémoire** : limiter la taille du cache MP3 et surveiller la double lecture WebView + FFmpeg sur appareil modeste.

Environnement SDK local mis à jour le 15/12/2026 (fait) :

| Paquet | Version installée |
|---|---|
| cmdline-tools | `latest` (build 17093898, inclut la nouvelle CLI `android`) |
| platforms | `android-37.0`, `android-37.1`, `android-37.2` |
| build-tools | `37.0.0` |
| platform-tools | `37.0.3` |
| emulator | `37.3.10` |
| system-image | `system-images;android-37.0;google_apis;arm64-v8a` |
| AVD | `Pixel_9_API_37` (booté, `emulator-5556`, Android 17 / API 37, arm64-v8a) |

`ANDROID_HOME` n'est pas exporté dans le shell : utiliser `~/Library/Android/sdk` explicitement, ou l'exporter.
`compileSdk 37` exige **AGP 9.x** (minimum 9.1.1, recommandé 9.2+, 9.5.0 courant en octobre 2026) — à fixer dès la création du projet, sinon le build échoue.

## Légende

- [x] Terminé · [~] Partiellement / en cours · [ ] À faire

---

## Architecture choisie

**Approche : React Native Android + serveur local embarqué en natif.** L'app démarre un serveur HTTP loopback écrit en Kotlin/Java, qui sert l'interface web et les routes `/api/*` ; la WebView charge `http://127.0.0.1:<port>` et appelle ces routes en relatif, exactement comme aujourd'hui. Les conversions et l'extraction sont assurées par des bibliothèques Android : `FFmpegKit` (AAR local) et `yt-dlp-android`. `server/` desktop reste la **spécification fonctionnelle**, pas le code exécuté.

Embarquer Node n'est pas retenu : `nodejs-mobile-react-native` est figé sur Node 16 (dernière release octobre 2024). Le portage consiste donc à réimplémenter les routes utiles en natif, pas à rejouer Express.

La coquille React Native gère :

- Démarrage/arrêt du serveur local et attente de son état prêt avant d'afficher l'app
- WebView connectée au serveur local, sans serveur lancé sur un ordinateur
- Verrouillage d'orientation **portrait**
- **Status bar**, safe areas, splash screen et bouton retour Android
- Permissions réseau nécessaires aux API YouTube et au loopback local

Pourquoi cette approche :

- ✅ Réutilise l'interface web existante et sa logique métier (crossfade, recherche, sync, DSP).
- ✅ Les fonctions serveur existent bien dans l'APK : conversion MP3 par `FFmpegKit`, résolution par `yt-dlp-android`, cache dans le stockage privé.
- ⚠️ Chaque route portée doit être vérifiée sur l'émulateur ; le périmètre v1 est volontairement réduit.
- ⚠️ L'origine WebView ↔ serveur local, le stockage privé et le token local doivent être validés sur appareil.

### Structure de fichiers proposée

```
yt-music-web-mixer/
├── index.html                    # app web existante
├── css/                           # styles existants
├── js/                            # logique existante
├── server/                        # spec fonctionnelle à porter en natif
├── mobile/                        # projet React Native Android
│   ├── android/                   # Gradle, AAR ffmpeg, module serveur natif
│   ├── src/
│   │   ├── App.tsx                # shell, lifecycle serveur + WebView
│   │   ├── components/MixerWebView.tsx
│   │   └── services/LocalServer.ts
│   ├── assets/web/                # frontend synchronisé/bundlé
│   └── package.json
└── mobile-app-tasks-list.md
```

---

## 0. Stack Android retenue et faisabilité (jalon bloquant) [ ]

Socle de départ : projet React Native Android déjà fonctionnel sur cette machine (voir « Référence studease »), mais **mis à niveau** sur les versions courantes (voir « Versions cibles ») : Expo SDK 58 / RN 0.88 (ou bare RN 0.89.1), compile+target SDK 37, minSdk 26, JDK 17, Node 24, NDK 27.1.12297006.

- [x] ffmpeg : retenu `dev.ffmpegkit-maintained:ffmpeg-kit-audio:8.1.9` (AAR, jni arm64-v8a + x86_64, API Java conservée). Le bundle `bundle-audio-shared-lgpl:0.10.5` seul a été écarté : il ne contient que `libffmpegkit.so`, sans aucune classe Java, donc inutilisable depuis Kotlin.
- [x] Repli documenté si `ffmpeg-kit-extended` casse sur RN 0.89 : ancien `ffmpeg-kit-react-native` 6.0.2 + AAR local `ffmpeg-kit-full-gpl` (FFmpeg 6.0, GPL, minSdk 24, plus maintenu) — c'est ce que fait studease.
- [x] `yt-dlp` : retenu `dev.ffmpegkit-maintained:yt-dlp-android:2.0.2` (Maven Central, MIT), qui embarque Python 3.13 en process via Chaquopy — aucun interpréteur à installer sur l'appareil.
- [x] Runtime Node embarqué écarté : `nodejs-mobile-react-native` est figé sur Node 16 (dernière release octobre 2024) et ne suit plus RN/Hermes actuel.
- [ ] Vérifier la licence retenue : `bundle-audio-*-lgpl` suffit pour MP3 (encodage/décodage) et reste redistribuable ; passer en `-gpl` seulement si un codec GPL devient nécessaire (alors l'APK devient GPL).
- [x] Conséquence à acter : le « serveur » n'est pas Express dans l'APK, mais un serveur HTTP loopback natif (Kotlin/Java) réimplémentant les routes `/api/*` du projet, `yt-dlp-android` pour la résolution et `FFmpegKit` pour les conversions. `server/` desktop reste la référence fonctionnelle, pas le code exécuté.
- [x] Prouver dans un APK sur l'émulateur API 37 : résolution réelle d'un identifiant YouTube par `yt-dlp-android`, conversion MP3 par `FFmpegKit`, durée/bitrate validés, cache dans le stockage privé, puis lecture `HTTP Range` depuis la WebView.
- [x] Vérifier que la WebView (`http://localhost:<port>` — `127.0.0.1` est refusé par YouTube, erreur 150) résout bien tous les appels relatifs existants (`/api/...`) et que l'audio reste lisible avec Range.
- [~] Périmètre v1 des routes à porter, avec `server/` comme spec : `system` (session/health/config), `youtube` (streams/meta), `audio` (audio/scratch/progress/prepare), `queue`, `library`, `messages`. `soundcloud.js`, `music-recognition.js`/`identify.js` (`fpcalc`) et `media.js` restent hors v1 sauf décision contraire — l'identification Shazam est désormais portée hors de ce périmètre par la WebView (`js/shazam-local.js` : signature wasm embarquée + `POST /api/shazam-lookup`), l'écriture des tags étant portée dans la page (`js/id3-write.js`) avec écriture sur l'appareil (`/api/mobile-folder/write`, `/api/mobile-save`). Porté à ce jour : `system`, `youtube`, `audio` (dont `progress`/`prepare`/`download`) et le parcours mobile playlist SAF/`localStorage` côté client ; `/api/queue`, `/api/library` et `msg` natifs restent des stubs.
- [ ] Si une route indispensable n'est pas portable, arrêter avant le portage UI et réviser l'architecture.

## 1. Socle projet (studease, mis à niveau) [x]

- [x] Socle Gradle créé directement dans `mobile/` (RN 0.89.1, CLI) et réaligné : `buildToolsVersion 37.0.0`, `minSdk 26`, `compileSdk/targetSdk 37`, `ndkVersion 27.1.12297006`, `kotlinVersion` récent, `newArchEnabled=true`, `hermesEnabled=true`.
- [x] Dépendance ffmpeg : `dev.ffmpegkit-maintained:ffmpeg-kit-audio:8.1.9` (aucun AAR local, aucune exclusion à maintenir).
- [x] Paquets SDK installés et AGP compatible `compileSdk 37` (build debug et release verts).
- [x] `YtDlp.init(context)` appelé une fois par `AudioCache.ensurePython()`, puis le wheel épinglé remplace l'extracteur de l'AAR.
- [x] Projet `mobile/` créé, `react-native-webview` 14.0.1, `react-native-safe-area-context`, portrait et splash.
- [x] Sans objet en pratique : le bundle JS est embarqué (`debuggableVariants = []`, `useDevSupport = false`), donc Metro n'est pas sollicité au démarrage.

---

## 2. Serveur local et cycle de vie [ ]

- [x] `NanoHTTPD` 2.3.1, `LocalServer` démarré/arrêté par `MainActivity` (`onStart`/`onStop`).
- [~] Frontend bundlé et routes `/api/*` servis depuis `127.0.0.1:18734`, allowlist statique d'assets et refus du path traversal testés ; le **token** (`/api/session`) est émis mais pas encore exigé sur les routes.
- [x] Porter `system` : `GET /api/session` (jeton), `GET /api/health`, `GET /api/ready`, `GET /api/config`.
- [x] Porter `youtube` : `GET /api/streams/:id` via `yt-dlp-android` (`-J`), `GET /api/meta/:id`, `GET /api/video-info/:id`.
- [x] Porter `audio` : conversion MP3 par `FFmpegKit`, cache privé borné, `GET /api/audio/:id` avec `Range`, `/api/progress`, `/api/prepare`.
- [x] Porter l'identification : `POST /api/shazam-lookup` (relais de la signature vers Shazam) + `capabilities.shazamLookup`, la signature elle-même étant calculée dans la WebView (`js/shazam-local.js`). `/api/identify`, `/api/identify/save` et `/api/identify/tagged-file` restent desktop ; l'écriture ID3 est portée dans la page (`js/id3-write.js`) et l'enregistrement passe par `POST /api/mobile-folder/write` ou `POST /api/mobile-save`.
- [~] Porter `queue` et `library` côté serveur : `/api/queue` et `/api/library` restent des stubs. Le parcours playlist mobile est livré côté client : file WebView dans `localStorage`, ajouts depuis les decks sans `/api/msg/send`, scans SAF récursifs et écriture de `playlist.json` ; streaming des fichiers par `/api/mobile-folder/file` avec `Range`.
- [x] Playlist Android (côté WebView) : scans SAF recréent chaque entrée cochée, remplacent les exclusions précédentes, écrivent `playlist.json` et sauvegardent la file/cues/inclusions dans `localStorage` (`ytwm.mobileQueue.v1`). Les ajouts YouTube et locaux SAF depuis un deck passent directement par `QueuePanel`; tests couvrent 1 586 pistes après redémarrage simulé et l'absence d'appels aux routes queue/message stubs. Le filtre de recherche de la popup est mémorisé à part (`ytwm.queueQuery.v1`, `domStorageEnabled` actif dans `App.tsx`) et restaure le périmètre au démarrage, comme sur desktop : mix, `>>` et bandeaux Playlist ne sortent pas des lignes affichées.
- [x] Implémenter `LocalServer` côté RN : démarrage unique, readiness `/api/health`, erreurs visibles, arrêt/reprise, aucun processus orphelin.
- [x] Ne monter la WebView qu'après readiness; au redémarrage, réutiliser le cache natif, restaurer la file depuis `localStorage` et reproposer le dossier SAF autorisé.
- [x] Ne pas activer cleartext pour des hôtes réseau arbitraires; borner strictement le loopback.

---

## 3. Orientation, shell et contraintes Android 17 [ ]

- [x] `android:screenOrientation="fullSensor"` dans `AndroidManifest.xml` : l'app suit la rotation, plus aucun verrou d'orientation.
- [x] Layout adaptatif plutôt qu'un verrou (l'API 37 ignore le lock au-delà de sw 600 dp) : `.decks` passe à deux colonnes dès qu'il y a de la largeur, une seule en portrait étroit.
- [x] Paysage sur téléphone : en-tête compact, decks A et B côte à côte. Vérifié en Chromium à 915×412, 844×390 et 667×375 : 2 colonnes, aucun débordement horizontal.
- [ ] Vérifier la rotation sur appareil : elle ne doit pas interrompre la lecture (`configChanges` couvre déjà `orientation|screenSize`, donc pas de recréation d'activité).
- [x] **Lecture en arrière-plan** (API 37) : `PlaybackService` (foreground service `mediaPlayback`) + wake lock + notification, démarré/arrêté par `PlaybackModule.kt` sur signal du hook JS (`{type:'playback'}`). `MainActivity.onStop()` ne coupe plus le serveur tant que le service tourne.
- [x] **Play/pause depuis un casque Bluetooth** : une WebView ne reçoit jamais les touches média, donc `PlaybackService` tient une `MediaSession` (`android.media.session`, sans dépendance Gradle) active tant qu'un morceau est chargé, `PlaybackModule` émet `ytwmMediaCommand`, `App.tsx` injecte `window.MediaButtons.play()/.pause()` et `js/media-buttons.js` applique la commande aux deux voies (pause = toutes les voies audibles, play = celles retenues ; en mode YouTube relayé, le son est rendu à l'embed avant la pause). Service et session survivent volontairement à la pause, sinon la touche play du casque n'aurait plus de destinataire. Tests : `tests/test_media_buttons.js` (21 vérifs), Jest `mobile` (17). **Reste à valider sur téléphone avec un vrai casque.**
  **Corrigé le 27/12 — « la touche marche puis plus rien »** : la veille de page (`js/mobile-keepalive.js`), seule chose qui empêche Chromium de geler la page cachée, ne se déclenchait que sur `state.videoIds` / `state.localQueuePaths`. Un fichier local **servi par URL** — playlist d'un dossier, clé USB, mix automatique — n'a ni l'un ni l'autre (`loadLocalUrlOnDeck` les vide, seul le lecteur garde `lastLocalPath`) : la veille s'arrêtait au démarrage du mix (« veille · arrêtée » dans le journal), et quelques minutes plus tard la page gelée n'exécutait plus le relevé de commande, donc la touche du casque tombait dans le vide. Elle interroge maintenant `MediaButtons.hasTrack()` (règle unique) et relance son `<audio>` s'il a été mis en pause par une interruption système. Mesures émulateur : avec un fichier chargé par « Load local », touche appliquée 11 min en arrière-plan **et** sous Doze forcé (`deviceidle force-idle`) ; avec la playlist de dossier (cas de la clé USB), la veille s'arrêtait bien au lancement du mix avant correctif. `tests/test_mobile_keepalive.js` (18 vérifs, dont 5 rouges sans le correctif) et `tests/test_mobile_command_poll.js` (11) pinnent le cas ; le relevé journalise désormais un trou de plus de 3 s entre deux passages (« relevé suspendu N s »), preuve d'une page gelée.
- [x] **Icône de l'app** : dérivée de `favicon.ico` (badge de table de mixage) par `mobile/scripts/make-launcher-icons.sh` — le champ blanc du favicon devient transparent (détourage au remplissage depuis les coins), puis `ic_launcher_foreground` (canevas 108 dp, motif à 48 %) et un `adaptive-icon` `mipmap-anydpi-v26` sur fond blanc, pour les deux variantes (`ic_launcher`, `ic_launcher_round`). Pas d'icône bitmap par densité : à `minSdk` 26 elle est inutile, et un PNG de densité **gagne** sur l'`anydpi-v26` à la sélection de ressource — mesuré sur émulateur, le badge occupait 85 % du cercle blanc au lieu de 71 % (proportion de l'icône YT Music voisine). Vérifié sur émulateur Pixel_9_API_37 (ratio badge/cercle 0,711) et dans l'APK (`aapt2 dump resources` : XML adaptatif + 5 densités d'avant-plan, aucune icône bitmap).
- [x] **Mode DJ en arrière-plan** : fonctionne (le son sort d'un `<audio>` same-origin servi par le serveur embarqué).
- [~] **Mode YouTube en arrière-plan** : l'embed coupe son audio quand la page devient `hidden`, et Chromium gèle alors les scripts de la page. Le relais `<audio>` tenté le 16/12 est retiré (conversion yt-dlp indisponible, `readyState` figé à 0). Reste : décider d'une voie native (ExoPlayer) si l'arrière-plan doit être couvert.
  Deux causes du « son qui continue quelques secondes puis s'arrête » (signalé sur téléphone) : (1) `MainActivity.onStop()` coupait le serveur loopback — le relais perdait sa source au bout du tampon ; il n'est plus arrêté qu'en `onDestroy()` ; (2) le hook natif ne voyait aucune lecture en mode YouTube (aucun `<audio>` dans la page, l'embed est dans une iframe cross-origin) donc `PlaybackService` ne démarrait pas — le module expose maintenant `isPlaying()` et le hook rapporte l'état dès `visibilitychange`. Vérifié sur émulateur (bascule automatique au HOME, relais toujours en lecture 33 s après, 36,8 → 69,3 s, service au premier plan, `/api/health` 200) **et validé sur téléphone par l'utilisateur (16/12)**. Tests : `tests/test_mobile_background_audio.js` (26 vérifs).
- [x] **Mémoire (crash émulateur)** : le renderer Android dépassait 2,3 Go et le lowmemorykiller le tuait (écran figé). Mesures : `[scratch] PCM=99,4 Mo` par voie (morceau entier) et tracé d'onde décodé plein régime (3,8 Go pour un mix de 3 h). Correctifs : fenêtre scratch ±60 s (`js/scratch.js`), tracé en 8 kHz puis décodage progressif par tranches de 2 min avec seulement 600 pics conservés (`AudioEngine.decodePeaksProgressive`), et libération du PCM complet après le tracé. Résultat mesuré : renderer 279 Mo stables, tracé 3 h = 2 Ko de pics, tranche scratch 703 Ko / 22 Mo PCM.
- [x] **AVD** : `Pixel_9_API_37` était configuré sans GPU (`hw.gpu.enabled=no`) avec 2 Go de RAM → rendu logiciel + kill. Passé à `hw.gpu.enabled=yes`, `hw.gpu.mode=host`, `hw.ramSize=6144`, `vm.heapSize=512`.
- [x] **Bascule de mode (YouTube ↔ DJ ↔ SoundCloud)** : la voie reste détruite puis recréée (le mode DJ n'affiche pas de vidéo), mais le cadre n'est plus vide pendant l'opération : `.deck-player.is-switching` affiche un voile sombre « Bascule vers … » jusqu'au montage du nouveau lecteur. Vérifié sur émulateur : classe posée puis retirée pour YouTube → DJ et DJ → YouTube.
- [ ] **Bascule de mode, continuité parfaite** : pour supprimer tout saut visuel, il faudrait conserver l'embed et ne remplacer que la source audio (le mode DJ n'a pas de vidéo, donc la fenêtre YouTube disparaît de toute façon quand on quitte YouTube).
- [ ] **Reste à valider** : bascule réelle sur téléphone (l'émulateur ne permet plus d'inspecter la WebView : `Runtime.evaluate` muet alors que `Page.*` répond).

---

## 4. Coquille native (shell) [ ]

- [x] **Status bar** : `<StatusBar barStyle="light-content" backgroundColor="#0f1115" />` (thème sombre, couleur de fond `#0f1115` = `body` du CSS web)
- [~] **Safe areas** : wrapper principal avec `<SafeAreaProvider>` + `<SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: '#0f1115' }}>` (pas de bottom safe area — la barre de mixage web gère sa propre marge)
- [x] **Splash screen** : écran de démarrage fond `#0f1115` + logo/titre "🎵 YT Music Web Mixer" en blanc, disparaît quand la WebView a fini de charger (`onLoadEnd`)
- [x] **App.json** : nom d'app `YTMusicMixer`, `displayName`, icône, splash (fond `#0f1115`)
- [ ] **Icône app** : générer les icônes Android (`mipmap-*/ic_launcher.png`) — réutiliser le `favicon.ico` ou créer une icône dédiée
- [x] Vérifier que le contenu WebView remplit tout l'écran sous la status bar (pas de marge blanche en haut)

---

## 5. WebView et assets web Android [ ]

### 5.1 Copie des assets web

- [x] Créer `mobile/assets/web/` (généré, git-ignoré)
- [ ] Copier `index.html`, `css/`, `js/` depuis la racine du projet vers `mobile/assets/web/`
- [x] Définir l'URL d'origine locale du backend embarqué et configurer la WebView pour la charger après readiness; traiter HTTPS/API YouTube et origines distantes sans désactiver globalement les protections WebView.
- [x] Vérifier que les endpoints du backend restent joignables depuis les scripts web, y compris audio HTTP Range et événements SSE si utilisés.
- [x] Synchroniser `index.html`, `css/`, `js/` dans les assets Android avant build; conserver un build reproductible.
- [x] Tester l'origine IFrame YouTube avec l'URL retenue (pas avec `file://`).

  ```tsx
  <WebView
- [ ] Dans la configuration WebView, activer JavaScript, DOM storage et lecture inline nécessaires; n'autoriser l'accès fichier/universel que si l'architecture retenue le requiert et après test de sécurité.
- [ ] Tester le chargement des 2 lecteurs de test (`lfmxnzJAbl8`, `sBBxnnIQ-Vk`) au démarrage de l'app

---

## 6. Compatibilité YouTube IFrame en WebView [ ]

- [x] **JavaScript activé** dans la WebView (`javaScriptEnabled={true}`) — requis pour l'API IFrame
- [x] **Chargement du script API** : `https://www.youtube.com/iframe_api` doit se charger → permissions réseau OK
- [x] **localStorage** activé :
  - Android : `domStorageEnabled={true}` ; la playlist `ytwm.mobileQueue.v1` (1 587 éléments avec cues/inclusion) a été restaurée dans un nouveau contexte WebView simulé.
  - [ ] Vérifier encore sur téléphone réel la persistance de la clé API, des `videoIds` et des autres réglages après fermeture/relance.
- [ ] **Autoplay muted** : la politique du navigateur (WebView) exige `muted:1` pour l'autoplay. L'app web le fait déjà (`playerVars.mute = 1`). Vérifier que les 2 lecteurs démarrent bien en muted sans geste utilisateur
- [ ] **Bouton unmute** : vérifier que le tap sur « Activer le son » déclenche `unMute()` dans la WebView.
- [~] **`playsinline: 1`** : vérifier que la vidéo reste intégrée à la WebView.
- [x] Tester `loadVideoById`, `playVideo`, `pauseVideo`, `seekTo`, `setVolume`, `mute`, `unMute` depuis l'UI web dans la WebView
- [ ] Vérifier que `onError` (codes 100/101/150) s'affiche correctement dans la voie concernée

---

## 7. Recherche YouTube Data en WebView [ ]

- [ ] **`fetch()` vers `https://www.googleapis.com/youtube/v3/search`** : valider depuis la WebView servie par l'origine locale retenue.
- [ ] Si la recherche est bloquée, traiter la politique d'origine/CORS dans le serveur intégré sans ouvrir l'accès universel des fichiers.

- [ ] Tester les états UI du panneau de recherche : `idle`, `loading`, `results`, `error`, `no-results`
- [ ] Tester la gestion d'erreurs : 403/429 (quota), 400 (clé invalide), réseau/CORS
- [ ] Tester le fallback sans clé : saisie d'URL/ID → extraction `videoId`
- [ ] Tester la pagination ‹ › et l'historique des résultats
- [ ] Vérifier que la clé API saisie dans la modal Paramètres persiste via `localStorage` en WebView (reloader l'app → clé toujours là)

---

## 8. Crossfader & contrôles de mixage en WebView [ ]

- [ ] Tester le slider de crossfade en tactile sur Android.
- [ ] Si le thumb est trop petit au touch (15×30px), envisager un **agrandissement de la zone tactile** sans changer le visuel (CSS `padding` invisible ou `touch-action: none` + events personnalisés)
- [ ] Vérifier le calcul equal-power en temps réel (`playerA.setVolume(vA * master/100)`)
- [ ] Tester `play both` / `pause both` / `sync B→A` / `sync continu` / `master volume`
- [ ] Tester le **crossfade progressif par paliers** (sliders dans la modal Paramètres)
- [ ] Vérifier l'affichage des volumes A/B et master synchronisé avec la cible

---

## 9. Adaptations Android du CSS existant [ ]

Le CSS empile les decks sous 980 px **en portrait** (`@media (max-width: 980px) and (orientation: portrait)`). En portrait mobile (~390-414px), l'app passe donc en layout 1 colonne (deck A empilé au-dessus du deck B), et un téléphone en **paysage** (667-915 px de large) garde les deux decks côte à côte. La barre de mixage est `sticky`, au bas du viewport, avec un `z-index` supérieur aux lecteurs, dans tous les modes (YouTube, DJ, SoundCloud) et à toutes les tailles. Sous 980 px, elle passe sur plusieurs lignes (aucun défilement horizontal : il cachait des commandes sans indice), crossfader et master en premier ; le bloc paysage compacte seulement l'en-tête et les decks. Le badge BPM n'affiche que le chiffre et se comprime dans la largeur du deck.

- [x] Barre de mixage visible et calée en bas en desktop, portrait et paysage, dans les trois modes : vérifié en Chromium par géométrie et hit-test de la barre
- [x] Rendu 1 colonne en portrait : deck A → deck B, barre de mixage collante
- [x] Rendu 2 colonnes en paysage, barre de mixage sur une seule ligne : vérifié à 915×412, 844×390 et 667×375
- [ ] Forcer **2 colonnes côte à côte aussi en portrait** (comme sur l'image de référence) : écarté pour l'instant, les lecteurs tomberaient à ~180px chacun → peu lisible.
- [ ] **Viewport meta** : `index.html` a déjà `<meta name="viewport" content="width=device-width, initial-scale=1.0">` → correct pour mobile
- [ ] **Scroll** : vérifier que le scroll vertical dans les résultats de recherche (`.deck-results { max-height: 260px; overflow-y: auto }`) fonctionne au touch en WebView
- [ ] **Zoom au double-tap** : désactiver pour éviter le zoom involontaire sur les sliders → ajouter `<meta name="viewport" ... maximum-scale=1.0, user-scalable=no">` (ou `touch-action: manipulation` sur le body)
- [ ] **Taille des boutons** : vérifier que les boutons de la barre de mixage et des decks sont assez grands au touch (min 44×44px recommandé Apple HIG). Si trop petits, ajouter un CSS mobile avec `min-height: 44px` sur `.mixer-btn`, `.deck-mute-btn`, `.deck-nav-btn`
- [ ] **Modale Paramètres** : vérifier qu'elle s'affiche correctement en plein écran mobile (`max-width: 480px` → pleine largeur) et que le clavier virtuel ne masque pas l'input de clé API
- [ ] **Safe area bottom** : vérifier que la barre de mixage n'est pas masquée par la zone système Android; ajouter une marge si nécessaire.

---

## 10. Communication RN ↔ WebView (postMessage) [ ]

L'app web est autonome → communication RN↔WebView **minimale**. Prévoir un pont pour les features natives futures.

- [ ] Injecter un script d'amorçage (`injectedJavaScript`) au chargement de la WebView :
  ```js
  // Pont RN ↔ Web : expose une fonction pour envoyer des messages à RN
  window.YT_MIXER_BRIDGE = {
    send: (type, payload) => window.ReactNativeWebView.postMessage(
      JSON.stringify({ type, payload })
    )
  };
  true; // requis pour injectedJavaScript
  ```
- [x] Côté RN, handler `onMessage` sur la WebView : parser le JSON et router selon `type`
- [ ] Messages web → RN à implémenter (optionnel) :
  - `{ type: 'video_loaded', payload: { deck, videoId } }` → could trigger native notification or media session
  - `{ type: 'error', payload: { deck, code, message } }` → could show native toast
  - `{ type: 'request_api_key' }` → could open native settings screen
- [ ] Messages RN → web (via `webViewRef.current.injectJavaScript()`) :
  - Ex: injecter la clé API depuis un stockage natif (Keychain/Keystore) si on veut migrer `localStorage` → secure storage natif
- [ ] Documenter le contrat de messages dans `mobile/src/utils/webViewConfig.ts`

---

## 11. Gestion du bouton retour (Android) [ ]

- [x] Handler `BackHandler` Android : intercepter le bouton retour matériel
- [ ] Comportement :
  - Si la modal Paramètres est ouverte → fermer la modal (injecter JS qui appelle `closeModal()`)
  - Sinon → quitter l'app (ou minimiser) avec `BackHandler.exitApp()`
- [ ] Détecter l'état de la modal via `onMessage` (la web app envoie `{ type: 'modal_open' }` / `{ type: 'modal_close' }`)
- [ ] Ou alternative plus simple : injecter `history.back()` si la web app utilise `history` (elle ne le fait pas actuellement) → donc handler custom

---

## 12. Permissions réseau & config native [ ]

- [x] Activer la permission `INTERNET` et vérifier la politique Android requise pour la WebView ↔ serveur loopback; garder les API distantes en HTTPS.
- [ ] Vérifier qu'aucune permission supplémentaire n'est requise (pas d'accès micro/caméra/localisation).

---

## 13. Optimisations performance Android [x]

Mesures et décisions détaillées : `docs/mobile-architecture.md` §11 (protocole, médianes, changements écartés).

- [x] **Encodage MP3 aligné sur le desktop** : `-q:a 5` (VBR) au lieu de `-b:a 256k` — 2× plus rapide à encoder, MP3 ~49 % plus petits, même qualité que `yt-dlp --audio-quality 5` du serveur web. **Révisé ensuite** : la mesure bande par bande contre le flux du fournisseur a montré 8,7 dB de SNR seulement entre 5 et 10 kHz (le haut du spectre presque aussi bruyant que le signal). Passage à `-q:a 0` (~235 kbps, SNR ~20 dB) côté appareil **et** serveur, avec tampon d'encodeur qui purge une fois le cache ; l'APK 1.33-ok embarque ce réglage, un test instrumenté vérifie que l'encodeur du téléphone sort bien > 200 kbps.
- [x] **Horodatage des étapes audio** : `AudioCache` logue `python init <ms>` et `cold <id> extract/download/convert` (niveau Debug) pour mesurer sans deviner
- [x] **Préchauffage Python écarté** : 101–144 ms gagnés mais +38 Mo de PSS permanents (126 → 164 Mo)
- [x] **R8 écarté** : −3,3 Mo d'APK, aucun gain de démarrage, risque de réflexion Chaquopy/NanoHTTPD
- [x] **`defer` sur les 31 scripts écarté** : téléchargement parallèle réel mais médianes inchangées (le coût est le parse/exécution des ~600 Ko de JS)
- [ ] **Recouvrir téléchargement et conversion** : alimenter ffmpeg en flux pendant que `yt-dlp` écrit — jusqu'à −2,6 s sur le premier son
- [ ] **Double lecture YouTube** : la lecture simultanée de 2 vidéos YouTube en WebView peut être lourde sur mobile (RAM/CPU limité). Afficher le warning de l'app web (lourdeur double lecture) de façon visible
- [x] **Hardware acceleration** Android : `android:hardwareAccelerated="true"` (déjà par défaut)
- [x] **Texture rendering** : `renderToHardwareTextureAndroid={true}` sur la WebView
- [x] Vérifier que le scroll est fluide (pas de jank) pendant la lecture des 2 vidéos — 1,14 % d'images saccadées au défilement sur API 37
- [ ] Si saccades : envisager de réduire la qualité vidéo (non contrôlable par l'API IFrame → indiquer à l'utilisateur de le faire manuellement dans le lecteur)
- [ ] Tester sur un appareil modeste (ex: 4 Go RAM) pour évaluer la faisabilité

---

## 14. Build et déploiement Android [ ]

### 14.1 Android (APK / AAB)

- [x] Configurer `android/app/build.gradle` : `applicationId`, `versionCode`, `versionName`
- [x] Générer la keystore de release : `~/.ytwm-keys/ytwm-release.jks` (hors dépôt), propriétés `YTWM_RELEASE_*` dans `~/.gradle/gradle.properties`
- [x] Configurer `signingConfigs` dans `build.gradle` (repli sur la clé debug si les propriétés sont absentes)
- [x] Build APK debug : `cd mobile && npx react-native run-android`
- [~] Build AAB release : `cd android && ./gradlew bundleRelease`
- [ ] Tester l'APK sur un appareil physique en mode portrait (émulateur API 37 seulement pour l'instant)


---

## 15. Tests Android [ ]

Suites automatisées en place (voir « Tests » plus haut) :

- [x] `cd mobile && npm test` — 15 tests Jest sur `App.tsx` (URL, verrouillage WebView, hook de navigation, retour matériel, erreurs)
- [x] `cd mobile && npm run test:android` — 27 tests instrumentés sur `LocalServer`/`Soundcloud` (contrat HTTP, SAF, `Range`, HEAD, path traversal, helpers SoundCloud), qui ont révélé 3 défauts depuis corrigés

- [ ] **Tests fonctionnels** (sur appareils/simulateurs) :
  - [ ] Lancement de l'app en portrait → 2 lecteurs se chargent (vidéos de test)
  - [ ] Recherche YouTube avec clé API → résultats affichés
  - [ ] Sélection d'un résultat → vidéo chargée dans le lecteur
  - [ ] Crossfade A↔B en temps réel (drag du slider tactile)
  - [ ] Play both / pause both
  - [ ] Sync B→A (ponctuel + continu)
  - [ ] Master volume
  - [ ] Mute/unmute par voie
  - [ ] Modal Paramètres (clé API, crossfade progressif)
  - [ ] Persistance : reloader l'app → videoIds et clé API restaurés
  - [ ] Fallback sans clé : saisie d'URL/ID manuelle
  - [ ] Gestion d'erreurs : vidéo supprimée (101/150), quota dépassé (429)
- [ ] **Tests orientation** : rotation de l'appareil → decks côte à côte en paysage, empilés en portrait, lecture non interrompue
- [ ] **Tests bouton retour Android** : ferme modal si ouverte, sinon quitte
- [ ] **Tests performance** : double lecture sur appareil modeste (pas de crash, scroll fluide)
- [ ] **Tests safe area** : vérifier sur un appareil Android avec encoche que rien n'est masqué.

---

## 16. Documentation [ ]

- [ ] Mettre à jour `CLAUDE.md` : documenter l'architecture Android React Native + backend local embarqué, le dossier `mobile/` et la synchronisation des assets web.
- [~] Créer `mobile/README.md` : instructions de build et lancement Android, runtime backend, dépendances et outils embarqués.
- [x] Documenter le pont RN ↔ WebView, les données persistées et les fonctions serveur effectivement portées.
- [x] Documenter l'identification embarquée (wasm `shazamio-core`, relais `POST /api/shazam-lookup`, fiche en lecture seule) dans `docs/mobile-architecture.md` et `CLAUDE.md`.

---

## 17. Évolutions futures Android (optionnel) [ ]

- [ ] **Media Session API native** : afficher les métadonnées du morceau en cours dans les contrôles média Android.
- [ ] **Stockage sécurisé natif** : migrer la clé API YouTube vers le stockage sécurisé Android.
- [ ] **Notifications locales** : alerter quand une vidéo est terminée (état ENDED).
- [ ] **Partage natif** : ouvrir la feuille de partage Android.
- [ ] **Picture-in-Picture** : activer le PiP pour le lecteur principal.
- [ ] **Mode paysage optionnel** : autoriser le paysage sur tablette, layout 2 colonnes forcé.
- [ ] **Publication Google Play** (AAB) — nécessite un compte développeur.

---

## 18. Vignettes et fiche technique des MP3 locaux (2026-12-28) [x]

L'UI mobile est la même que le web : les corrections des vignettes et de la fenêtre Métadonnées
arrivent par `syncWebAssets` (détail côté web : `piped-enhancement-tasks-list.md`, section 44).
Un seul point était propre à l'appareil :

- [x] `js/audio-info.js` — `FolderLibrary.resolve` rend une **chaîne** (URL
      `/api/mobile-folder/file`) et les chaînes possèdent `.slice` : le test `typeof file === 'string'`
      passe désormais avant, et la fiche lit son en-tête par Range. Même piège que les vignettes
      (`js/playlist-covers.js`), qui le géraient déjà.
- [x] `tests/test_audio_info.js` : URL SAF, une seule lecture bornée à 256 Kio, conteneur et taille
      réels (3 assertions).
- [x] APK reconstruit et livré : `mobile/app-yt-mixer.apk` = `app-release.apk` (même sha256),
      signature `CN=YT Music Web Mixer`, `assets/web/js/audio-info.js` byte-identique à la source,
      installé sur l'émulateur (app chargée, popup Playlist OK).
- [ ] `npm run test:android` reste bloqué sur l'émulateur qui porte l'install release
      (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`) : `adb uninstall -k com.ytmusicmixer.app` avant de le lancer.
- [ ] `npm test` (Jest) : 1 échec préexistant (`__tests__/App.test.tsx:207`, relais des touches
      casque), sans lien avec les sources web.

---

## Notes

- **Approche Android :** l'app React Native embarque un serveur HTTP loopback natif; la WebView charge cette origine et appelle les routes `/api/*` en relatif. Aucun serveur sur ordinateur n'est nécessaire.
- **Le verrouillage portrait** se fait au niveau natif Android (`AndroidManifest.xml`), avec la limite API 37 : ignoré sur les écrans sw ≥ 600 dp.
- **Assets web bundlisés** : `index.html` + `css/` + `js/` sont synchronisés dans les assets Android et servis par le serveur local.
- **Portabilité non présumée** : `server/` est la spec; chaque route retenue est réécrite en Kotlin/Java et vérifiée sur l'émulateur. `fpcalc` (repli AcoustID) est hors v1 : l'identification passe par la signature wasm de la WebView et le relais `POST /api/shazam-lookup`, jamais par un binaire natif.
- **Priorité d'implémentation suggérée** : 0 (stack + preuve MP3) → 1 (socle Gradle repris) → 2 (serveur local) → 3 (orientation) → 4 (shell) → 5 (WebView/assets) → fonctions web → APK/tests → documentation.

---

## Référence studease (projet Android fonctionnel sur cette machine)

Chemin : `/Users/alaingaldemas/Documents/studease`. Sert de modèle de configuration et de preuve que la chaîne ffmpeg fonctionne, pas de code à copier — sa stack est en retard sur les versions cibles.

| Élément | Valeur constatée (baseline) | Cible du projet |
|---|---|---|
| Stack | Expo SDK 54 (`expo ~54.0.33`), React Native 0.81.5, React 19.1.0 | Expo SDK 58 (RN 0.88) ou RN 0.89.1 |
| Moteur JS | Hermes, `newArchEnabled=true`, `edgeToEdgeEnabled=true` | identique |
| Android | `minSdk 24`, `compileSdk`/`targetSdk 36`, `buildToolsVersion 36.0.0`, `kotlinVersion 2.1.20` | `minSdk 26`, SDK 37, build-tools 37.0.0 |
| NDK / JDK | `ndkVersion 27.1.12297006`, JDK 17 (Zulu 17.0.13), Node 24.16 | identique |
| ffmpeg | `ffmpeg-kit-react-native` 6.0.2 + AAR local `ffmpeg-kit-full-gpl.aar` (59,6 Mo) | `ffmpeg-kit-extended` 1.0.3 + bundle Maven LGPL 0.10.5 |
| Port Metro | `run.js` lance Android sur `8082` | identique |
| Émulateur | `emulator-5554`, arm64-v8a, API 34; AVD `Pixel_3a_API_34`, `Pixel_7a_API_34` | AVD API 37 à créer |
| SDK local | `~/Library/Android/sdk` : build-tools 36.0.0, ndk 26.1/27.0/27.1, platforms 23→36, system-images 34/35 | ajouter platform 37 + image système 37 + cmdline-tools |

Points de vigilance repris de ce projet :

- L'ancien AAR ffmpeg est un binaire local de ~60 Mo : si le repli est utilisé, le committer ou le télécharger au build, jamais les deux à moitié.
- `usesCleartextTraffic` est piloté par une variable Gradle : sur notre app, l'autoriser seulement pour le loopback de dev.
- `ffmpeg-kit-react-native` 6.0.2 reste compatible RN 0.81 mais n'aura plus de correctif : c'est un repli, pas la cible.
- `yt-dlp-android` embarque yt-dlp dans l'AAR : pas de mise à jour à chaud, il faut bumper la dépendance pour suivre YouTube.