# Contraintes techniques, architecture, conventions, tests

## 🔴 Contraintes techniques


1. **Aucun audio YouTube dans Web Audio** : l'API IFrame ne peut fournir ni `AudioBuffer` ni `MediaElementAudioSourceNode` (cross-origin, pas de CORS) et Web Audio ne peut pas se connecter à une iframe. Le mode IFrame est volume seul et n'a aucun DSP (ni EQ, ni filtre, ni analyse, ni sync tempo).
2. **Fondu equal-power** : `vA = cos(p·π/2)*100`, `vB = sin(p·π/2)*100` avec `p = crossfade/100` ; IFrame utilise `player.setVolume(v)`, le DSP utilise `GainNode.gain.setTargetAtTime()` sur les gains de platine. Une courbe programmée (`rampCrossfade`, `setValueCurveAtTime`) interdit tout `setTargetAtTime` qui la chevauche (NotSupportedError) : `applyDeckGain` la coupe d'abord sur place avec `cancelAndHoldAtTime` (la valeur atteinte est conservée, donc pas de clic), et le recalage qui tombe quelques ms avant la fin d'un fondu ne jette plus.
3. **Politique d'autoplay** : l'`AudioContext` est débloqué par `ctx.resume()` au premier geste utilisateur, et chaque platine porte un bouton muet dont l'état par défaut est « 🔊 Son activé ». Le widget SoundCloud embarqué démarre muet en interne ; la platine le démutet à l'`onReady`, donc les deux platines s'ouvrent avec le son, comme dans les autres modes.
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
                   youtube-description · youtube-chapters · messages · task-queue · paths
js/                app.js (bootstrap, état global) · config.js · i18n.js · mixer.js · settings-modal.js
  players/audio    youtube · soundcloud · audio-player · audio-engine · piped-streams · deck-mode
                   track-silence · track-waveform · visualizer · bpm-detector · scratch · media-buttons
  decks            deck-controls · deck-dj-controls · deck-playback · deck-runtime · deck-messages · message-send · search
  playlist         queue-panel · playlist-mix · playlist-covers · resume-position
  library/ID3      local-api · local-load · local-save · music-library · folder-library · id3 · id3-write
                   audio-info · identify-song · shazam-local · mobile-save · mp3-filename · mp3-slice
  mobile bridge    mobile-command-poll · mobile-debug-log · mobile-keepalive
  sequencer        sequencer-app · -config · -grid · -transport · -mix · -drumkit · -sound · -samples
                   -sample-track · -presets · factory-presets · user-presets · musicca-presets
  vendor/          tone.js (horloge du séquenceur ; le wasm Shazam vit dans `assets/web/vendor` sur Android)
```

- **`server/server.js`** : port 5400 (`process.env.PORT`), `HOST` 0.0.0.0. `createApp()` reste importable sans démarrer le serveur ; `startServer()` le démarre. Routes : `GET /api/session` (jeton), `/api/health`, `/api/ready` (yt-dlp), `/api/streams/:id` (`yt-dlp -f ba -J`, JSON compatible Piped pointant vers `/api/audio/:id`), `/api/audio/:id` (relais same-origin avec Range), `/api/meta/:id`, `/api/download/:id` (cache borné).
- **`js/audio-engine.js`** : `AudioContext` unique et partagé ; graphe par platine `MediaElementAudioSourceNode → lowshelf 200 Hz → peaking 1 kHz → highshelf 4 kHz → filtre DJ LP/HP → deckGain → AnalyserNode(2048) → masterGain → destination`. `applyCrossfade(p)`, `rampCrossfade(to, sec)`, `setEQ`, `setDjFilter`, `setMasterVolume`, `getAnalyser`, `clearDeckBuffer`.
- **`server/queue-store.js`** : la playlist est le seul état partagé entre deux fenêtres. Chaque entrée porte un jeton `ver`, incrémenté à chaque mutation ; `PATCH`/`DELETE` acceptent `ifVer` et répondent `409` avec l'entrée à jour quand la version a changé. Le client relit, prévient, et rejoue **une fois** — jamais de boucle.
- **`js/queue-panel.js`** : la popup est décrite par un **view-model** (`{ key, position, item, expanded, current, next, chapter, chapters }`) que `render()` réconcilie par `data-key` : un nœud reconnu est mis à jour, jamais reconstruit. Aucune autre fonction ne touche aux lignes — pas de `paint*`, pas de cache par position.
- **`js/deck-playback.js`** : trois verbes de lecture seulement — `play(intent)` (charge, se place au cue, pose la borne, joue, fond), `next(deck)` (enchaînement) et `stop(deck)` (pause + borne effacée). Tout le reste charge sans jouer : `loadLocal(deck, { file, handle } | { url, name } | { file, path, cueAt, pause })` est LE chargeur local, et `loadQueueItemOnDeck` n'est que la politique (quelle source, quelles erreurs).
- **`js/playlist-mix.js`** : mix automatique A↔B — horloge et préchargement lui appartiennent, la coordination des voies appartient à `DeckRuntime` (une prise de main = `owner: 'manual'` + `follow`). `order` n'est pas une liste d'entrées mais une liste de **lectures** : `plan()` déplie une compilation en une lecture par piste cochée (bornes `start`/`end`, `track: true`), donc une piste décochée n'existe pas dans le périmètre. La sélection est **relue par la popup à chaque bascule** (`nextIndex()` → `livePlay()`) : décocher une entrée, une piste de compilation ou changer le filtre pendant le mix fait enjamber la lecture, y compris si elle était déjà préchargée — `state.loaded` (rang réellement chargé par voie) invalide le préchargement et la voie libre est rechargée avec la bonne plage. Plus rien de sélectionné → `stop({ keepPlaying: true })` : le morceau en cours finit, le mix se désarme et l'état l'explique. Le libellé nomme la piste, pas le fichier, et « Mix n/N » compte les lectures.
- **`js/deck-runtime.js`** : « qui joue quoi », en un seul endroit, et **la source d'une voie** (`setSource` : `sourceKind`, `videoIds`, `videoInfo`, `localFiles`, `localQueuePaths` n'ont plus qu'un écrivain) ; `next` y porte la suite d'une compilation (`{ position, chapterIndex }`), consommée par `DeckPlayback.next` — l'enchaînement est une propriété de la voie, pas un état de l'application — un enregistrement par voie (`key` = `yt:<id>` / `sc:<id>` / `local:<chemin>`, `span` = plage demandée, `owner` = `manual`/`chain`), `keyOf()` comme **unique** implémentation de l'identité, `find(key)`, une seule souscription (`onChange`, utilisée par la popup). Écrit **seulement** par `updateNowPlaying` (app.js) et par la lecture (`DeckPlayback.play`) ; aucun module ne le devine.
- **`js/queue-panel.js`** : `entryKey(item)` relaie vers `DeckRuntime.keyOf`, seule identité d'une entrée (`window.QueuePanel.entryKey`, consommée par le mix). Trois espaces d'index nommés, jamais confondus : `entryIndex` (rang serveur, seul valable pour un `PATCH`/`DELETE`), `orderIndex` (périmètre du mix) et le rang affiché (dérivé de `state.visiblePositions`). L'état déplié d'une compilation suit l'entrée, pas le rang.
- **`js/local-api.js`** : session locale (`/api/session`, jeton `X-Local-Token`) et une **enveloppe d'appel unique** `request(url, { method, body, timeoutMs, retries })` — timeout de 8 s via `AbortController`, un seul retry sur un échec rejouable (réseau, timeout, 5xx, 429), résultat typé `{ ok, status, data, code, retryable }`, jamais d'exception. `authorizedFetch` reste exporté pour les appelants qui n'ont pas besoin de cette politique.
- **`js/piped-streams.js`** : `/api/streams/:id` local d'abord quand l'app est servie en HTTP(S), puis la cascade `PIPED_INSTANCES` ; meilleur audio OPUS > M4A > WEBMA ; cache mémoire avec expiration.
- **`js/mixer.js`** : crossfader plus sync — le sync instantané recale la platine en retard sur la meneuse ; le sync continu (optionnel) recale au-delà de 0,5 s (IFrame) / 0,2 s (DSP) de dérive.
- **`js/search.js`** : états `idle | loading | results | error | no-results` ; accepte des résultats de recherche ou une URL/ID directe (`youtu.be`, `watch?v=`, `/shorts/`, `/embed/`, id brut de 11 caractères).
- **`js/bpm-detector.js`** : pics d'énergie 20–150 Hz, BPM médian 60–200 (±2–3) ; `syncBtoA()` déplace `playbackRate` dans ±8 %.
- **`server/youtube-chapters.js`** : structure d'une compilation. Trois sources dans cet ordre : les frames `CHAP` du MP3 (`readFileChapters` / `embedFileChapters`, lecture des 4 Mio de tête, écriture idempotente), les `chapters` de `yt-dlp -J`, puis les horodatages de la description (`parseDescriptionChapters`, pur et testé dans les deux ordres). `GET /api/chapters/:id` rend la structure du fichier quand le MP3 en cache en porte une (source `file`, sans réseau), sinon analyse et écrit dans le fichier du cache au passage ; `GET /api/library/chapters?path=` lit un MP3 du dossier musique ; sans `CHAP` il lit l'id YouTube dans les tags du fichier (`readFileYouTubeId` : commentaire `YTWM`, `purl`, URL simple), sert la structure de la vidéo et l'écrit dans le fichier ; 200 avec `tracks: []` s'il n'y en a pas ; `POST /api/chapters/:id/embed` n'existe plus. `POST /api/queue/:index/chapters/resolve` la **remplit** : le serveur lit le fichier, sinon analyse, écrit `CHAP` dans le MP3 puis la structure sur l'entrée, et répond `unchanged: true` quand l'entrée porte déjà ses pistes ou qu'il n'y a rien à structurer. Le client ne demande qu'une fois par entrée — l'`addedAt` de l'entrée entre dans la clé, donc une compilation retirée puis remise redemande — et n'écrit jamais `chapters` pour faire apparaître les pistes. `PATCH /api/queue/:index/chapters` range la structure sur l'**entrée** (c'est désormais la seule écriture cliente, pour cocher ou décocher une piste) : les pistes ne sont jamais des lignes de playlist, donc `visiblePositions`, `syncIncludeVisible` et `renderMixUi` continuent de compter des entrées. Les lignes de piste portent `.queue-chapter-row`, jamais `.queue-row`, et le titre garde la priorité de mise en page sur le bloc horaire (flex-wrap, pas d'ellipse). La fenêtre d'information liste les pistes en lecture seule. Un seul writer : `js/id3-write.js` (`chapters`/`readChapters`). Lecture : un `▶` sur une piste pose `track: true` et joue cette plage seule (`PlaylistMix.stop({ keepPlaying: true })`, jamais `adopt()`) ; `deckHoldingItem()` réutilise la voie qui porte déjà le fichier, donc aucune source n'est rechargée, `AudioEngine.fadeDeck(deck, 0|1, 1,2)` efface puis remonte la piste sur la même voie, et `stopAtTick` d'`app.js` appelle `QueuePanel.advanceTrackChain(deck)` 1,2 s avant la fin : la piste suivante est chargée sur l'**autre** voie par `DeckPlayback.chainTrack()` et le crossfader bascule sur la même durée.
- **`js/youtube.js`** : wrapper de l'IFrame API. Une voie = une frame : une frame résiduelle laissée par un démontage partiel est retirée avant que `YT.Player` ne reçoive l'identifiant (deux widgets sur le même id se volent leurs messages), un conteneur absent lève une erreur explicite au lieu de créer un widget orphelin qui poste dans le vide, et `dispose()` retire la frame qu'il a créée. Le lecteur reste construit par `YT.Player(id, { videoId, playerVars })` : créer soi-même l'iframe et la passer en élément déclenche `embedder.identity.missing.referrer` (la frame n'a pas les paramètres d'identité que YouTube ajoute, `forigin`/`vfy`).
- **`js/resume-position.js`** : reprise de lecture au rechargement. Par voie, `lastSeekA/B` garde `{ id, t }` — l'identifiant est dans la clé, donc une nouvelle piste ne reprend pas la position de l'ancienne. Rien n'est enregistré en début de piste ni après `duration − 3 s` (le morceau est joué, pas à reprendre). Il ne relance jamais la lecture tout seul : le boot passe l'objet `restore` à `DeckMode.createDeckPlayer`, qui se replace dessus à l'`onReady`, **en pause** (politique d'autoplay). Enregistrement toutes les 5 s, sur `pagehide`, `beforeunload` et `visibilitychange:hidden` — un onglet ou une WebView tués sans déchargement gardent au pire 5 s de retard.
- **`js/app.js`** : orchestration, détection automatique au démarrage, persistance `localStorage` (`youtubeApiKey`, `lastVideoIdA/B`, `lastSeekA/B` — via `ResumePosition` —, `playerMode`, réglages EQ/filtre/pitch/cue/boucle).

## 📜 Conventions de code


- JavaScript vanilla, aucune dépendance frontend (sauf Tone.js vendorisé pour le séquenceur).
- Nommage : `camelCase` pour variables/fonctions, `UPPER_SNAKE` pour les constantes.
- État : un seul `window.state` global possédé par `app.js` ; les modules reçoivent leurs dépendances par `init(deps)` ou lisent des globales documentées.
- Commentaires de code en anglais, code et identifiants en anglais ; les textes destinés à l'utilisateur vont dans `locales/` (fr + en). Aucun `console.log` en production.

## 🧪 Tests


- Après tout changement : `npm test` (62 suites via `tests/run-all.js`) et `npm run check:syntax` ; ajouter `npm run i18n:check` quand les fichiers de langue changent.
- Un nouveau `test_*.js` ne tourne qu'une fois inscrit dans `tests/run-all.js` ; `tests/README.md` les catalogue. Chaque incident corrigé laisse une assertion qui échoue sans le correctif.
- Changements navigateur/API : smoke-test de l'app en direct. Démarrer soi-même le serveur sur un port libre (5410 est le choix habituel), ne jamais démarrer, tuer ni réutiliser un serveur lancé par quelqu'un d'autre ; arrêter uniquement le PID qu'on a démarré.

## ⚠️ Limites d'interface connues


- **Charge de la double lecture** : deux flux simultanés pèsent sur CPU et réseau ; avertir l'utilisateur sur les appareils modestes.
- **Quota API YouTube** : Data API v3 est limitée à 10 000 unités/jour (une recherche = 100 unités) ; la recherche Piped évite le quota.
- **Micro-coupures de sync** : le recalage du sync continu peut produire un bref trou audible.