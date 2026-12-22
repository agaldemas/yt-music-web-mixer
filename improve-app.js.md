# Réduire `js/app.js` — plan de découpage

> Référence : `CLAUDE.md` (architecture, conventions), `piped-enhancement-tasks-list.md` §42 (revue
> web/serveur dont ce chantier est le point 5, laissé ouvert).

## Constat

Le découpage déjà réalisé a été fait **par capacité** : un module par responsabilité technique
(`audio-engine`, `audio-player`, `bpm-detector`, `scratch`, `mixer`, `queue-panel`, `playlist-mix`,
`track-silence`, `id3`, `audio-info`, `i18n`…). Ce qui est resté dans `js/app.js`, c'est tout ce qui
**relie** ces modules : le bootstrap, l'état global et le câblage des interfaces.

Mesures sur `js/app.js` du 2026-12-21 :

```
3 338 lignes · 129 fonctions de premier niveau
310 accès state.*          107 document.*        64 addEventListener
 53 accès CFG.*             41 localStorage        12 setTimeout/setInterval
```

Répartition par concernement (mesurée sur les bornes de fonctions) :

| Lignes | Fonctions | Concernement | Plus grosses fonctions |
|-------:|----------:|--------------|------------------------|
| 797 | 44 | Contrôles DJ (EQ, gain, pitch, filtre, cue, loop, BPM) | `wireDeckCueLoop` 128, `wireDeckDj` 116, `wireSyncBpmButton` 113 |
| 506 | 26 | Init et divers | `init` 106, `onSearchSelect` 94, `byId` 57 |
| 492 | 11 | Réglages et crossfade | `initSettingsModal` 265, `initStepControls` 71, `wireSettingsModeSelect` 51 |
| 450 | 7 | Messages DJ | `wireMessageSendButtons` 242, `initDeckMessages` 132 |
| 435 | 14 | Mode et lecteurs | `createDeckPlayer` 136, `doSwitchMode` 114, `wireModeButton` 43 |
| 193 | 5 | Playlist → deck | `playQueueItem` 87, `loadQueueItemOnDeck` 41, `chooseQueuePlayHandoff` 29 |
| 192 | 12 | Voice-over | `initVoiceOver` 114 |
| 174 | 6 | Bandeau now-playing | `updateNowPlaying` 84 |
| 69 | 4 | Persistance | `lsGet`/`lsSet`/`lsRemove`, `persist*` |

### Deux causes précises

1. **Chaque fonctionnalité livrée depuis a posé sa fenêtre modale et son câblage ici.** `initSettingsModal`
   (265 lignes) et `wireMessageSendButtons` (242 lignes) sont deux boîtes de dialogue autonomes :
   507 lignes qui n'ont rien à faire dans un bootstrap.
2. **Le point de partage est la fermeture sur `state`, et il est déjà public.** `window.state = state`
   (`js/app.js:3241`) est lu par six modules : `scratch` (11×), `audio-player` (7×), `identify-song`
   (7×), `playlist-mix` (6×), `local-save` (4×), `local-load` (2×). Extraire ne demande donc **aucune
   architecture nouvelle** : c'est un déplacement de code, avec le même contrat que les modules existants.

### Pourquoi le refactor n'a jamais été fait

Rien ne teste ce fichier. Un seul test le charge (`tests/test_queue_row_play.js`, via `vm`, pour lire
`win.state`) et aucun ne vérifie qu'un écouteur est réellement posé. Une régression de câblage ne se
voit qu'en navigateur, à la main — donc chaque refactor était un pari, et le fichier a grossi.

---

## Décisions de cadrage (à ne pas rouvrir en cours de route)

1. **Un fichier = une surface.** Une fenêtre modale, un panneau ou une barre de contrôles a son propre
   module. `app.js` garde le bootstrap, `init()`, la sélection depuis la recherche et l'attache des
   visualiseurs.
2. **Aucune nouvelle architecture.** Pas de bundler, pas d'ESM, pas de framework (interdits par
   `CLAUDE.md`). Chaque module est une IIFE qui lit `window.state` et les modules `window.*` existants,
   exactement comme `queue-panel.js` ou `playlist-mix.js`.
3. **Le contrat public ne bouge pas.** `window.state`, `window.updateNowPlaying` et les sept entrées de
   `window.YTMixerApp` restent identiques, y compris pendant la migration.
4. **Une étape = un commit = une passe verte.** Pas d'étape « en cours » laissée derrière soi. Si une
   étape ne passe pas, elle est annulée, pas rafistolée.
5. **Ordre = rapport gain/risque décroissant.** Les surfaces les moins couplées d'abord, la glue DJ en
   dernier. Le filet de tests (étape 0) précède tout.

**Cible : `app.js` ≈ 1 100–1 300 lignes**, soit environ 2 100–2 300 lignes déplacées.

---

## Étape 0 — Filet de tests avant tout [x]

Aucune ligne de production déplacée. Sans ce filet, les étapes suivantes sont invérifiables.

- [x] `tests/test_app_boot.js` (enregistré dans `tests/run-all.js`) : jsdom, charge `index.html` puis
      chaque `<script>` de la page **dans l'ordre du document**, laisse `init()` s'exécuter, puis vérifie :
      aucune exception, aucune promesse rejetée non gérée, `document.querySelectorAll('.deck').length === 2`,
      `window.state` défini, `window.updateNowPlaying` est une fonction, `window.YTMixerApp` expose les sept
      entrées attendues, et `state.playerMode` est résolu.
- [x] Le test vérifie la **présence d'un écouteur** sur les six points critiques : bouton de mode,
      crossfader, bouton Paramètres, bouton micro, mute de la voie A, ouverture de la playlist. Un
      `addEventListener` silencieusement perdu par un déplacement fait rougir le test.
- [x] Le test liste les fichiers `js/*.js` et échoue s'il en existe un absent de `index.html` **et** de
      `sequencer.html` : garde-fou contre le « module déplacé mais oublié dans le HTML ».
- [x] `npm run check:syntax` **133/133** et `npm test` **54/54** verts.

**Non-vacuité prouvée deux fois.**
1. `wireModeButton();` commenté dans `init()` → `FAIL : écouteur sur le bouton de mode` (1 vérification en
   échec). Restauré, vert.
2. `<script src="js/config.js">` retiré d'`index.html` → `FAIL : aucun js/*.js orphelin (non chargés :
   config.js)`, plus deux exceptions de chargement (`search.js` lit `CFG.PIPED_INSTANCES`, `app.js` lit
   `CFG.PLAYER_MODE_DEFAULT`) et les trois vérifications d'API publique. Restauré, vert.

**Ce que le test ne couvre pas, et qu'aucune étape ne doit prétendre couvrir** : le rendu réel, la lecture
audio, les permissions de dossier et les canvas. Ceux-là restent vérifiés en navigateur, comme le veut la
règle du projet.

---

## Étape 1 — `js/settings-modal.js` (~460 lignes sorties) [x]

La surface la moins couplée : aucune fonction ne touche aux decks en lecture.

- [x] Déplacer `initSettingsModal` (265), `initStepControls` (71), `initPlaylistMixFade` (11),
      `loadStepOptions` (15), `saveStepOptions` (8), `initAutoXf` (11), `loadAutoXf` (9), `saveAutoXf` (7).
      **402 lignes supprimées d'`app.js`** (3 338 → 2 936 au moment du commit).
- [x] `wireSettingsModeSelect` **n'a pas été déplacé** : il dépend de `probePiped`, `updateModeButton`,
      `switchResolvedMode` et `syncSettingsModeSelect`, qui partent à l'étape 3. Il reste dans `app.js`
      avec le mode de lecture — c'est un ajustement du plan initial, pas un oubli.
- [x] Contrat du module : `window.SettingsModal = { init }`, où `init(deps)` reçoit
      `{ syncModeSelect }`. Le `<select>` de mode de lecture reste dans `app.js` (il appartient au mode) ;
      la fenêtre l'appelle à l'ouverture via ce callback.
- [x] `init()` du module enchaîne lui-même les quatre câblages dans l'ordre d'origine :
      fenêtre → palier/intervalle → Auto XF → durée du fondu du mix.
- [x] `index.html` : `<script src="js/settings-modal.js">` juste après `i18n.js`.
- [x] `CLAUDE.md` : ligne ajoutée à l'arborescence `js/`.
- [x] Tests : `tests/test_app_boot.js` étendu — la fenêtre doit **s'ouvrir** au clic sur `#settings-btn`
      (pas seulement avoir un écouteur), le slider de palier doit porté une valeur et son `input` être
      câblé, la case Auto XF doit avoir son `change`. Trois assertions de plus, toutes vertes.
- [x] `npm run check:syntax` **134/134**, `npm test` **54/54**, `npm run i18n:check` OK.
- [x] Vérifié en navigateur (serveur 5410, arrêté ensuite) : `window.SettingsModal` est un objet, la
      fenêtre s'ouvre, deux onglets présents, palier 100 / intervalle 0 / Auto XF décochée / fondu 4 s
      au boot. Interaction réelle : palier → 42 (champ numérique synchronisé, `crossfadeStepPercent`
      écrit), intervalle → 250 (`crossfadeStepIntervalMs`), Auto XF → `autoXf=1`, onglet Serveur →
      `cfg-max-duration` = 14400 et `cfg-ytdlp-timeout` = 600000 lus depuis `GET /api/config`. Réglages
      de test supprimés après la passe.

**Piège découvert, à retenir pour les étapes 2 à 5.** Deux tests chargent `js/app.js` dans un sandbox
en n'important que la liste de modules dont ils ont besoin (`tests/test_soundcloud_modes.js`,
`tests/test_now_playing.js`). Dès qu'`init()` appelle un nouveau module, ces tests lèvent
`Cannot read properties of undefined` et **cassent en dehors du test de boot**. Il faut donc ajouter le
nouveau fichier à leur liste `for (const name of [...])`, avant `'app'`. C'est ce qui a produit les deux
échecs de la première passe (52/54), corrigés dans le même commit.

**Non-vacuité.** `initStepControls();` commenté dans `initAll` → `FAIL : réglages du crossfade câblés
(palier)`. Restauré, vert.

---

## Étape 2 — `js/message-send.js` (~442 lignes) [x]

Déjà quasi isolée : le module ne communique avec le reste que par `DeckMessages`, `QueuePanel` et
quelques rappels d'`app.js`.

- [x] Déplacer `initDeckMessages` (132), `wireMessageSendButtons` (249), `queueItemFromMessage` (24),
      `applyMessageToDeck` (19), `queueTopToMessage` (15), `syncMessageSendButton` (10) et la variable
      `msgSendDeck`. **447 lignes sorties** : `app.js` 2 942 → 2 495.
- [x] Contrat : `window.MessageSend = { init, initBars, initSendModal, applyToDeck, syncSendButton,
      renderBars, queueItemFromMessage, queueTopToMessage }`.
- [x] Dépendances injectées une fois par `init(deps)` : `formatTime`, `showDeckError`, `onSearchSelect`,
      `clearCueReadyBanner`, `startStopAtWatch`, `loadQueueItemOnDeck`. Ce sont exactement les fonctions
      qui partiront aux étapes 3 à 5 — `app.js` les recomposera dans le même objet à ce moment-là.
- [x] `messageBarsRender` (variable partagée entre les barres et la popup playlist) disparaît au profit
      de `MessageSend.renderBars()`. `initQueuePanel()` l'appelle depuis `onCountChange`.
- [x] Ordre du boot préservé : barres + fenêtre d'envoi **avant** la popup playlist, qui redessine les
      barres quand son compte change. Inverser l'ordre ne casse rien (l'appel est tardif), mais on garde
      celui d'origine.
- [x] `index.html` : `<script src="js/message-send.js">` après `queue-panel.js`.
- [x] `tests/test_soundcloud_modes.js` et `tests/test_now_playing.js` : `message-send` ajouté à leur
      liste de modules (piège documenté à l'étape 1).
- [x] `tests/test_app_boot.js` : `window.MessageSend` exposé, écouteurs sur `.deck-msg-send[data-deck="A"]`
      et `.deck-msg-btn[data-deck="A"]`, et « + ajout » désactivé tant qu'aucune piste n'est chargée.
- [x] `npm run check:syntax` **135/135**, `npm test` **54/54**, `npm run i18n:check` OK.
- [x] Vérifié en navigateur (serveur 5410, arrêté ensuite) : `MessageSend` objet, `init`/`applyToDeck`
      fonctions, « + ajout » désactivé au boot, barre de voie présente, modale fermée. Clic sans piste →
      message d'erreur de voie, modale fermée, 0 erreur console. Avec une piste simulée (durée 245 s,
      position 37 s) : modale ouverte, titre « 📨 Envoyer la piste », curseur départ `37/245`, fin
      `245/245`, lecture `0:37`, bouton « Envoyer » ; fermeture par `data-close-modal` OK.

**Non-vacuité.** `initSendModal();` commenté dans `init` → `FAIL : écouteur sur « + ajout » de la voie A`.
Restauré, vert.

**Note d'exécution.** La découpe programmatique des blocs a mordu sur `loadQueueItemOnDeck` (frontières
de commentaires partagées entre deux blocs adjacents) : `node --check` l'a signalé immédiatement et la
signature a été rétablie dans le même travail. Toute étape suivante doit revalider `node --check` après la
suppression des blocs, avant de lancer les tests.

---

## Étape 3 — `js/deck-mode.js` (~400 lignes) [x]

Première étape qui touche l'état des decks. `createDeckPlayer` concentre 42 accès à `state`.

- [x] Déplacer `createDeckPlayer` (136), `doSwitchMode` (114), `wireModeButton` (43), `wireSettingsModeSelect` (51),
      `wireFallbackAlert` (21), `teardownPlayer` (29), `setDeckSwitching` (23), `resetPlayerDiv` (18),
      `probePiped` (19), `fetchIFrameVideoInfo` (n'a pas bougé : appelé par `search.js` via `window`),
      `updateModeButton` (11), `syncSettingsModeSelect` (11), `applyModeBodyClass` (9),
      `showPipedFallbackAlert` (7), `hidePipedFallbackAlert` (7), `loadPlayerMode` (6), `persistPlayerMode` (13),
      `switchResolvedMode` (8), `captureDeck` (20), `rememberTrack` (3), `updateSearchCatalogs` (12),
      et les variables `modeMemory`, `playerEpoch`, `switching`, `modeLabels`.
      **561 lignes sorties** : `app.js` 2 495 → 1 962.
- [x] Contrat : `window.DeckMode = { init, probe, loadMode, persistMode, applyBodyClass, updateButton,
      syncSettingsSelect, switchTo, createDeckPlayer, teardownPlayer, rememberCurrent, clearReplacement,
      seedLastTrack, updateSearchCatalogs, modeLabels }`.
- [x] Contrat public préservé : `window.YTMixerApp.switchResolvedMode` devient une **passerelle** vers
      `DeckMode.switchTo` — `js/playlist-mix.js` et `tests/test_soundcloud_modes.js` continuent de
      l'appeler sans changement.
- [x] Dépendances injectées par `init(deps)` : 26 entrées — helpers UI (`showDeckError`, `clearDeckError`,
      `hidePlaceholder`, `updateNowPlaying`, `updateMuteButtonUI`, `showCueReadyBanner`,
      `clearCueReadyBanner`, `updateCueLoopUI`, `restoreDeckDj`, `attachDeckVisualizer`, `showGlobalError`,
      `hideGlobalError`), boucle DJ (`startVisualizers`, `stopVisualizers`, `startBpmDetection`,
      `stopBpmDetection`, `initScratch`, `teardownScratch`, `stopVoiceOverForMode`, `startLoopWatch`,
      `stopLoopWatch`) et persistance (`byId`, `lsGet`, `lsSet`, `lsRemove`) + `decks`.
- [x] Alias `window` (`YT_CONFIG`, `STATE`, `Mixer`, `AudioPlayer`, `AudioEngine`, `PipedStreams`,
      `DeckTransport`, `Scratch`) relus par `bind()` à l'init, pas capturés au chargement : un test qui
      monte les scripts dans un autre ordre reste valide.
- [x] ⚠️ Ordre d'effets conservé tel quel : `teardownPlayer` détruit la chaîne audio
      (`AudioEngine.destroyDeckChain`) avant de recréer l'élément `<audio>`. Le code est copié à
      l'identique, pas réécrit.
- [x] `index.html` : `<script src="js/deck-mode.js">` juste avant `app.js`.
- [x] `tests/test_soundcloud_modes.js` et `tests/test_now_playing.js` : `deck-mode` ajouté à leur liste.
- [x] `tests/test_app_boot.js` : `window.DeckMode` exposé, menu de mode qui s'ouvre au clic, trois entrées
      (YouTube, SoundCloud, DJ).
- [x] `npm run check:syntax` **136/136**, `npm test` **54/54**, `npm run i18n:check` OK.
- [x] Vérifié en navigateur (serveur 5410, arrêté ensuite) : boot en `piped`, bouton « DJ ▾ », classe
      `mode-piped`. Bascule réelle vers YouTube → `mode-iframe`, bouton « YouTube ▾ », **2 iframes**,
      `state.playerMode` et `localStorage.playerMode` à `iframe`, piste de la voie A préservée. Retour en
      DJ → `mode-piped`, **2 `<audio>`, 0 iframe**, `backendMode.A = piped`, piste préservée, voile de
      bascule retiré, select des Paramètres à `piped`. **0 erreur console** sur les deux bascules.

**Non-vacuité.** `wireModeButton();` commenté dans `DeckMode.init` → deux échecs :
`FAIL : écouteur sur le bouton de mode` et `FAIL : menu de mode s'ouvre au clic`. Restauré, vert.

**Note.** `tests/test_scratch_release.js` échoue sur `ÉTAGE 5` (`lecteur en lecture avant scratch`) —
vérifié identique sur `HEAD` via `git stash` : échec **antérieur**, hors périmètre de cette étape.

---

## Étape 4 — `js/deck-dj-controls.js` (~780 lignes) [x]

Le plus gros gain, la plus forte glue.

- [x] Déplacer `wireDeckDj` (109), `wireDeckCueLoop` (126), `wireSyncBpmButton` (106), `startBpmDisplayLoop` (46),
      `stopBpmDisplayLoop` (6), `startBpmDetection` (8), `stopBpmDetection` (12), `setBeatLoop` (29),
      `setLoopActive` (5), `clearLoop` (10), `updateCueLoopUI` (23), `startLoopWatch` (22), `stopLoopWatch` (6),
      `flashLoopStatus` (9), `applyEq` (15), `applyDjFilter` (15), `applyGain` (14), `applyPitch` (20),
      `restoreDeckDj` (6), les couples `load*Value`/`persist*` (EQ, gain, pitch, filtre DJ, cue, marqueurs de
      boucle) et les clés de stockage (`eqStorageKey`, `djFilterStorageKey`, `pitchStorageKey`,
      `gainStorageKey`, `cueStorageKey`, `loopInStorageKey`, `loopOutStorageKey`, `gainRangeDb`, `EQ_BANDS`).
      **754 lignes sorties** : `app.js` 1 962 → 1 201.
- [x] Contrat : `window.DeckDj = { init, startBpmDetection, stopBpmDetection, applyEq, applyDjFilter,
      applyGain, applyPitch, restoreDeckDj, updateCueLoopUI, startLoopWatch, stopLoopWatch,
      flashLoopStatus, persistCuePoint, persistLoopMarker, loadCuePoint, loadLoopMarker, setLoopActive,
      clearLoop }` — 18 entrées.
- [x] `window.YTMixerApp.applyPitch` reste public, en **passerelle** vers `DeckDj.applyPitch` (contrat du
      test de boot et de `js/bpm-detector.js`).
- [x] Dépendances injectées : **3 seulement** (`lsGet`, `lsSet`, `lsRemove`). La surface DJ est
      étonnamment autonome — c'était le point à vérifier avant de la déplacer, et c'est ce qui rend
      l'étape mécanique malgré son volume. Globals relus par `bind()` : `YT_CONFIG`, `BPMDetector`,
      `AudioEngine`.
- [x] ⚠️ Une seule `requestAnimationFrame` par famille pour les deux voies : `state.bpmRafId` et
      `state.loopRafId` restent partagés, exactement comme avant (pas de dédoublement par deck).
- [x] ⚠️ `restoreDeckDj` reste appelée au `onReady` du lecteur (dépendance injectée dans `DeckMode`) et
      après chaque bascule de mode — la ré-application des valeurs sur les nouveaux nœuds Web Audio n'a
      pas changé de déclencheur.
- [x] `index.html` : `<script src="js/deck-dj-controls.js">` après `deck-mode.js`.
- [x] `tests/test_soundcloud_modes.js` et `tests/test_now_playing.js` : module ajouté à leur liste.
- [x] `tests/test_app_boot.js` : `window.DeckDj` exposé, fader EQ low de A câblé, knob filtre de B câblé,
      bouton SYNC BPM câblé, **deux** boutons « ↺ » de recalcul BPM créés.
- [x] Vérifié en navigateur (serveur 5410, arrêté ensuite) : `DeckDj` avec 18 exports, 3 faders EQ par voie,
      knob filtre, 2 boutons ↺, bloc cue/loop présents. Interaction réelle : EQ low −6 (`-6.0 dB`,
      `eqLowA=-6`), EQ high 3.5, gain A −2 (`-2.0 dB`, `gainA=-2`), pitch B 2.5 (`+2.5 %`, `pitchB=2.5`),
      filtre A −40 (`LP 40%`, `djFilterA=-40`). Après **rechargement** : faders restaurés à −6, 3.5, −2,
      2.5, −40. Badge BPM à « — », 0 erreur console. Réglages de test nettoyés.
- [x] Anomalie **antérieure** confirmée inchangée : le libellé dB de l'EQ affiche `+0.0 dB` quand le lecteur
      n'a pas encore émis `onReady` (le libellé n'est rafraîchi que par `applyEq`, donc par `restoreDeckDj`).

**Non-vacuité.** `wireSyncBpmButton();` commenté dans `DeckDj.init` → deux échecs :
`FAIL : bouton SYNC BPM câblé` et `FAIL : deux boutons « ↺ » de recalcul BPM créés`. Restauré, vert.

**Note d'exécution.** La première passe de `npm test` a paru bloquer 10 min sur
`test_peaks_progressive.js` : ce test prend **52 s à lui seul** et tournait en concurrence avec le serveur,
le navigateur et des tests lancés à la main. Relancé seul, il passe (9 vérifications). Ne pas lancer la
suite en parallèle d'une vérification navigateur sur cette machine.

---

## Étape 5 — `js/deck-playback.js` (~210 lignes) [x]

- [x] Déplacer `playQueueItem` (81), `loadQueueItemOnDeck` (40), `chooseQueuePlayHandoff` (28),
      `fadeCrossfaderToDeck` (26), `cueTrackOnDeck` (9), `loadLocalFileOnDeck` (21), `loadLocalUrlOnDeck` (18),
      `loadQueuedLocalFileOnDeck` (19), `otherDeck` (1) et la variable `manualQueuePlayGeneration`.
      **180 lignes sorties** : `app.js` 1 201 → 951.
- [x] Contrat : `window.DeckPlayback = { init, playQueueItem, loadQueueItemOnDeck, cueTrack, loadLocalFile,
      loadLocalUrl, loadQueuedLocalFile }`. `window.YTMixerApp` **réexporte** ces six entrées vers les
      fonctions du module (avec la bonne arité) — `playlist-mix.js` et `queue-panel.js` ne changent pas.
- [x] Dépendances injectées : 3 (`showDeckError`, `startStopAtWatch`, `updateNowPlaying`). Globals relus
      par `bind()` : `YT_CONFIG`, `STATE`, `Mixer`, `AudioEngine`, `DeckTransport`, `BPMDetector`.
- [x] ⚠️ `loadQueueItemOnDeck` continue de passer par `window.YTMixerApp.loadQueuedLocalFile` /
      `loadLocalUrl` et **non** par ses propres fonctions : c'est le point d'indirection où
      `tests/test_queue_row_play.js` branche ses espions. Documenté en tête du module pour éviter qu'une
      « simplification » future ne le casse.
- [x] Piège corrigé pendant l'extraction : la variable de génération a été renommée `playGeneration`
      (le `var generation = ++…` local de `playQueueItem` l'éclipsait et donnait `NaN`, donc un fondu
      jamais rendu). Détecté par `test_queue_row_play.js`, pas par la syntaxe.
- [x] `index.html` : `<script src="js/deck-playback.js">` après `deck-dj-controls.js`.
- [x] `tests/test_queue_row_play.js` : charge `js/deck-playback.js` puis `js/app.js` dans le **même**
      sandbox `vm`, appelle `DeckPlayback.init({...})` à la main (le boot ne tourne pas dans ce test) et
      ajoute une assertion : un chargement manuel raté **signale l'erreur sur la voie** via le
      `showDeckError` injecté.
- [x] `tests/test_soundcloud_modes.js` et `tests/test_now_playing.js` : module ajouté à leur liste.
- [x] `tests/test_app_boot.js` : `window.DeckPlayback` exposé, `YTMixerApp` réexporte `playQueueItem`,
      `loadLocalUrl` et `cueTrack`.
- [x] `npm run check:syntax` **138/138**, `npm test` **54/54**, `npm run i18n:check` OK.
- [x] Vérifié en navigateur (serveur 5410, arrêté ensuite) : `DeckPlayback` expose ses 7 entrées,
      `YTMixerApp` ses 7 également. Playlist réelle de **1 308 lignes** ouverte, ▶ de la première ligne
      intercepté → `DeckPlayback.playQueueItem` reçoit exactement
      `{id: '…(256k).mp3', src: 'local', cueAt: 0}`, `0` erreur console. **Non reproduit** :
      la lecture réelle du MP3 local — le profil navigateur n'a pas de dossier associé
      (`FolderLibrary.hasFolder() === false`) et je n'ai pas ouvert de sélecteur de dossier pendant le
      test. Ce chemin reste couvert par les assertions de `test_queue_row_play.js` (voie libre, fondu,
      bascule de moteur, repli bibliothèque serveur, échec → `release()` du mix).
- [x] Fixtures réelles (`tests/samples/`), après coup : `tests/test_library_samples.js` sert
      `awilo-longomba-coupe-bibamba.mp3`, `papi.wav` et `08-piste-8.mp3` par la **vraie** route
      (`MUSIC_ROOT=tests/samples`) — 21 vérifications : octets identiques, `Range` → 206 avec
      `Content-Range`, jeton obligatoire, `../` et chemin absolu refusés. Ajouté à `tests/run-all.js`.
      ⚠️ La **lecture avec son** reste impossible dans l'outillage : HeadlessChrome 159 ne joue aucun
      média (`<audio>` sur `blob:` valide → `readyState 0`, zéro événement) alors que `fetch()` et
      `decodeAudioData()` fonctionnent sur le même fichier (264,0 s, 2 canaux, RMS 0,208). Constat
      consigné dans `tests/samples/README.md`.

**Non-vacuité.** Deux sabotages distincts :
- `playQueueItem` neutralisé dans le module (`if (true) return Promise.resolve(false);`) →
  `test_queue_row_play.js` échoue sur la première assertion (aucun chargement, aucun fondu) ;
- `playQueueItem` retiré de `window.YTMixerApp` → `FAIL : window.YTMixerApp complet (manquants :
  playQueueItem)` + `FAIL : YTMixerApp réexporte le module de lecture`.
Restaurés, verts.

---

## Étape 6 — Extractions optionnelles (~366 lignes) [non déclenchée]

`app.js` est à **951 lignes** après l'étape 5 : la condition ci-dessous (> ~1 300) n'est pas remplie, ces
extractions ne sont pas nécessaires. Le découpage demandé s'arrête à l'étape 5.

- [ ] `js/voiceover-ui.js` : `initVoiceOver` (114), `load/saveVoiceOverEnabled`, `load/saveVoiceOverBalance`,
      `loadVoiceOverEffect`/`persistVoiceOverEffect`, pitch et distorsion (~192 lignes au total).
- [ ] `js/now-playing-ui.js` : `updateNowPlaying` (84), `updateMuteButtonUI`, `showCueReadyBanner`,
      `clearDeckError`/`showDeckError` (~174 lignes). ⚠️ `window.updateNowPlaying` doit rester exposé :
      `search.js` et `deck-controls.js` l'appellent.

---

## Règles pour arrêter la repousse

- [ ] Une fenêtre modale ou un panneau = **son** fichier. `app.js` ne contient plus aucun
      `wire*`/`init*` de plus de ~40 lignes.
- [ ] `app.js` ne fait que : créer les joueurs, appeler les `init()` des modules, router la sélection
      depuis la recherche, attacher les visualiseurs.
- [ ] Tout nouveau `document.getElementById` dans `app.js` passe par `byId()` (déjà en place) ; tout
      nouveau réglage persistant passe par `lsGet`/`lsSet`/`lsRemove`.
- [ ] Le test de boot de l'étape 0 reste le garde-fou : un module oublié dans `index.html` fait échouer
      `npm test`, pas la démo.

---

## Validation par étape

Chaque étape se termine par, dans cet ordre :

- [ ] `npm run check:syntax` (le fichier compte passe de 132 à 133, 134…).
- [ ] `npm test` (le total passe de 53 à 54 avec `test_app_boot.js`).
- [ ] `npm run i18n:check` si des libellés ont bougé (aucune étape ne devrait en ajouter).
- [ ] Passe navigateur ciblée sur la surface déplacée (points listés dans chaque étape), sur un serveur
      de test démarré pour l'occasion et arrêté par PID.
- [ ] Un commit par étape, message `refactor(app): …` avec le delta de lignes.

## Hors périmètre

- Passer les modules en ES modules ou introduire un bundler (interdit par `CLAUDE.md`).
- Découper `js/audio-player.js` (996 lignes) ou `js/queue-panel.js` (1 715 lignes) : autre chantier,
  autre risque, à traiter seulement si ces fichiers deviennent le nouveau point de douleur.
- Réécrire le modèle d'état. `window.state` reste tel quel : le rendre réactif n'est pas nécessaire pour
  ce découpage et multiplierait les risques.
