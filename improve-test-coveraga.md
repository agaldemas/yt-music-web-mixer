# 🧪 Couverture des tests — état mesuré et plan

État de la couverture réelle de `npm test`, zones non couvertes nommées, et ordre de travail pour
combler les trous les plus coûteux. Ce document est la référence du chantier « couverture » ; la
feuille de route fonctionnelle reste `piped-enhancement-tasks-list.md` (rangée 48 du tableau §20).

## Légende

- [x] Terminé · [~] Partiellement / en cours · [ ] À faire

---

## 0. Méthode de mesure (reproductible, sans dépendance)

Aucun outil de couverture n'est installé (`nyc`, `c8`, `istanbul` absents) et le projet n'ajoute pas
de dépendance : la mesure utilise la couverture **native V8**, agrégée par `tests/coverage.js`.

```bash
npm run cov              # 39 suites avec NODE_V8_COVERAGE=.cov, puis rapport
npm run cov -- --min=70  # idem, code de sortie 1 sous le plancher de 70 %
node tests/coverage.js   # rapport sur un .cov existant
```

Quatre règles, chacune apprise en mesurant — `tests/coverage.js` les applique :

- **Les offsets V8 sont en unités UTF-16 (caractères), pas en octets.** Comparer une longueur de
  script à `fs.statSync().size` échoue sur tout fichier accentué (`js/search.js` : 63 077 caractères
  pour 63 573 octets).
- **Les plages sont imbriquées** : la plage du script entier porte `count = 1`, ses blocs internes
  non exécutés `count = 0`. Les plages sont peintes de l'extérieur vers l'intérieur, sinon tout
  fichier simplement *chargé* ressort à ~98 %.
- **Les mesures de plusieurs processus se cumulent (OR)**, jamais « le dernier écrase ». Une ligne
  est couverte dès qu'**une** suite l'a exécutée. Un agrégateur qui écrase par ordre de fichier donne
  des chiffres faux dans les deux sens : `js/app.js` mesuré à 19 % puis 66 %, `server/soundcloud.js`
  à 89,7 % puis 8,8 % sur les mêmes dumps.
- **Une source modifiée après la mesure fait dévier tous les offsets.** `tests/coverage.js` compare la
  longueur mesurée à la longueur actuelle et **exclut** du total les fichiers modifiés depuis
  (`N fichiers modifiés depuis la mesure`), au lieu d'imprimer un pourcentage inventé.

Les modules chargés par `require` ou par balise `<script>` portent une URL `file://`. Les modules
chargés par `win.eval` sous jsdom arrivent en `evalmachine.<anonymous>` : ils sont rattachés à leur
fichier par **longueur de caractères unique** (`js/search.js`, `js/queue-panel.js`, `js/local-save.js`
y gagnent leur couverture réelle). Un script évalué dont la longueur ne désigne aucun fichier est
compté et affiché, jamais ignoré en silence.

Mesure de référence du 2026-12-13, après la phase 4 : `npm test` **39/39**,
`npm run check:syntax` **110/110**, aucune modification concurrente pendant la mesure.

Relevé du 2026-12-28 (fin de journée) : `npm test` **62/62**, `npm run check:syntax` **151/151**,
`npm run cov` deux fois de suite → **83,0 %** (21 572/25 986, 84 fichiers, 74 dumps), tableaux
identiques entre les deux passes (`diff` vide), 45 scripts jsdom non attribués comptés. Les tableaux
du §1 restent la photographie du 2026-12-13 (65 fichiers) ; sur ce relevé, `js/app.js` est à
**78,5 %** (cible de la phase 5 atteinte de fait), `js/piped-streams.js` 68,0 %, `server/media.js`
86,7 %, `server/youtube-meta.js` 92,4 %, `server/routes/library.js` 100 %, `server/youtube-description.js`
41,8 %, `server/routes/youtube.js` 52,7 %, `server/server.js` 59,6 %, `js/audio-info.js` 43,6 %,
`js/sequencer-sample-track.js` 14,6 % (seul module sous 40 %) ; 10 fichiers `tests/` restent hors
`run-all.js` (8 harnais morts + `test_scratch_detective.js` + `test_scratch_release.js`).

---

## 1. Chiffre global

| Périmètre | Lignes | Couvertes | % |
|---|---|---|---|
| Mesuré (84 fichiers `js/` + `server/`) | 26 003 | 21 762 | **83,7 %** |
| Non mesuré (aucun module) | 0 | — | — |
| Code applicatif total (`js/` + `server/`, `vendor/` inclus) | 26 003 | — | — |

La couverture porte sur **100 % des lignes applicatives** : les 84 modules `js/` + `server/` sont
tous chargés par au moins une suite. Trajet mesuré : 72,4 % (phase 1) → 73,8 % (phase 2, +5 modules
instrumentés) → 77,9 % (phase 3, scratch/extraction/chargement local) → 79,9 % (phase 4, moteur
audio : voix-off, fondu programmé, décodage XHR, scratch) → 83,7 % (relevé du 2026-12-28, phase 6
`piped-streams` à 100 %).

### 1.1 Sous 40 % — le gros du travail

| Fichier | Couvert | % | Enjeu |
|---|---|---|---|
| `js/sequencer-sample-track.js` | 29/199 | 14,6 | Piste d'exemple du séquenceur, verrouillage |

C'est le seul module restant sous 40 %. La phase 3 a sorti de cette zone `js/scratch.js` (25,7 → 91,0),
`server/extract.js` (26,7 → 99,2), `js/local-load.js` (26,7 → 95,7) et `js/track-waveform.js` (28,1 → 96,2).

### 1.2 Entre 40 % et 70 %

`user-presets` 41,6 · `youtube-description` 41,8 · `audio-info` 43,6 · `sequencer-transport` 43,7 ·
`musicca-presets` 44,7 · `sequencer-sound` 45,0 · `vendor/tone` 45,0 · `sequencer-presets` 52,4 ·
`routes/youtube` 52,7 · `sequencer-grid` 55,7 · `sequencer-mix` 59,1 · `server.js` 59,6 ·
`deck-dj-controls` 61,3 · `message-send` 67,3 · `cache-manager` 67,6 · `settings-modal` 67,8

### 1.3 Au-dessus de 70 % (sain)

`sequencer-drumkit` 72,1 · `routes/audio` 73,1 · `deck-controls` 76,1 · `deck-playback` 76,1 ·
`sequencer-config` 76,3 · `local-save` 76,4 · `shazam-local` 77,2 · **`app.js` 78,5** ·
`routes/identify` 80,0 · `search` 82,8 · `i18n` 84,8 · **`audio-player` 86,2** · `youtube` 86,7 ·
`media` 86,7 · `identify-song` 87,2 · `track-silence` 87,3 · `deck-mode` 87,4 ·
`music-recognition` 87,5 · `routes/messages` 87,5 · `routes/queue` 87,6 · `sequencer-app` 88,1 ·
`mobile-save` 88,7 · `folder-library` 89,0 · `soundcloud` (serveur) 90,0 · **`scratch.js` 90,0** ·
`js/soundcloud.js` 90,2 · `queue-store` 91,2 · **`audio-engine.js` 92,2** · `prefetch` 92,2 ·
`youtube-meta` 92,4 · **`playlist-mix` 93,7** · `sequencer-samples` 94,1 · `queue-panel` 94,2 ·
`playlist-covers` 94,8 · `id3` 95,5 · **`local-load.js` 95,7** · `library` 96,0 · **`bpm-detector` 96,2** ·
`track-waveform` 96,2 · `mixer` 96,2 · `id3-write` 97,0 · `mobile-keepalive` 97,6 · **`visualizer` 97,7** ·
`mobile-command-poll` 97,9 · `media-buttons` 97,9 · `mobile-debug-log` 98,1 · **`deck-messages` 98,6** ·
`routes/system` 98,8 · `middleware` 98,9 · **`extract.js` 99,2**

À 100 % : `js/config.js`, `factory-presets`, **`local-api`**, `messages`, `mp3-filename`, `mp3-slice`,
**`music-library`**, `paths`, **`piped-streams`**, `progress`, `queues`, `routes/library` (100),
`routes/soundcloud`, `routes/static`, `server/config.js`, `soundcloud-service`, `task-queue`.

## 2. Zones non couvertes, nommées

Relevé sur les plages V8 à `count = 0`, regroupées par fonction englobante (numéros du fichier
actuel ; les fonctions déclarées en `const x = () =>` échappent à ce relevé, qui est donc un
plancher). Les gros trous de la phase 3 (`js/scratch.js`, `server/extract.js`, `js/local-load.js`,
`js/track-waveform.js`) sont fermés ; il reste :

- **`js/app.js`** — `renderBar` et `loop` jamais exécutés ; `showStatus` 5/50, `renderAll` 2/72,
  `loadServerConfig` 9/72, `setBeatLoop` 3/31, `queueItemFromMessage` 2/23,
  `loadQueuedLocalFileOnDeck` 4/22. Les helpers de barre de voie et de bandeau de statut restent hors
  test, alors que la bascule de mode et la sélection sont, elles, déjà exercées.
- **`js/deck-controls.js`** — `showDesc` 2/48 (popup description).
- **`server/youtube-description.js`** — `fetchVideoDescription` 5/24, `runDescExtract` 1/36.
- **`server/server.js`** — `startServer` 1/38, `installProcessHandlers` 2/22 : le démarrage réel
  n'est pas exercé, seulement `createApp`.
- **`js/sequencer-sample-track.js`** — la piste d'exemple du séquenceur reste le seul module sous
  40 % (29/199).

---

## 3. Ce qui n'est pas mesuré aujourd'hui

**Rien.** La phase 2 a clos le trou : les cinq modules qui n'étaient chargés par aucune suite sont
désormais au rapport, et les 65 fichiers `js/` + `server/` sont tous instrumentés.

| Fichier | Lignes | Suite | Couvert |
|---|---|---|---|
| `js/bpm-detector.js` | 520 | `tests/test_bpm_detector.js` | 96,2 % |
| `js/visualizer.js` | 222 | `tests/test_visualizer.js` | 97,7 % |
| `js/deck-messages.js` | 138 | `tests/test_deck_messages.js` | 98,6 % |
| `js/local-api.js` | 70 | `tests/test_local_api.js` | 100 % |
| `js/music-library.js` | 52 | `tests/test_music_library.js` | 100 % |

Le reliquat de ces cinq fichiers est fait de branches défensives (canvas détruit, JSON d'événement
illisible, callback UI qui lève) : elles sont exercées, mais le relevé par fonction englobante reste
un plancher.

---

## 4. Fichiers de tests non exécutés

`npm test` ne lance que la liste de `tests/run-all.js`. Onze fichiers du dossier `tests/` sortent de
cette liste, et aucun ne passe dans un état exploitable (`node tests/<fichier>` du 2026-12-13) :

| Fichier | Constat |
|---|---|
| `test_audio_track.js`, `test_multi.js` | dépendent d'une instance Piped réelle (réponse NewPipe dans la sortie) |
| `test-assembly.js`, `test-chunk-relay.js` | `Incomplete YouTube ID undefined` — harnais obsolète |
| `test-muxed.js` | `formats muxés : 0 AUCUN flux muxé` |
| `test-youtubei.js` | crash au chargement |
| `test_scratch_release.js` (32 Ko), `test_scratch_detective.js` | exploration manuelle du scratch, échoue / dépend du DOM réel |
| `validate_sequencer_html.js`, `validate_sequencer_drumkit.js` | `Overall Validation: FAILURE` (DOM du séquenceur modifié depuis) |
| `test-progress.html` | page de diagnostic navigateur, pas un test |

C'est exactement le piège documenté : un fichier non enregistré « passe » en ne s'exécutant jamais.

---

## 5. Plan

Une phase = un lot vérifiable avec `npm test` + `npm run check:syntax` (et `npm run cov` pour le
chiffre). Aucun remaniement de production n'est nécessaire pour tester : les modules sont déjà
injectables (factices `AudioEngine`, `Mixer`, `LocalAPI`, `yt-dlp`).

### Phase 1 — Outillage de mesure [x]

- [x] `tests/coverage.js` : agrège un répertoire V8 en tableau `fichier / lignes couvertes / %`, avec
      les quatre règles du §0 (caractères, plages imbriquées, OR entre processus, sources périmées
      exclues). Outil, jamais enregistré dans `tests/run-all.js`.
- [x] `package.json` : `"cov": "node tests/coverage.js --run"` (portable macOS/Linux/Windows, pas de
      syntaxe `VAR=x cmd`), option `--min=<pourcentage>` pour le code de sortie.
- [x] `.gitignore` : `.cov/`.
- [x] Attribution des scripts `evalmachine.<anonymous>` par longueur de caractères unique, seulement
      pour un fichier sans entrée `file://` ; les scripts non attribuables sont comptés et affichés.
- [x] Vérifié : `npm run cov` deux fois de suite donne **72,4 % (11 877/16 406, 60 fichiers)** avec des
      lignes par fichier identiques ; `npm test` 29/29 ; `npm run check:syntax` 100/100.

### Phase 2 — Combler les 1 002 lignes jamais chargées [x]

- [x] `js/bpm-detector.js` (520 l., le plus gros gisement) : `start`/`stop`/`getBPM`/`getState` sur des
      `AnalyserNode` factices ; intervalles synthétiques → BPM attendu ; plage 60–200 ; transitions
      `detecting → estimating → locked` ; `reset` ; `syncBtoA` (clamp ±8 %, refus hors plage).
      `tests/test_bpm_detector.js` : horloge et `setInterval` pilotés à la main, périodes multiples du
      pas d'horloge (480 ms → 125 BPM verrouillé, 1200 ms → 50 replié en 100, 500 ms → 121, sync 125/121).
- [x] `js/local-api.js` : `fetch` avec et sans jeton, en-tête `X-Local-Token` présent, erreur réseau
      remontée telle quelle. `tests/test_local_api.js` : `file://`, routes exemptées, 403 → renouvellement
      + rejeu, session 500 / jeton absent, cache de `getHealth`.
- [x] `js/music-library.js` : `playableUrl` (encodage du chemin + jeton), `available()`
      (`configured`/`name`). `tests/test_music_library.js` : backend absent, réponse non-OK, JSON cassé,
      échec de session.
- [x] `js/deck-messages.js` : tête de file, compteur, callback `onChange`, appel `claim`.
      `tests/test_deck_messages.js` : `EventSource` factice, `update` illisible, `onopen`, `onerror`,
      `claim`/`expire`/`send`, refus 409 avec code et auteur.
- [x] `js/visualizer.js` : `createVisualizer`/`start`/`stop` avec canvas stub (cycle de vie et absence
      de `requestAnimationFrame` orphelin, pas de pixels à vérifier). `tests/test_visualizer.js` :
      throttle 30 FPS, miroir, palette mono-couleur, canvas absent, `startAll`/`stopAll`/`destroy`.
- [x] Vérifié : les cinq fichiers apparaissent au rapport ; total mesuré ≥ 90 % des lignes du projet.
      Mesure du 2026-12-13 après coup : **73,8 % (12 864/17 426, 65 fichiers, 47 dumps)**, les cinq
      modules à 96,2 / 97,7 / 98,6 / 100 / 100 %, aucune ligne du projet hors mesure ; `npm test`
      **34/34**, `npm run check:syntax` **105/105**.

### Phase 3 — Scratch, extraction, chargement local (les vrais trous) [x]

- [x] `js/scratch.js` : `engage` (buffer prêt → bascule de source + ducking), `disengage` (position
      finale reportée dans `currentTime`), `updateRate` (clamp ±3, lissage), `tick` (rotation au
      repos), `precache` (URL de flux absente). `tests/test_scratch.js` pilote les vrais écouteurs
      Pointer Events : engage/relâchement, course « relâché pendant le décodage », échec de décodage,
      tee déjà prêt, tee en vol, tranche MP3 locale, source SoundCloud, Blob local, invalidation.
      **25,7 → 91,0 %**.
- [x] `server/extract.js` : `runExtract` avec un faux `yt-dlp` (script qui écrit un MP3 factice), dédup
      par `extracting`, `hasCached`, publication atomique, propagation de l'erreur 502.
      `tests/test_extract.js` : args yt-dlp (+ cookies), progression `[download]`/`[ExtractAudio]`,
      anti-bot, vidéo privée, ffmpeg absent, fichier manquant, délai dépassé, binaire introuvable,
      dédup de deux appels simultanés, refus de capacité, durée nulle/trop longue, retry sans cookies.
      **26,7 → 99,1 %**.
- [x] `js/local-load.js` : `bindLocalLoadBtn` (bouton absent, fichier choisi, refus, mode IFrame).
      `tests/test_local_load.js` : sélecteur natif et repli `<input type=file>`, annulation,
      AbortError, échec de chargement, doubles ID3/pochette. **26,7 → 95,7 %**.
- [x] `js/track-waveform.js` : `render` sur des pics connus (hauteur, largeur, cas vide).
      **28,1 → 100 %**.
- [x] Cible atteinte et dépassée : `scratch.js` **91,0 %** (≥ 60), `extract.js` **99,1 %** (≥ 70),
      `local-load.js` **95,7 %** (≥ 70). Mesure : **77,9 % (13 581/17 426, 65 fichiers, 51 dumps)**,
      `npm test` **38/38**, `npm run check:syntax` **109/109**.

### Phase 4 — Moteur audio : voix-off, crossfade programmé, scratch [x]

- [x] `startVoiceOver` : idempotence, `getUserMedia` refusé (erreur propagée, état inchangé),
      insertion `masterGain → musicDuckGain → masterAnalyser`, `stopVoiceOver` qui coupe les pistes.
- [x] `setVoiceOverBalance` / `setVoiceEffect` / `setVoicePitch` / `setVoiceDistortion` : clamps, courbe
      reconstruite, `setTargetAtTime` utilisé (pas d'affectation directe).
- [x] `rampCrossfade(toP, seconds)` : monotonie, extrémités exactes, somme des carrés ≈ 1,
      `seconds <= 0` → `applyCrossfade`, `cancelScheduledValues` avant la courbe.
- [x] `decodeDeckBuffer` / `seekScratch` / `setScratchRate` : `AudioBufferSourceNode` recréé à chaque
      seek, position finale reportée, pas de nœud réutilisé après `stop()`.
- [x] Cible atteinte : `audio-engine.js` **66,7 → 93,8 %** (≥ 80). Suite :
      `tests/test_audio_engine_voice.js` (78 vérifications, graphe et XHR factices, 3 000 × 1 000
      platine). Mesure : **79,9 % (13 914/17 425, 65 fichiers, 52 dumps)**, `npm test` **39/39**,
      `npm run check:syntax` **110/110**.
- [x] Bug de production trouvé par la suite : `startVoiceOver` appelait `applyVoiceDistortion`, fonction
      inexistante → `ReferenceError` au premier branchement du micro. L'appel était redondant (la courbe
      est déjà posée juste avant) : ligne supprimée.

### Phase 5 — Orchestration `app.js` (reste) [ ]

- [ ] `renderBar` : la playlist persistée gagne sur la tête de message ; libellé honnête (`Playlist`
      vs `Message`) ; barre vide sans texte. `loop` : arrêt de la boucle rAF quand plus aucune voie n'a
      de borne.
- [ ] `showStatus`/`hideStatus` (5/50) et `loadServerConfig` (9/72) : bandeau d'erreur, repli, relecture
      de la configuration serveur.
- [ ] `queueItemFromMessage` / `loadQueuedLocalFileOnDeck` : entrée locale vs distante, chemin relatif,
      échec de résolution.
- [ ] `setBeatLoop` : bornes dérivées du BPM, refus si BPM inconnu.
- [ ] Cible : `app.js` **≥ 75 %**.

### Phase 6 — `piped-streams.js` (68 % → 85 %) [x]

- [x] `selectBestAudio` : priorité OPUS > M4A > WEBMA, `videoOnly` ignoré, liste vide → `null`,
      bitrate départage à format égal, repli muxé sur le plus petit bitrate.
- [x] `classifyError` : `abort`, `invalid-id`, `piped-streams` (message d'instance) et
      `piped-antibot` (orienté IFrame), `network` par défaut.
- [x] `fetchStreamInfo` : backend local d'abord (503, 500 anti-bot, réseau, JSON illisible, aucun
      flux → cascade Piped), cascade qui s'arrête au premier succès, cache honoré et expiration
      évincée, `refreshStream` qui invalide puis re-fetch.
- [x] `buildCorsSafeUrl` (proxifié conservé, CDN direct proxifié, relatif intact), `formatFrenchDate`
      (ISO, compacte, timestamp, invalides), `annotate` et `buildStreamEntry` (normalisations,
      `scratchEligible`, vignette de repli, `views`, date).

Fait le 2026-12-28 : `js/piped-streams.js` **557/557 = 100 %**, suite `tests/test_piped_streams.js`
(~200 vérifications, aucun réseau réel). Deux défauts révélés par l'écriture des tests, corrigés dans
le module :

- une requête **annulée** par l'appelant était ré-emballée en erreur réseau (`Backend local : …`),
  donc classée `network` et affichée à l'utilisateur ; `callLocalStreams` / `callStreamsInstance`
  propagent désormais `AbortError` intact et la cascade s'arrête.
- le **timeout** interne (`fetchWithTimeout`) et l'annulation étaient indiscernables (tous deux
  `AbortError`) ; le timeout devient `TimeoutError` et continue la cascade vers l'instance suivante,
  comme le documente l'en-tête du module.

Sabotages de non-vacuité : score OPUS `0 → 3` (1 rouge), `videoId` `{6,15} → {3,15}` (1 rouge),
source restaurée ensuite.

### Phase 7 — Serveur (reste) [ ]

- [ ] `media.js` (77 %) : `cutAudioSegment` (bornes, fichier temporaire nettoyé), `setCommentJson`
      (limite 512 caractères, JSON invalide refusé), `embedThumbnail`.
- [ ] `youtube-meta.js` (75 %) : TTL 24 h, cache négatif 30 min, dédup en vol, second appel sans requête
      upstream.
- [ ] `youtube-description.js` (42 %) : `fetchVideoDescription`, `runDescExtract`, cache négatif.
- [ ] `routes/youtube.js` (53 %) et `routes/library.js` (51 %) : `/api/meta` et `/api/streams`
      best-effort (jamais bloquant sans description) ; refus d'un chemin absolu, `..`, extension non
      audio.
- [ ] `server.js` (60 %) : `startServer` (bannière d'écoute, `caps` remplis), gestion de l'arrêt.
- [ ] Cible : `media.js` ≥ 85 %, `youtube-meta.js` ≥ 85 %, `routes/library.js` ≥ 80 %.

### Phase 8 — Hygiène et garde-fou [ ]

- [x] `tests/test_scratch_slice.js` réécrit le 2026-12-28 : fixture MP3 déterministe de 300 s dans
      `cache/audio` (bruit rose à graine fixe, CBR 128 kbps, tag `YTWM:` v2 pour qu'aucune métadonnée
      ne parte sur le réseau) et parsing MP3 en JS, au lieu du premier fichier venu du cache et d'un
      plafond fixe de 5 Mo — l'ancienne assertion tombait dès que la tête du cache dépassait
      ~2,9 Mo à 266 kbps. Vérifie en-têtes, départ sur frontière de frame, durée 180 s, taille
      proportionnelle au bitrate, provenance des octets (recherche de 1 Kio du flux dans la fixture),
      bornes du cue (`t=0`, `t=10`, cue au-delà de la fin) et refus (400 identifiant, 403 jeton).
      Sabotages de non-vacuité : `t - 30` → `t - 20` (3 assertions rouges) et `duration = 180` → `120`
      (4 rouges), route restaurée ensuite.
- [ ] Trancher sur les 11 fichiers du §4 : supprimer ceux qui sont des harnais morts
      (`test-assembly`, `test-chunk-relay`, `test-muxed`, `test-youtubei`, les deux
      `validate_sequencer_*`, `test-progress.html`, `test_audio_track`, `test_multi`), ou les réparer
      et les enregistrer. Ne pas laisser un fichier non enregistré dans `tests/`.
- [ ] `npm run cov -- --min=<plancher>` dans une tâche de contrôle : échoue sous le plancher mesuré du
      commit précédent, pour que la couverture ne redescende pas en silence.
- [ ] Mettre à jour §1 et §2 après chaque phase (le tableau est le point de référence, pas un instantané
      figé).

### Ordre, gain et risque

| Phase | Contenu | Gain attendu | Risque |
|---|---|---|---|
| 1 | Outillage de mesure | chiffres reproductibles (fait) | 🟢 Faible |
| 2 | Modules jamais chargés (bpm, local-api, library, messages, visualizer) | +1 002 lignes mesurées (fait : +987 l., 73,8 %) | 🟢 Faible |
| 3 | Scratch, extraction, chargement local | `scratch` 26 → 60 %, `extract` 27 → 70 % (fait : 91 / 99 / 96 / 100 %, 77,9 %) | 🟡 Faux binaire `yt-dlp` |
| 4 | Voix-off, ramp, scratch du moteur | `audio-engine` 67 → 80 % (fait : 93,8 %) | 🟢 Faible (modules déjà stubbés) |
| 5 | Orchestration `app.js` | `app.js` 67 → 75 % | 🟡 Harnais DOM à maintenir |
| 6 | `piped-streams` | 68 → 85 % (fait : 100 %) | 🟢 Faible |
| 7 | Serveur (média, méta, descriptions, bibliothèque) | 4 fichiers > 80 % | 🟡 Faux `yt-dlp`/`ffmpeg` |
| 8 | Hygiène + seuil | pas de régression silencieuse | 🟢 Faible |

### Cible

- **Baseline mesurée** : 72,4 % (phase 1), 73,8 % (phase 2), 77,9 % (phase 3), 79,9 % (phase 4
  faite, 65/65 fichiers instrumentés).
- **Relevé du 2026-12-28, phases 5 et 6 faites** : **83,7 %** (21 762/26 003, 84 fichiers) —
  `piped-streams` 100 %, `app.js` 78,5 %, cibles de la phase 7 déjà atteintes (`media` 86,7 %,
  `youtube-meta` 92,4 %, `routes/library` 100 %) ; restent ouverts `youtube-description` (41,8 %),
  `routes/youtube` (52,7 %), `server.js` (59,6 %) et la phase 8 (10 fichiers non enregistrés,
  plancher `--min`).
- **Prochaine étape** : `youtube-description` (41,8 %) puis `routes/youtube` (52,7 %).
- **Cible de sortie** (phases 1 à 7) : **≥ 85 %** mesurés, aucune zone du §2 laissée à zéro.

## Hors v1

- Poser un pourcentage de couverture obligatoire par fichier (frictions inutiles sur les fichiers de
  glue : `config.js`, `mp3-filename.js`).
- Couvrir l'audio réel en unitaire : décodage MP3, `AnalyserNode` non nul, latence du fondu et
  permissions de dossier restent des vérifications **navigateur** (`CLAUDE.md`, contraintes 8–12).
  Un test unitaire ne remplace pas une oreille sur un crossfade.
- Instrumenter `js/vendor/tone.js` et le code du séquenceur au-delà de ce qui existe (hors périmètre
  audio DJ).
- Introduire `nyc`/`c8`/`jest` : la couverture native V8 suffit et n'ajoute aucune dépendance.
