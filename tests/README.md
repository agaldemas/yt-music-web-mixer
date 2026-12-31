# Tests — YT Music Web Mixer

Suite Node.js, sans navigateur : chaque fichier `test_*.js` charge le vrai
module, lui injecte un faux DOM (`jsdom`) ou un faux graphe Web Audio, et sort
en code 1 à la première assertion en échec. `npm test` enchaîne 64 suites
(`tests/run-all.js`) ; un fichier ajouté doit être enregistré dans ce tableau,
sinon il ne tourne jamais.

## Prérequis

- Node.js `^22.12` ou `^24` (voir `engines` dans `package.json`)
- `jsdom` (dépendance du projet) ; `shazamio-core` pour l'identification locale
- Aucun réseau pour `npm test` : les suites qui interrogent Piped ou YouTube
  sortent dans `npm run test:network`, et les fixtures audio vivent dans
  `tests/samples/`

## Commandes

```bash
npm test            # toute la suite (73 fichiers, scénario navigateur inclus)
npm run check:syntax # node --check sur js/, server/, tests/
npm run i18n:check   # cohérence des fichiers de locale
npm run cov          # couverture V8 ligne à ligne (outil, jamais dans npm test)
npm run test:network # intégration Piped réelle : test_multi, test_audio_track
```

Un seul fichier : `node tests/test_playlist_mix.js`.

Scénario navigateur (sept invariants de la playlist, un vrai Chrome), dont le
clic ▶ sur une ligne quand la première demande de déverrouillage audio reste en attente :

```bash
node tests/scenario-playlist.js
```

Il lance son propre Chrome headless (`--mute-audio`, profil temporaire, port
DevTools dynamique) et monte son propre serveur : `QUEUE_FILE` et `MUSIC_ROOT`
pointent sur un dossier temporaire, donc `cache/queue.json` de l'utilisateur
n'est jamais touché. Sans Chrome (`CHROME_BIN` pour en désigner un) ou sans la
fixture, il sort en `SKIP:` avec le code 0 — `SKIP` n'est pas un échec. Un
`FAIL` affiche les valeurs mesurées et le code de sortie devient 1.

## Catalogue

### Graphe audio et transport

| Fichier | Ce qu'il vérifie |
|---|---|
| `test_audio_engine.js` | Graphe partagé : crossfade, EQ, filtre, cycle de vie (mock Web Audio) |
| `test_audio_engine_voice.js` | Crossfade en rampe, décodage XHR, rate/seek du scratch, chaîne voix-off |
| `test_audio_player.js` | `AudioPlayer` : lecture, chargement local, changement de source ; erreur d'une piste de dossier SAF nommée par une sonde (`410` clé démontée / `404` fichier retiré) |
| `test_mixer.js` | Crossfader, transport, synchronisation, bascule de mode |
| `test_bpm_detector.js` | Détection BPM et sync sur analyseurs synthétiques |
| `test_mixer_bar_layout.js` | Barre du bas sur plusieurs lignes (jamais de défilement horizontal) et badge BPM qui rétrécit dans le cadre du deck, sans suffixe « BPM » |
| `test_visualizer.js` | Cycle de vie, appels de dessin, throttling des frames |
| `test_track_waveform.js` | Génération du tracé SVG (transport DJ et séquenceur) |
| `test_track_silence.js` | Silence de tête et vraie fin mesurés sur des signaux synthétiques |
| `test_audio_info.js` | En-tête technique d'un fichier local (dossier, bibliothèque, URL de cache, URL SAF Android) |

### Platine scratch

| Fichier | Ce qu'il vérifie |
|---|---|
| `test_scratch.js` | Câblage de la platine, engage/release, clamp du rate, chemins de buffer |
| `test_scratch_slice.js` | Contrat HTTP de `/api/scratch` sur fixture MP3 déterministe : en-têtes, fenêtre 180 s, provenance des octets, bornes du cue, refus |
| `test_scratch_window.js` | Géométrie de la fenêtre ±60 s et alignement des frames |
| `test_local_scratch_e2e.js` | Fichier local : chargement du buffer, engage, release (bout en bout) |

### Sources et lecteurs

| Fichier | Ce qu'il vérifie |
|---|---|
| `test_youtube.js` | Wrapper IFrame : création, événements, destruction |
| `test_soundcloud_player.js` | Widget SoundCloud aligné sur l'interface lecteur commune |
| `test_soundcloud_modes.js` | Choix du catalogue SoundCloud et transitions de mode |
| `test_piped_streams.js` | Sélection de flux Piped, cache, repli, rafraîchissement |

### Backend local

| Fichier | Ce qu'il vérifie |
|---|---|
| `test_server.js` | Isolement de l'app Express, routes API, sécurité, readiness |
| `test_soundcloud_server.js` | Recherche SoundCloud, résolution, cache MP3, Range, auth |
| `test_extract.js` | Cache d'extraction, dédoublonnage, arguments `yt-dlp`, classification d'erreurs |
| `test_description_prefetch.js` | Préchargement authentifié des métadonnées : ordonnancement, dédoublonnage |
| `test_task_queue.js` | File de tâches bornée : concurrence et ordonnancement |
| `test_queue_api.js` | `LocalAPI.request` : timeout dur (AbortController), un seul retry sur réseau/timeout/5xx/429, aucun retry sur 400 ni 403, résultat typé `{ ok, status, data, code, retryable }` qui ne lève jamais, corps non JSON conservé, jeton local posé |
| `test_local_api.js` | Jeton de session, injection d'en-tête, reprise sur 403 |
| `test_messages.js` | Messages DJ : FIFO, arbitrage de claim, validation, expiration, protection API |

### Identification locale et ID3

| Fichier | Ce qu'il vérifie |
|---|---|
| `test_id3.js` | Lecture et écriture des tags ID3 supportés |
| `test_id3_write.js` | Mise à jour de texte sans toucher aux octets audio ni aux frames tierces |
| `test_id3_write_browser.js` | Écriture ID3 dans la page (Android) : tags, pochette, versions 2.3/2.4, frames tierces, relue par les deux parseurs |
| `test_identify_routes.js` | Routes d'identification : confinement des fichiers, tags préservés |
| `test_identify_song.js` | Fenêtre d'identification et sauvegarde confirmée ; sur Android, MP3 retagué envoyé au serveur local, et réécriture dans le dossier d'origine du fichier |
| `test_identify_samples.js` | Formats acceptés sur les fixtures réelles (`YTWM_ONLINE_TESTS=1` pour l'appel en ligne) |
| `test_music_recognition.js` | Signatures Shazam locales et métadonnées, sans clé |
| `test_shazam_local.js` | Wrapper de signature dans la page et mapping du payload |

### Bibliothèque locale

| Fichier | Ce qu'il vérifie |
|---|---|
| `test_library.js` | Détection de racine (dont sous-dossier de volume et départage par le contenu des `playlist.json`), confinement des chemins, streaming local |
| `test_music_library.js` | État de la bibliothèque servie et URLs de flux autorisées |
| `test_library_samples.js` | Fixtures servies par la vraie route (`MUSIC_ROOT=tests/samples`) |
| `test_folder_library.js` | Scan d'un dossier choisi, résolution, persistance, `playlist.json`, dossier SAF Android retrouvé au lancement |
| `test_local_load.js` | Sélecteur de fichier, échecs de chargement, repli des helpers ID3 |
| `test_local_save.js` | Préparation d'une piste locale, disponibilité du cache, téléchargement MP3, et écriture sur l'appareil (`/api/mobile-save`) en WebView |
| `test_loop_export.js` | Export MP3 complet et export de boucle borné par les cues |
| `test_peaks_progressive.js` | Décodage progressif des pics : mémoire bornée sur piste longue |

### Playlist et enchaînement

| Fichier | Ce qu'il vérifie |
|---|---|
| `test_queue_playlist.js` | Ordre persistant, mutations, survie au redémarrage |
| `test_queue_chunk.js` | Playlist de 1 500 entrées : rendu par tranches de 120 lignes, sentinelle de bas de liste, filtre qui ne construit que les correspondances |
| `test_queue_batching.js` | Écritures groupées : une seule écriture atomique par rafale |
| `test_queue_routes.js` | Routes HTTP de la file, noms de fichiers pointés préservés |
| `test_queue_rename.js` | Renommage d'une entrée : position conservée, chemin assaini |
| `test_queue_panel.js` | Popup ♫ Playlist : recherche, coches, tête de playlist, rendu, métadonnées, vignettes (pochette locale relue après réassociation du dossier, miniature YouTube déduite de l'id), renommage local Android, suivi du morceau en cours hors fenêtre, verrou du filtre pendant le mix, **écriture refusée** (retour arrière de la coche, avis avec bouton « Réessayer », reprise appliquée), deux compilations de même titre restant indépendantes (dépliées et après décalage des rangs) et filtre + ▶ jouant l'entrée de la ligne cliquée |
| `test_playlist_covers.js` | Pochettes ID3 paresseuses des lignes locales ; sur Android, lecture Range de la pochette via `/api/mobile-folder/file` ; `retryMisses()` après réassociation du dossier |
| `test_queue_row_play.js` | `▶` d'une ligne : voie libre et fondu vers elle ; sur mobile, sonde `HEAD` du fichier du dossier (`410` d'une clé démontée annoncée) |
| `test_chapters_parse.js` | Structure d'une compilation : `chapters` yt-dlp, horodatages de description (titre puis temps ET temps puis titre), monotonie, garde de durée, numérotation interne, zéro artiste inventé |
| `test_chapters_route.js` | `GET /api/chapters/:id` : contrat (`source`, `tracks`, `warnings`), liste vide en 200, `src=sc` sans yt-dlp, 400/451/502 ; `GET /api/library/chapters?path=` : pistes lues dans les frames `CHAP` d'un vrai MP3, 200 vide sans chapitres, chemin hors racine refusé ; `POST /api/queue/:index/chapters/resolve` : structure écrite sur l'entrée depuis le fichier, idempotence (`unchanged`, source `entry`), 404 entrée absente / fichier introuvable, 400 index invalide, 200 `none` quand il n'y a rien, MP3 tagué → vidéo d'origine (une analyse), 502 transmis sans rien écrire |
| `test_queue_chapters.js` | `PATCH /api/queue/:index/chapters` : structure persistée sur l'entrée, index et nombre d'entrées inchangés, bornes incohérentes jetées, refus sans écriture |
| `test_mobile_queue_play.js` | **Android** (file éphémère, sans serveur) : la file relue depuis `localStorage` garde les pistes de ses compilations (import ↔ export), l'identité d'une piste locale est son chemin, `chapterStep` rend une plage + sa suite hors serveur, ▶ passe par le chemin unique, la piste en cours est mise en avant depuis `DeckRuntime` |
| `test_resume_position.js` | Reprise au rechargement : clé `lastSeekA/B` = `{ id, t }` par voie, une autre piste ne reprend pas la position, rien n'est gardé en début ni en fin de morceau, voies locale/SoundCloud ignorées, objet `restore` en pause, enregistrement sur `pagehide` |
| `test_deck_runtime.js` | « Qui joue quoi » : `keyOf` (yt/sc/local, jamais de clé sans source), `set` qui fusionne et qu'une clé neuve vide (plage, propriétaire, suite), `find`/`ownerOf`/`clear`, une seule souscription `onChange` ; enchaînement comme propriété de la voie : `next` posé au ▶ d'une piste, piste décochée enjambée, suite consommée une seule fois, dernière piste → rien à enchaîner et borne d'arrêt conservée, autre entrée sur la voie → suite effacée |
| `test_queue_chapters_panel.js` | Popup : demande de résolution au serveur (une par entrée, aucune écriture cliente de `chapters`), dépliant `▾`, lignes `.queue-chapter-row` hors `.queue-row`, titre complet + `début · durée`, `▶` d'une piste en `cueAt`/`cueEndAt`, piste **en cours** mise en avant (`.is-playing`, `aria-current`), pointeur de suite (`chapterStep`, `trackNext`) — l'enchaînement lui-même est vérifié dans `test_deck_runtime.js`, case par piste, section Pistes de la fiche, compilation remise après playlist vidée |
| `test_chapters_info_sheet.js` | Fiche : liste de pistes à la place de la description quand le morceau en porte, rubriques dupliquées (synopsis / Full description) retirées, `purl` conservé ; MP3 local sans `CHAP` mais avec URL YouTube → structure de la vidéo d'origine attachée |
| `test_chapter_play_seek.js` | ▶ d'une piste de compilation par le chemin unique `play()` : `seekTo(cueAt)` avant la lecture, `stopAt` = fin de la piste, mix jamais repris (`stop` appelé, `adopt` jamais), lecture sans rechargement sur la voie qui porte le fichier, fondu de bascule `fadeDeck(deck,0)` → `fadeDeck(deck,1)` ; `DeckRuntime` renseigné (`key`, `span`, `owner`) et voie retrouvée par sa clé ; entrée sans cue → aucun seek ; wrapper piped : `seekTo` avant chargement retenu (`pendingSeek`) et appliqué au `canplay` |
| `test_id3_chapters.js` | Frames `CHAP`/`CTOC` sur un vrai MP3 : relecture interne **et** `ffprobe`, octets MPEG identiques, frames tierces préservées, v2.4 créé sans tag ; `readFileChapters`/`embedFileChapters` (numérotation retirée à la lecture, écriture idempotente) |
| `test_playlist_mix.js` | Mix automatique A→B→A : alternance, préchargement, calendrier du fondu, périmètre ; tête du mix sur le morceau en cours d'une playlist de dossier (URL SAF) ; compilations dépliées en une lecture par piste cochée, décocher une piste ou une entrée **pendant** le mix la fait enjamber (même déjà préchargée), plus rien de sélectionné → mix désarmé sans couper le morceau |
| `scenario-playlist.js` | **Navigateur réel** (Chrome headless + CDP) : jouer une plage démarre à son cue et avance sans revenir à 0, la piste en cours est la seule marquée `.is-playing`, la suivante démarre sur l'autre voie à son cue, l'enchaînement s'arrête à la fin, les pistes reviennent après un vidage de playlist puis un réajout, la popup rouverte les montre déployées, et le filtre est verrouillé pendant le mix. `SKIP:` sans navigateur |

### UI, démarrage, séquenceur, mobile

| Fichier | Ce qu'il vérifie |
|---|---|
| `test_app_boot.js` | La vraie page démarre dans `jsdom` et se câble sans erreur |
| `test_search_panel.js` | États de la recherche, repli de fournisseur, sélection, échap |
| `test_now_playing.js` | Mise à jour du titre et réponses périmées selon le mode |
| `test_deck_messages.js` | Client de messages inter-fenêtres : tête FIFO, claim, envoi, SSE |
| `test_i18n.js` | Catalogues de locale statiques et rendu FR/EN sur HTTP et `file://` |
| `test_factory_presets.js` | Presets du séquenceur : chargement, patterns, câblage des modules |
| `test_sequencer_sample_track.js` | Import d'un sample local : boucle, transport, suppression |
| `test_mobile_debug_log.js` | Journal dans l'app Android : lignes horodatées, plafond, panneau |
| `test_mobile_keepalive.js` | Veille de page en arrière-plan : lecteur silencieux dès qu'un morceau est chargé, y compris un fichier local servi par URL (playlist, clé USB, mix) ; relance après une interruption système |
| `test_mobile_command_poll.js` | Touche du casque relevée par la page (`/api/mobile/command`), y compris page cachée ; un trou de plus de 3 s entre deux relevés est journalisé ; `folder-ejected` / `folder-mounted` publiés à `FolderLibrary` |
| `test_media_buttons.js` | Play/pause depuis un casque Bluetooth : pause des voies audibles, reprise, relais IFrame rendu à l'embed, anti-rebond |
| `test_settings_modal.js` | Modale Réglages sur `index.html` réel : l'onglet « Serveur » disparaît quand la page tourne dans l'app Android (`ReactNativeWebView`), onglets et copies d'API maintenus sur le web |
| `test_about.js` | Fenêtre À propos ouverte par le titre : bouton dans le `<h1>`, fermeture croix/fond/Échap, lignes version/build/plateforme/moteur/outils reprises de `/api/health` (aucune version inventée hors ligne), parité fr/en des clés `about.*`, et version dérivée de `package.json` côté serveur et côté Gradle |

## Tests de non-régression

Règle du dépôt : **tout incident corrigé laisse une assertion qui échouerait
sans le correctif**, dans la suite du module concerné, avec un commentaire qui
nomme le cas réel. Un correctif sans test n'est pas terminé.

Exemples en place :

- **Scratch** — platine armée sur une piste du backend (`test_scratch.js`),
  fenêtre ±60 s et alignement (`test_scratch_window.js`), tranche HTTP
  (`test_scratch_slice.js`), release sans snap-back et fichier local de bout en
  bout (`test_local_scratch_e2e.js`).
- **Fichiers AppleDouble** (`._morceau.mp3`) — `test_queue_panel.js`,
  `test_queue_playlist.js`, `test_folder_library.js`, `test_library_samples.js`.
- **Périmètre de recherche** — `test_playlist_mix.js` (`plan()` pur : ordre
  filtré, positions d'origine, fin du périmètre) et `test_queue_panel.js`
  (`top()` / `upcoming()` restent dans les lignes affichées).

## Hors de `npm test`

Outils (lancer à la main) :

| Fichier | Rôle |
|---|---|
| `check-syntax.js` | `node --check` sur tout le JS maintenu (`npm run check:syntax`) |
| `coverage.js` | Couverture ligne à ligne depuis les dumps V8 (`npm run cov`) |
| `run-all.js` | Enchaîne la suite et renvoie le statut agrégé |
| `run-network.js` | Intégration réseau : `test_multi.js`, `test_audio_track.js` |
| `cdp-runner.js` | Joue une page de test HTML autonome dans Chrome headless via CDP (exige `ws`, Chrome déjà ouvert sur 9222) |
| `scenario-playlist.js` | Scénario navigateur de la playlist ; il est **dans** `npm test`, et sort en `SKIP:` sans Chrome |

Diagnostics et sondes, **non bloquants** (ils impriment une trace et sortent en
0) : `test_scratch_release.js`, `test_scratch_detective.js`. Sondes réseau
ponctuelles : `test-assembly.js`, `test-chunk-relay.js`, `test-muxed.js`,
`test-youtubei.js`. Validateurs historiques de `sequencer.html` :
`validate_sequencer_html.js`, `validate_sequencer_drumkit.js` — ils inspectent
un balisage qui a divergé et restent rouges ; ne pas les mettre dans la suite
sans les remettre à jour.

## Fixtures audio

`tests/samples/` contient les fichiers audio réels (MP3 et WAV) : la suite ne
dépend d'aucun volume externe. Voir `tests/samples/README.md`.

Un test qui a besoin d'un dossier musique copie la fixture dans un dossier
temporaire (`fs.mkdtempSync`) ; une fixture absente produit un `SKIP:` et non
un échec. Aucun chemin absolu vers un volume externe ne doit apparaître dans un
test.

`test_identify_samples.js` vérifie hors réseau que chaque format est accepté
(`audio-info`, route `/api/identify`), que `shazamio-core` en extrait une
signature et que `fpcalc` en calcule l'empreinte. L'identification réelle est
facultative :

```bash
YTWM_ONLINE_TESTS=1 node tests/test_identify_samples.js
```