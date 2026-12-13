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
npm run cov              # 29 suites avec NODE_V8_COVERAGE=.cov, puis rapport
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

Mesure de référence du 2026-12-13 : `npm test` **29/29**, `npm run check:syntax` **100/100**,
arborescence propre (aucune modification concurrente pendant la mesure).

---

## 1. Chiffre global

| Périmètre | Lignes | Couvertes | % |
|---|---|---|---|
| Mesuré (60 fichiers `js/` + `server/`) | 16 406 | 11 877 | **72,4 %** |
| Non mesuré (5 modules `js/` jamais chargés par une suite) | 1 002 | — | — |
| Code applicatif total (`js/` + `server/`, `vendor/` inclus) | 17 408 | — | — |

La couverture porte sur **94,2 % des lignes**. Le reste (1 002 lignes, §3) n'est pas instrumenté
faute d'être chargé par un test : c'est un trou réel, pas un artefact de mesure.

### 1.1 Sous 40 % — le gros du travail

| Fichier | Couvert | % | Enjeu |
|---|---|---|---|
| `js/sequencer-sample-track.js` | 29/199 | 14,6 | Piste d'exemple du séquenceur, verrouillage |
| `js/scratch.js` | 176/686 | 25,7 | Platine : `engage`, `disengage`, `tick`, `precache` |
| `server/extract.js` | 59/221 | 26,7 | `runExtract`/`extractAudio` : yt-dlp, dédup, publication |
| `js/local-load.js` | 31/116 | 26,7 | `bindLocalLoadBtn` : sélecteur de fichier local |
| `js/track-waveform.js` | 9/32 | 28,1 | `render` du tracé SVG |

### 1.2 Entre 40 % et 70 %

`user-presets` 41,6 · `youtube-description` 41,8 · `sequencer-transport` 43,7 · `musicca-presets` 44,7 ·
`sequencer-sound` 45,0 · `vendor/tone` 45,0 · `routes/library` 51,2 · `sequencer-presets` 52,4 ·
`routes/youtube` 52,7 · `sequencer-grid` 55,7 · `sequencer-mix` 59,1 · `server.js` 59,9 ·
`deck-controls` 64,9 · **`app.js` 66,6** · **`audio-engine.js` 66,7** · `cache-manager` 67,6 ·
**`piped-streams.js` 68,0**

### 1.3 Au-dessus de 70 % (sain)

`sequencer-drumkit` 72,1 · `youtube-meta` 74,8 · `sequencer-config` 76,3 · `media` 77,2 ·
`local-save` 79,2 · **`audio-player` 81,9** · **`search` 82,3** · `i18n` 84,8 · `routes/audio` 86,5 ·
`routes/messages` 87,5 · `youtube.js` 87,7 · `id3` 87,8 · `sequencer-app` 88,1 · `routes/queue` 89,6 ·
`soundcloud` (serveur) 89,7 · `mp3-slice` 89,7 · `js/soundcloud.js` 90,2 · `prefetch` 92,2 ·
**`playlist-mix` 92,3** · `progress` 92,3 · `queue-panel` 93,0 · `library` 93,3 · `sequencer-samples` 94,1 ·
`mixer` 96,2 · `folder-library` 96,6 · `queue-store` 98,7 · `routes/system` 98,8 · `middleware` 98,9 ·
à 100 % : `config.js`, `factory-presets`, `mp3-filename`, `server/config.js`, `messages`, `queues`,
`routes/soundcloud`, `routes/static`, `soundcloud-service`, `task-queue`.

---

## 2. Zones non couvertes, nommées

Relevé sur les plages V8 à `count = 0`, regroupées par fonction englobante (numéros du fichier
actuel ; les fonctions déclarées en `const x = () =>` échappent à ce relevé, qui est donc un
plancher).

- **`js/scratch.js`** — `engage`, `tick`, `ensureBuffer` jamais exécutés ; `precache` 1/28,
  `getStreamUrlForDeck` 5/36, `disengage` 5/37, `updateRate` 6/42, `maybeSeek` 2/25. Toute la boucle
  d'engagement de la platine est hors test ; seul le décodage de buffer est partiellement couvert.
- **`server/extract.js`** — `extractAudio` 14/64 et `runExtract` 3/112 : aucune assertion sur l'appel
  yt-dlp, la dédup `extracting` ni la publication atomique du fichier.
- **`js/local-load.js`** — `bindLocalLoadBtn` 6/59 : le câblage du bouton « Load local » n'est pas
  exercé.
- **`js/track-waveform.js`** — `render` 3/27.
- **`js/app.js`** — `renderBar` et `loop` jamais exécutés ; `showStatus` 5/50, `renderAll` 2/72,
  `loadServerConfig` 9/72, `setBeatLoop` 3/31, `queueItemFromMessage` 2/23,
  `loadQueuedLocalFileOnDeck` 4/22. Les helpers de barre de voie et de bandeau de statut restent hors
  test, alors que la bascule de mode et la sélection sont, elles, déjà exercées.
- **`js/audio-engine.js`** — `startVoiceOver` 2/69, `applyVoiceEffect` 1/36, `rampCrossfade` 3/35,
  `decodeDeckBuffer` 14/96, `setScratchRate` 5/32, `seekScratch` 5/35 : la voix-off, le fondu
  programmé et le scratch sont déclarés mais quasi jamais pilotés par les tests.
- **`js/deck-controls.js`** — `showDesc` 2/48 (popup description).
- **`server/youtube-description.js`** — `fetchVideoDescription` 5/24, `runDescExtract` 1/36.
- **`server/server.js`** — `startServer` 1/38, `installProcessHandlers` 2/22 : le démarrage réel
  n'est pas exercé, seulement `createApp`.

---

## 3. Ce qui n'est pas mesuré aujourd'hui

Cinq modules ne sont chargés par aucune suite : 1 002 lignes **jamais mesurées**, faute d'être
exécutées.

| Fichier | Lignes | État |
|---|---|---|
| `js/bpm-detector.js` | 520 | détection BPM/beatmatch : aucun test, alors que la logique est purement calculatoire |
| `js/visualizer.js` | 222 | boucle `requestAnimationFrame` sur `AnalyserNode` |
| `js/deck-messages.js` | 138 | client du FIFO de messages (le serveur, lui, est testé) |
| `js/local-api.js` | 70 | enveloppe `fetch` + jeton local, utilisée par tous les modules front |
| `js/music-library.js` | 52 | résolution `GET /api/library/file` |

`bpm-detector.js` est le plus rentable : aucune dépendance DOM, l'algorithme s'exerce sur des tableaux
de fréquences synthétiques.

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

### Phase 2 — Combler les 1 002 lignes jamais chargées [ ]

- [ ] `js/bpm-detector.js` (520 l., le plus gros gisement) : `start`/`stop`/`getBPM`/`getState` sur des
      `AnalyserNode` factices ; intervalles synthétiques → BPM attendu ; plage 60–200 ; transitions
      `detecting → estimating → locked` ; `reset` ; `syncBtoA` (clamp ±8 %, refus hors plage).
- [ ] `js/local-api.js` : `fetch` avec et sans jeton, en-tête `X-Local-Token` présent, erreur réseau
      remontée telle quelle.
- [ ] `js/music-library.js` : `playableUrl` (encodage du chemin + jeton), `available()`
      (`configured`/`name`).
- [ ] `js/deck-messages.js` : tête de file, compteur, callback `onChange`, appel `claim`.
- [ ] `js/visualizer.js` : `createVisualizer`/`start`/`stop` avec canvas stub (cycle de vie et absence
      de `requestAnimationFrame` orphelin, pas de pixels à vérifier).
- [ ] Vérifier : les cinq fichiers apparaissent au rapport ; total mesuré ≥ 90 % des lignes du projet.

### Phase 3 — Scratch, extraction, chargement local (les vrais trous) [ ]

- [ ] `js/scratch.js` : `engage` (buffer prêt → bascule de source + ducking), `disengage` (position
      finale reportée dans `currentTime`), `updateRate` (clamp ±3, lissage), `tick` (rotation au
      repos), `precache` (URL de flux absente).
- [ ] `server/extract.js` : `runExtract` avec un faux `yt-dlp` (script qui écrit un MP3 factice), dédup
      par `extracting`, `hasCached`, publication atomique, propagation de l'erreur 502.
- [ ] `js/local-load.js` : `bindLocalLoadBtn` (bouton absent, fichier choisi, refus, mode IFrame).
- [ ] `js/track-waveform.js` : `render` sur des pics connus (hauteur, largeur, cas vide).
- [ ] Cible : `scratch.js` ≥ 60 %, `extract.js` ≥ 70 %, `local-load.js` ≥ 70 %.

### Phase 4 — Moteur audio : voix-off, crossfade programmé, scratch [ ]

- [ ] `startVoiceOver` : idempotence, `getUserMedia` refusé (erreur propagée, état inchangé),
      insertion `masterGain → musicDuckGain → masterAnalyser`, `stopVoiceOver` qui coupe les pistes.
- [ ] `setVoiceOverBalance` / `setVoiceEffect` / `setVoicePitch` / `setVoiceDistortion` : clamps, courbe
      reconstruite, `setTargetAtTime` utilisé (pas d'affectation directe).
- [ ] `rampCrossfade(toP, seconds)` : monotonie, extrémités exactes, somme des carrés ≈ 1,
      `seconds <= 0` → `applyCrossfade`, `cancelScheduledValues` avant la courbe.
- [ ] `decodeDeckBuffer` / `seekScratch` / `setScratchRate` : `AudioBufferSourceNode` recréé à chaque
      seek, position finale reportée, pas de nœud réutilisé après `stop()`.
- [ ] Cible : `audio-engine.js` **≥ 80 %**.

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

### Phase 6 — `piped-streams.js` (68 % → 85 %) [ ]

- [ ] `selectBestAudio` : priorité OPUS > M4A > WEBMA, `videoOnly` ignoré, liste vide → `null`.
- [ ] `classifyError` : `invalid-id`, `abort`, `network`, `piped-streams` et leurs messages.
- [ ] `fetchStreamInfo` : backend local d'abord (503 → cascade Piped), cascade qui s'arrête au premier
      succès, cache honoré, `refreshStream` qui invalide puis re-fetch.
- [ ] `buildCorsSafeUrl` / `formatFrenchDate` / `annotate` / `buildStreamEntry`.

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
| 2 | Modules jamais chargés (bpm, local-api, library, messages, visualizer) | +1 002 lignes mesurées | 🟢 Faible |
| 3 | Scratch, extraction, chargement local | `scratch` 26 → 60 %, `extract` 27 → 70 % | 🟡 Faux binaire `yt-dlp` |
| 4 | Voix-off, ramp, scratch du moteur | `audio-engine` 67 → 80 % | 🟢 Faible (modules déjà stubbés) |
| 5 | Orchestration `app.js` | `app.js` 67 → 75 % | 🟡 Harnais DOM à maintenir |
| 6 | `piped-streams` | 68 → 85 % | 🟢 Faible |
| 7 | Serveur (média, méta, descriptions, bibliothèque) | 4 fichiers > 80 % | 🟡 Faux `yt-dlp`/`ffmpeg` |
| 8 | Hygiène + seuil | pas de régression silencieuse | 🟢 Faible |

### Cible

- **Baseline mesurée** : 72,4 % (phase 1 faite).
- **Court terme** (phases 2 à 4) : **≥ 80 %** mesurés, plus aucun module à 0 %.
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
