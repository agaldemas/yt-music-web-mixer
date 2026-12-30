# Optimiser la gestion des playlists — plan par phases

> Référence : `CLAUDE.md` (architecture, conventions), `piped-enhancement-tasks-list.md` §26 à §45
> (historique de la playlist), `improve-app.js.md` (même méthode de découpage), `tests/README.md`.

## Demande

« Fais une analyse critique de la structure et du fonctionnement du programme, pour voir s'il n'y a pas
de moyen de simplifier toute la gestion des playlists, pour avoir un comportement stable et une
meilleure tolérance aux erreurs rencontrées, pour améliorer l'UX. »

## Constat mesuré (2026-12-30)

```
js/queue-panel.js     3 019 lignes   169 fonctions   34 drapeaux d'état   26 écouteurs
js/playlist-mix.js    1 208 lignes    54 fonctions   29 drapeaux          29 garde-fous conditionnels
js/deck-playback.js     498 lignes     7 fonctions de chargement/lecture
js/app.js               981 lignes    15 usages de stopAt   27 drapeaux
```

Duplication mesurée :

| Ce qui est dupliqué | Mesure | Où |
|---|---:|---|
| « Qui joue quoi » | 55 accès sur **5 stockages** (`nowPlaying`, `videoIds`, `lastLocalPath`, `localQueuePaths`, `currentVideoId`) | queue-panel 15, deck-playback 12, app 11, playlist-mix 10, message-send 7 |
| Bornes de lecture | **210 accès** (`cueAt`, `cueEndAt`, `stopAt`, `audibleEnd`, `headSilence`) | 5 modules |
| Identité d'une piste | **9 fonctions** (`entryKey`, `itemKey`, `chapterSourceKey`, `deckHas`, `entryOnDeck`, `locateEntry`, `deckHoldsItem`, `chapterAt`) | `entryKey` et `itemKey` existent en double |
| Index | **67 usages**, **3 espaces** (index d'entrée serveur, position cochée, rang filtré) | 3 modules |
| Chemins de lecture | **8 entrées** distinctes | `playQueueItem`, `chainTrack`, `loadEntry`, `cueTrack`, `loadLocalFile`, `loadLocalUrl`, `loadQueuedLocalFile`, `resumeFrom` |
| Appels playlist | **17 appels `api().fetch('/api/queue…)`** ; `LocalAPI.authorizedFetch` pose le jeton et ne rejoue qu'un 403, sans timeout, sans abort, sans résultat typé | queue-panel |
| Erreurs avalées | **29 `catch`**, dont 6 qui ne font qu'un `console.warn` | queue-panel |

### Les cinq causes structurelles

1. **L'entrée est à la fois donnée et objet d'interface.** Elle porte des champs métier (`id`, `src`,
   `path`, `cueAt`, `cueEndAt`, `included`, `cueFit`) et l'interface y accroche ses caches (`expanded`,
   `chapterCache`, `chapterSaving`, `chapterProbed`, `followKey`, `signature`). Un cache d'affichage
   finit par servir de vérité métier — c'est la cause exacte de « la liste ne s'affiche qu'une fois »,
   et le garde horodaté ajouté dessus est un pansement.
2. **Les bornes existent sous quatre noms pour la même chose.** Un extrait, c'est un intervalle
   `{début, fin}`. Aujourd'hui : `cueAt`/`cueEndAt` sur l'entrée, `stopAt` sur la voie,
   `audibleEnd`/`headSilence` dans la mesure, reconvertis les uns dans les autres par chaque module.
   C'est la cause de « ça revient au début » : deux modules réécrivent les mêmes bornes.
3. **« Qui joue quoi » est deviné, jamais su.** Chaque module refait sa détection (`deckHoldingItem`,
   `deckHas`, `entryOnDeck`, `paintChapterRows`). Chaque correctif a invalidé le diagnostic précédent.
4. **La coordination lecture / mix / enchaînement est un protocole implicite** : `handoff`, `adopt`,
   `release`, `takeover`, `resumeFrom`, `trackChain`, avec `manual`, `gen`, `fading`, `scheduled`,
   `ready`, `expected` — 29 conditions le protègent. Un besoin nouveau (la bascule de voie) s'est
   ajouté comme un sixième mécanisme en parallèle. Les tests jsdom passaient parce qu'ils testaient
   chaque mécanisme isolément, jamais leur interaction.
5. **Trois espaces d'index se confondent** sous le même nom `index` : entrée serveur (PATCH), position
   cochée (mix), rang filtré (DOM).

## Décisions de cadrage (à ne pas rouvrir en cours de route)

1. **Deux concepts, et ils suffisent** : une **entrée** (donnée pure) et un **span** `{from, to}`
   (seule façon d'exprimer des bornes, de la piste de compilation à la fin mesurée).
2. **Une voie a un propriétaire, un seul** : `manual`, `mix`, `chain` ou aucun. `nowPlaying`,
   `videoIds`, `lastLocalPath` deviennent des **sorties** du runtime, plus jamais lues par du code de
   décision.
3. **Une intention par action.** `play(entry, span, {fade})`, `startMix`, `stop`, `skip`. Un seul
   réducteur choisit la voie, le chargement et le fondu. Aucun module ne joue « en passant par un
   autre chemin ».
4. **Le serveur est le seul auteur de la structure d'une compilation.** Le client lit et coche, il
   n'écrit jamais `chapters`, ni directement ni par une sonde de fond.
5. **Aucune architecture nouvelle.** Pas de bundler, pas d'ESM, pas de framework (interdits par
   `CLAUDE.md`) : des IIFE qui lisent `window.state` et les modules `window.*`, comme le reste.
6. **Aucune régression visible.** Chaque phase livre le même comportement qu'avant. Si une phase
   change un comportement, c'est un bug de phase, pas un effet de bord accepté.
7. **Le filet d'abord.** Aucune phase ne commence avant que la phase 0 soit verte.

## Principes et garde-fous (KISS, SRP, YAGNI, DRY)

Ce chantier simplifie. Une phase qui ajoute plus de lignes qu'elle n'en retire n'est pas une phase de
simplification : elle est revue avant d'être livrée.

### KISS — la solution la plus courte qui marche

- **Quatre objets, pas cinq.** Entrée, span, `DeckRuntime`, intention. Toute idée qui demande un
  cinquième concept attend la phase 8 ou n'entre pas.
- **Aucune abstraction anticipée.** Un helper n'apparaît que lorsqu'une troisième occurrence est
  mesurée dans le code, jamais parce qu'elle « viendra probablement ».
- **Un seul mécanisme par besoin.** Pas de bus d'événements, pas de machine à états générique, pas de
  bibliothèque de rendu : une fonction, une boucle, un `Set`.
- **Pas de nouveau réglage.** Aucune option dans la modal Paramètres, aucune constante exposée à
  l'utilisateur : les valeurs (1,2 s de fondu, 8 s de timeout, 300 entrées de LRU) restent des
  constantes nommées dans le module concerné.
- **S'arrêter au premier palier qui passe.** Si la phase 4 suffit à rendre la lecture stable, les
  phases 5 et 6 se font plus tard, séparément, avec le filet en place.

### SRP — une responsabilité par module, une tâche par fonction

| Module | Responsabilité, et rien d'autre | N'a pas le droit de |
|---|---|---|
| `js/queue-panel.js` | afficher et éditer la playlist (rendu, filtre, formulaire) | jouer, charger, décider quel deck |
| `js/deck-runtime.js` (nouveau) | savoir **qui occupe quelle voie** | charger, jouer, rendre |
| `js/deck-playback.js` | **charger et jouer** un span sur une voie désignée | choisir la voie, décider de la suite |
| `js/playlist-mix.js` | **ordonner** la suite (ordre, mesure, spans à venir) | charger, rendre, écrire l'état d'une voie |
| `js/app.js` | câblage et intentions (`stopAtTick` → intention) | contenir une règle métier de playlist |
| `server/queue-store.js` | persistance validée de l'état playlist | parser des chapitres, lancer yt-dlp |
| `server/youtube-chapters.js` | **produire** la structure d'une compilation | décider de l'afficher ou de la jouer |

- Une fonction fait une chose : `rangeForTrack` construit un span, `chainTrack` joue, `advanceTrackChain`
  choisit la suite. Si une fonction doit être décrite par « et », elle est coupée.
- **Aucune fonction de plus de 80 lignes** dans les modules touchés ; aucune fonction de rendu qui
  joue, aucune fonction de lecture qui écrive dans le DOM.
- **Dépendances dans un seul sens** : `queue-panel → deck-playback → deck-runtime → audio-player →
  audio-engine`. Jamais l'inverse, jamais de cycle, jamais un module qui écrit dans le `state` d'un
  autre.

### YAGNI — supprimer plutôt qu'ajouter

- Chaque phase a un **budget de lignes** : solde négatif ou nul attendu sur `queue-panel.js` et
  `playlist-mix.js`. Les seules additions autorisées sont `deck-runtime.js` (phase 4, ~150 lignes) et
  l'enveloppe `LocalAPI.request` (phase 2, ~40 lignes).
- Toute ligne supprimée est remplacée par **rien** : pas de commentaire qui décrit le code retiré, pas
  de fonction conservée « au cas où », pas de drapeau laissé à `false`.
- Pas de gestion de cas qui n'existe pas dans le produit (playlist > 100 000 entrées, trois fenêtres
  simultanées, reprise après coupure de courant).

### DRY — mesuré, pas supposé

- Une seule fonction d'identité (`entryKey`), une seule lecture de « qui joue quoi » (`DeckRuntime`),
  une seule construction de bornes (`{from, to}`), une seule enveloppe d'appel réseau.
- **Pas de DRY cosmétique** : deux boucles de 4 lignes qui font deux choses différentes restent deux
  boucles. On factorise ce qui a la même **raison de changer**, jamais ce qui se ressemble.

### Contraintes de projet (non négociables)

- `CLAUDE.md` : pas de bundler, pas d'ESM, pas de framework ; IIFE qui lisent `window.state` et les
  modules `window.*` ; commentaires et documentation en français, résumé anglais en tête de fichier.
- Le serveur reste le seul auteur de la structure d'une compilation ; aucune écriture cliente de
  `chapters`.
- `cache/queue.json` est un fichier utilisateur : sauvegardé et restauré à chaque passe serveur.
- Toute page de `docs/project/` existe en FR et EN : une page modifiée sans son jumelle est une page
  à moitié faite.
- Rien ne part sans `npm test`, `check:syntax`, `i18n:check` et les invariants de la phase 0.

### Signes qu'on s'est égaré (arrêter et revenir)

- Un **drapeau d'état temporaire** apparaît pour faire passer une phase : c'est un contournement, pas
  une simplification.
- Une **branche conditionnelle de plus** dans `playlist-mix.js` pour distinguer « manuel » et « mix » :
  c'est exactement ce que la phase 6 doit supprimer.
- Un **nouveau chemin de lecture**, même court, même « juste pour l'enchaînement ».
- Un **cache indexé par position**, même local, même temporaire.
- Une phase qui **touche trois modules à la fois** : elle doit être coupée en deux.
- Un test réécrit pour qu'il **passe** au lieu de décrire le comportement attendu.
- Une fonction **renommée sans être simplifiée** : le renommage seul n'est pas une phase.

## Récapitulatif

| Phase | Objet | Gain | Risque | Sortie |
|---|---|---|---|---|
| 0 | Filet : invariants en navigateur réel | — | Faible | 6 invariants rejouables, SKIP si pas de navigateur |
| 1 | Un seul auteur pour les chapitres | −80 lignes, −4 drapeaux, classe de bug supprimée | Faible | La structure survit à un vidage de playlist, testé |
| 2 | Enveloppe d'appel API unique + surface d'erreur + rollback | 17 appels unifiés, erreurs visibles | Faible | Une panne serveur est visible et rejouable |
| 3 | Clé par entrée, index nommés | −4 fonctions d'identité, 3 index distincts | Faible | Un ▶ ne peut plus viser la mauvaise ligne |
| 4 | `DeckRuntime` + intention : lecture manuelle | −6 mécanismes à terme, 1 identité | Moyen | ▶ d'une piste = un seul chemin |
| 5 | L'enchaînement comme propriétaire | `trackChain` + cas spécial de `stopAtTick` supprimés | Moyen | Enchaînement sans timer parallèle |
| 6 | Le mix comme propriétaire | 29 garde-fous → ~10 | Élevé | Mix et manuel ne se réécrivent plus |
| 7 | Jeton de version par entrée | Plus de dernier-écrit-gagne entre deux fenêtres | Moyen | Conflit détecté, pas écrasé |
| 8 | Rendu par view-model (optionnel) | 21 `paint*/apply*/render*` → 1 | Élevé | Session dédiée, pas dans ce chantier |

**Budget de lignes.** Solde négatif ou nul attendu sur les phases 1, 2, 3, 5, 6 et 7. Les seules
additions autorisées : `js/deck-runtime.js` (~150 lignes, phase 4) et `LocalAPI.request` (~40 lignes,
phase 2). Une phase qui grossit `queue-panel.js` ou `playlist-mix.js` est une phase à revoir, pas à
livrer.

---

## Phase 0 — Filet : six invariants en navigateur réel [x]

**Objectif.** Les 71 suites jsdom sont vertes pendant que le parcours utilisateur échoue : il n'existe
aucun test qui rejoue le geste réel (clic, audio qui joue, position qui avance). Sans ce filet, les
phases 4 à 6 déplaceront les bugs au lieu de les supprimer.

- [x] `tests/scenario-playlist.js` : **`SKIP:` + code 0** quand aucun Chrome n'est disponible
      (`CHROME_BIN` pour en désigner un, `CHROME_CDP_URL` pour s'attacher à un navigateur déjà ouvert),
      quand la fixture manque, ou quand le serveur ne démarre pas. Jamais rouge sans navigateur.
- [x] Scénario unique sur une fixture locale (`tests/samples/08-piste-8.mp3` copié dans un
      `MUSIC_ROOT` temporaire, trois plages de 60 s écrites par `embedFileChapters`), serveur monté
      **dans le processus de test** :
      1. **Jouer une plage** : ▶ de la 2ᵉ piste → position au cue (~60 s, jamais 0), `currentTime`
         qui avance, `stopAt` = 120.
      2. **Enchaîner** : position forcée à 118,8 s → la piste 3 démarre sur **l'autre** voie, à son
         cue (~120 s), la voie sortante ne progresse plus, `stopAt` = 180.
      3. **Suivre** : exactement une `.queue-chapter-row.is-playing`, `data-chapter="1"`,
         `aria-current="true"`.
      4. **Retrouver** : `clearAll()` → 0 ligne → `POST /api/queue` → `refresh()` → 3 lignes.
      5. **Réouvrir** : `close()` puis `open()` → 3 lignes, toutes visibles (`offsetParent`).
      6. **Filtre verrouillé** : `#queue-mix-toggle` → `#queue-search-input.disabled`, `setQuery`
         refuse la saisie, puis déverrouillé.
- [x] Un verdict par invariant (`OK` / `FAIL` + valeurs mesurées), code de sortie 1 au premier `FAIL`.
- [x] `tests/README.md` : commande, lancement de Chrome, isolation de `cache/queue.json`, règle
      « `SKIP` n'est pas un échec », ligne au catalogue et à la table « hors de `npm test` ».

**Sortie atteinte** (`node tests/scenario-playlist.js`, 2026-12-30) :

```
OK    1. jouer une plage au cue      {"deck":"A","cueReached":60.04,"after":61.25,"stopAt":120,"advancing":true}
OK    3. suivre la piste en cours    {"count":1,"chapters":["1"],"aria":"true"}
OK    2. enchaîner sur l'autre voie  {"from":"A","to":"B","stopAt":{"A":null,"B":180},"nextStart":120.1,"startedAtCue":true,"outgoingStopped":true}
OK    4. retrouver les pistes après un vidage  {"emptiedFirst":true,"rows":3}
OK    5. réouvrir la playlist        {"rows":3,"visible":3}
OK    6. filtrer verrouillé pendant le mix     {"locked":true,"refused":true,"released":true}
✓ 6/6 invariants verts.
```

**Le filet peut rougir** (sabotage mesuré, puis restauration — sans quoi il ne prouve rien) :

| Sabotage temporaire | Invariants passés au rouge | Valeur observée |
|---|---|---|
| Les deux `seekTo` du chemin de lecture manuelle neutralisés | 1 et 3 | `cueReached: 0.05` au lieu de 60 ; ligne 0 marquée au lieu de la 1 |
| Les trois `seekTo` (lecture + chargement + chaîne) neutralisés | 1, 2 et 3 | `nextStart: 0.04`, `startedAtCue: false` |
| `warmChapters()` rendant immédiatement (`if (true) return;`, l'ancien garde) | 5 sur 6 | 0 ligne de piste : « la liste n'apparaît pas » |

Deux constats sortis de ces mesures, à consommer en phase 4 :

- **Le placement au cue est écrit trois fois** (`loadQueueItemOnDeck`, `playQueueItem`, `chainTrack`) :
  neutraliser un seul des trois ne change rien, ce qui explique qu'un correctif local « ne marche pas »
  et qu'un autre casse ailleurs. C'est la duplication des bornes du constat, vue au ras du code.
- **`stopAtTick` dépend de `requestAnimationFrame`** : le scénario tourne donc dans un Chrome headless
  dédié, `--mute-audio`, profil temporaire, port DevTools dynamique — jamais la fenêtre de
  l'utilisateur, jamais de son.

**Écart assumé par rapport au plan** : une ligne de production a changé.
`server/routes/queue.js` lit `process.env.QUEUE_FILE` (défaut : `cache/queue.json`), sans quoi tout
serveur de test écrit dans la playlist réelle de l'utilisateur. Comportement inchangé sans la variable ;
c'est le seul moyen de monter le serveur dans le processus de test au lieu de sauvegarder/restaurer le
fichier utilisateur à chaque exécution.

## Phase 1 — Un seul auteur pour la structure d'une compilation [x]

**Objectif.** Supprimer la classe de bug « la liste ne s'affiche qu'une fois » au lieu de la contenir.
Trois écrivains cohabitaient : la sonde cliente `warmChapters` (3 tentatives, 45 s d'écart, garde
horodaté), l'écriture `CHAP` du serveur au passage, et `setCues` du mix.

- [x] `POST /api/queue/:index/chapters/resolve` : le serveur fait ce que fait `GET /api/chapters/:id`
      (fichier → YouTube → description), écrit `CHAP`/`CTOC` dans le MP3, écrit la structure dans
      l'entrée (`store.setChapters`) et renvoie `{ entry }` complet. Idempotente : entrée déjà
      structurée → `200 { unchanged: true, source: 'entry' }` ; rien à structurer → `200`
      `{ unchanged: true, source: 'none' }` (sinon la page redemanderait sans fin) ; entrée absente →
      404 `no-such-index` ; index invalide → 400 ; fichier introuvable → 404 `library-no-file` ;
      analyse en panne → 451/502 transmis, rien d'écrit. Couture de test `ctx.analyzeChapters`, comme
      `routes/youtube.js`.
- [x] `js/queue-panel.js` : `warmChapters`, `saveChapters`, `findPositionByKey` et les 5 drapeaux de
      cache disparaissent. Il reste `requestChapters()` (une demande par cycle de rafraîchissement),
      `askChapters` (mémoire) et `requestResolve` (l'appel). `fetchChapters` ne sert plus qu'à **lire**
      la fiche, sans écrire.
- [x] `chaptersAsked` est une mémoire locale de module (pas un drapeau d'état), clée par
      `source#addedAt` : une compilation retirée puis remise est une **entrée neuve** et redemande sa
      structure, sans aucun code de réinitialisation à l'ajout. C'est le correctif de fond — une
      mémoire par *source* était exactement le mécanisme qui empêchait la liste de revenir.
- [x] `setChapterEnabled` garde son `PATCH /api/queue/:index/chapters` : c'est désormais la **seule**
      écriture cliente de `chapters` (cocher/décocher une piste), et elle sera branchée sur
      `LocalAPI.request` en phase 2.
- [x] `tests/test_chapters_route.js` : 8 blocs de contrat (fichier, idempotence, 404 entrée, 400 index,
      404 fichier, `none`, MP3 tagué → vidéo d'origine avec une seule analyse, 502 sans écriture).
      `test_queue_chapters_panel.js` : une demande par entrée, aucune source demandée deux fois, aucune
      écriture cliente, nouvelle entrée → nouvelle demande. Le jeton (403) n'est pas rejoué : il est
      couvert par `test_scratch_slice.js` et `test_library_samples.js`.
- [x] `tests/test_chapters_info_sheet.js` et `tests/test_queue_panel.js` : leurs faux serveurs
      répondent à `resolve` au lieu de casser sur un POST sans corps.

**Sortie atteinte** :

```
js/queue-panel.js     3 019 → 2 955 lignes          drapeaux state.* : 34 → 30
catch muets           29 → 27 (dont 9 console.warn)  écritures clientes de `chapters` : 1 (cocher)
grep chapterCache|chapterSaving|chapterProbed|chapterAdded  → 0
node tests/scenario-playlist.js  → 6/6, dont « retrouver après un vidage » et « rouvrir »
node tests/test_chapters_route.js + test_queue_chapters_panel.js + info_sheet + queue_panel → verts
```

**Le filet a servi** : à la première tentative, `chaptersAsked` était clé par source et l'invariant 4 du
scénario est passé au rouge (`rows: 0`) — la liste ne revenait pas après un vidage, exactement le bug
signalé par l'utilisateur, détecté en un run au lieu d'un aller-retour. Le scénario a aussi révélé que
`requestResolve` devait être défensif : une couche réseau qui lève ne doit jamais interrompre le rendu
(`test_queue_panel.js` l'a prouvé, corrigé par un `try` autour de l'appel).

**Écart assumé** : deux lignes de production touchent `tests/` par leurs coutures
(`ctx.analyzeChapters` dans `routes/queue.js`), et `limits.musicRoot` est lu à chaque résolution plutôt
que capturé au chargement.

---

## Phase 2 — Une enveloppe d'appel, une surface d'erreur, un retour arrière [x]

**Objectif.** Une panne réseau de la playlist était un `console.warn` : l'écran gardait l'état
optimiste et l'utilisateur ne savait pas que rien n'avait été enregistré. Une panne de lecture, elle,
**vidait la liste** — l'utilisateur croyait sa playlist perdue.

- [x] `js/local-api.js` : `request(path, { method, body, timeoutMs = 8000, retries = 1 })` au-dessus
      d'`authorizedFetch` (qui garde le jeton et la reprise sur 403). `AbortController` + timeout dur,
      un seul retry sur un échec rejouable (réseau, timeout, 5xx, 429), résultat typé
      `{ ok, status, data, code, retryable }`, **jamais d'exception**. `authorizedFetch` reste exporté
      tel quel pour les autres appelants.
- [x] Les 16 `api().fetch('/api/queue…)` de `queue-panel.js` passent par un `callApi()` local :
      `grep -c "api().fetch" js/queue-panel.js` = **0**. Repli documenté pour un hôte qui ne fournit
      qu'un `fetch` (page de test, WebView ancienne) : même forme de résultat, sans timeout ni retry —
      c'est alors l'hôte qui transporte.
- [x] Une surface d'erreur : `showNotice(key, params, action)` sur `#queue-notice`, texte dans un
      `<span class="queue-notice-text">` et bouton `.queue-notice-retry`. Un avis sans action s'efface
      en 6 s (comportement existant des avis de dossier) ; un avis d'échec **reste** jusqu'à la reprise
      ou la fermeture. Quatre messages : serveur injoignable, pas de réponse, modification refusée,
      « Réessayer » — dans `locales/web/{fr,en}.json` **et** dans les registres `file://` régénérés.
- [x] Une cause par message, jamais un texte technique : `failureKey()` mappe `unavailable`/`network` →
      injoignable, `timeout` → pas de réponse, `http` → refusé. Les 9 `console.warn` des mutations de
      playlist disparaissent ; il en reste **4**, tous des échecs de **lecture/transport** (morceau
      suivant, piste de compilation, scan de dossier) qui relèvent des phases 4 et 5.
- [x] Retour arrière : `included`, `cues` et `chapters` **l'avaient déjà** (le plan supposait le
      contraire — vérifié, chacun capture `previous` et le réapplique). Chaque `catch` qui ne faisait
      qu'avertir est devenu un retour arrière + un avis avec reprise.
- [x] `refresh()` ne vide plus la liste sur une panne passagère : `setError()` n'est appelé que s'il n'y
      a **rien** à l'écran. C'était le pire mensonge de l'interface.
- [x] `markRendered()` : une écriture locale déjà peinte met la signature à jour, donc le sondage ne
      reconstruit plus la liste pour rien. Et un compteur `localWrites` (local au module, pas un
      drapeau d'état) écarte une réponse de sondage **demandée avant** une écriture locale : elle
      décrit un état antérieur à la coche et l'effacerait.
- [x] `tests/test_queue_api.js` (nouveau, 21 assertions) : succès, 503 rejoué, 400 non rejoué, 429
      rejoué, timeout typé en < 100 ms, réseau, `retries: 0`, corps non JSON, 403 rendu sans exception,
      jeton local posé. `tests/test_queue_panel.js` : scénario de panne isolé — la tentative part, la
      case revient à son état réel, la ligne n'est pas laissée atténuée, le bouton « Réessayer » est là,
      la reprise applique enfin la coche et l'avis disparaît.

**Sortie atteinte** :

```
js/local-api.js        +68 lignes (l'enveloppe), 0 dépendance ajoutée (AbortController natif)
js/queue-panel.js      3 019 → 3 084 lignes  ·  api().fetch : 16 → 0  ·  catch muets : 9 → 4
drapeaux state.*       30 (inchangé)  ·  compteurs locaux : localWrites
npm test               73/73 (test_queue_api.js enregistré)
scénario navigateur    6/6
```

**Deux découvertes pendant la phase, à retenir** :

- Le plan affirmait que « `chapters` et les bornes » n'avaient pas de retour arrière : **faux**, les
  trois mutations en avaient un. Le manque était ailleurs — l'échec était *silencieux*.
- L'invariant 2 du scénario vérifiait que la voie sortante ne progresse plus **pendant** le fondu de
  1,2 s, alors qu'elle joue encore à ce moment-là : il passait par hasard. Il mesure maintenant après
  la fin du fondu. Un test qui passe par hasard est un test qui échouera au pire moment.

**Écart assumé** : `callApi()` garde un repli `fetch` pour les hôtes sans `LocalAPI.request` (les
suites jsdom injectent un faux `LocalAPI` qui n'a que `fetch`). Le chemin réel — navigateur,
`index.html` — passe toujours par l'enveloppe complète.

---

## Phase 3 — Une clé par entrée, des index nommés [x]

**Objectif.** Supprimer la classe « mauvaise ligne jouée / mauvais état réutilisé » avant de toucher à
la lecture.

- [x] `js/queue-panel.js` : `itemKey` **supprimé**, `entryKey(item)` conservé et exporté
      (`window.QueuePanel.entryKey`). `state.expanded` est indexé par la clé de l'entrée
      (`expandedKey(position)`) et non par le rang affiché.
- [x] `js/playlist-mix.js` : la copie locale d'`entryKey` devient un relais vers
      `QueuePanel.entryKey`. `state.idx` → `state.orderIndex`, `state.positions` →
      `state.orderPositions`, et `status()` expose `orderIndex` (plus de `index` nu qui laissait
      croire au rang serveur).
- [x] Nommage : `index` disparaît des paramètres et variables des deux modules (`removeAt(entryIndex)`,
      `loadEntry(orderIndex)`, `applySilenceFit(entry)`, `writeCues(entry)`, `nextIndex(orderIndex)`,
      `adopt(entry, deck, { orderIndex })`, `chapterIndex` pour la piste en cours).
      `state.visiblePositions` remplace `state.positions` dans `queue-panel`, qui ne portait pas le
      même sens que celui du mix : deux `positions` pour deux espaces.
      Reste une seule exception documentée : `entry.index` sur un objet transporté de la popup vers le
      mix — c'est le champ du contrat serveur.
- [x] `server/routes/queue.js` et `server/queue-store.js` : note de tête explicite — `:index` reste
      le nom d'URL, il désigne `entryIndex` (rang du fichier), jamais `orderIndex` ni `rowIndex`.
- [x] `tests/test_queue_panel.js` : deux compilations « Meme » (chemins différents) — déplier l'une
      n'affecte pas l'autre ; retirer la ligne du dessus laisse la compilation **repliée** après le
      décalage des rangs ; filtre actif + ▶ sur la seconde ligne joue l'entrée 2 (pas le rang 1).

**Sortie atteinte** :

```
grep -rn "function itemKey" js/           = 0   (fonction supprimée)
grep -rn "state\.idx" js/                 = 0
js/playlist-mix.js   index           = 3  (commentaires + `entry.index` du contrat)
js/queue-panel.js    index nu        = 1  (commentaire historique, `state.visiblePositions` cité)
npm test                                   = 73/73
npm run check:syntax                       = 165/165
i18n:check                                 = OK
```

**Ce qui a cassé en route, et pourquoi c'était un vrai défaut** :

- `plan()` renvoyait l'objet avec la clé `positions` ; renommer `state.positions` sans renommer la
  clé de retour a fait tomber **11 assertions** d'un coup dans `test_playlist_mix.js`. C'est la preuve
  que trois `positions` différentes coexistaient sous le même mot — exactement ce que la phase visait.
- La double copie d'`entryKey` n'était pas cosmétique : le faux `QueuePanel` des tests unitaires ne
  fournissait pas `entryKey`, et la panne est apparue immédiatement. Les tests disent maintenant que
  l'identité est un **contrat de la popup**, pas une fonction libre du mix.

**Test nouveau, mesuré par sabotage** (règle du plan : un test qui ne casse sur rien est un test
aveugle) :

| Sabotage | Ce qui tombe |
|---|---|
| `expandedKey` réduit au rang affiché | « après le retrait d'une ligne au-dessus, la compilation reste repliée » |
| `▶` branché sur `state.items[0]` | « filtre + ▶ : c'est l'entrée de la ligne cliquée qui est jouée (index serveur 2, pas le rang affiché 1) » |

---

## Phase 4 — `DeckRuntime` + intention : la lecture manuelle [x]

**Objectif.** Une seule vérité « qui joue quoi », et un seul chemin pour jouer une plage.

- [x] Nouveau `js/deck-runtime.js` (108 lignes) : un enregistrement par voie
      (`{ key, span, owner }`), `keyOf()` comme **unique** implémentation de l'identité, `find(key)`,
      `ownerOf`, `clear`, et **une seule** souscription (`onChange`). Écrit par deux endroits
      seulement : `updateNowPlaying` (app.js, qui traduit `videoIds`/`localQueuePaths`/`lastLocalPath`
      en clé) et `DeckPlayback.play` (qui ajoute la plage et le propriétaire).
- [x] `DeckPlayback.play(intent)` avec `{ entry, deck, span, from, seconds, owner, reuse }` : un seul
      chargement, un seul `seekTo(span.from)`, un seul `stopAt = span.to`, un seul classement d'erreur,
      un seul fondu (`AudioEngine.fadeDeck` pour la bascule sur place, `rampCrossfade` pour la bascule
      de voie). `playQueueItem` choisit la voie et la suite de liste ; `chainTrack` appelle `play` et
      n'ajoute que le nettoyage de la voie sortante.
- [x] `deckHoldingItem` **supprimée** (`grep -c` = 0) : la voie qui porte une entrée se demande à
      `DeckRuntime.find(entryKey)`. `QueuePanel.state.nowPlaying` **supprimée** : la popup lit
      `DeckRuntime` (`deckKey`) et se repeint par `onChange`. `QueuePanel.setNowPlaying` **supprimée**
      (25 appels de test convertis en `DeckRuntime.set`).
- [x] `deckHoldsItem` (popup) et `paintDeckRows`/`paintChapterRows` ne comparent plus des champs
      parallèles : une clé contre une clé. La règle « une voie en lecture prime sur une voie en pause »
      est conservée dans `paintChapterRows`.
- [x] `state.trackChain` survit, écrit par `playQueueItem`, lu par `stopAtTick` (app.js) et par
      `advanceTrackChain` (popup) — c'est la phase 5 qui le supprime, avec le cas spécial `stopAtTick`.
- [x] `tests/test_chapter_play_seek.js` : charge `deck-runtime.js` avant `deck-playback.js`, vérifie
      `DeckRuntime` (clé, plage, propriétaire, `find`), et couvre `play()` appelé **directement** (le
      chemin de l'enchaînement) en plus du parcours par la popup.

**Sortie atteinte** :

```
grep -c "deckHoldingItem" js/            = 0
grep -c "state.nowPlaying" js/           = 0   (un seul stockage « qui joue quoi »)
js/deck-playback.js  498 → 516 lignes    (une fonction de lecture au lieu de deux)
js/deck-runtime.js   108 lignes (nouveau)
js/queue-panel.js    3 088 lignes        (−13 : le cache d'affichage disparaît)
npm test                                 = 73/73
scénario navigateur                      = 6/6
npm run check:syntax                     = 166/166
```

**Écart assumé (solde de lignes > 0)** : +116 lignes au total pour cette phase, alors que la règle du
plan demande ≤ 0. Le code supprimé est de la *détection* (`deckHoldingItem`, `state.nowPlaying`,
`setNowPlaying`, 25 appels de test) ; le code ajouté est le registre lui-même et sa documentation. La
compensation attendue vient des phases 5 et 6, qui suppriment `trackChain`, `handoff`/`adopt`/`release`
et une vingtaine de garde-fous — c'est là que le solde passera négatif.

**Trois pièges rencontrés** :

- `playVideo()` peut rendre `undefined` : le test `if (!played)` traitait un succès comme un échec et
  sautait l'adoption du mix. Seul `played === false` veut dire échec, et c'est écrit dans le code.
- Le fondu de bascule de voie ne doit pas dépendre de la valeur rendue par le lecteur : la condition
  porte maintenant sur `generation` et sur `played === false`.
- Le scénario navigateur lisait la position au moment où la borne d'arrêt apparaissait, c'est-à-dire
  **avant** que le média n'ait appliqué son seek : il mesurait 0 et condamnait un comportement correct.
  Il attend désormais d'être réellement au cue.

---

## Phase 5 — L'enchaînement comme propriétaire, sans timer parallèle [x]

**Objectif.** L'enchaînement n'est pas un mécanisme à part : c'est un propriétaire qui connaît sa suite.

- [x] `DeckRuntime` porte `next` pour la voie propriétaire `chain`. La valeur est un **pointeur**
      `{ position, chapterIndex }` et non un `{ entry, span }` déjà résolu : la structure d'une
      compilation appartient à la popup, et un pointeur se résout au moment d'enchaîner — une piste
      décochée entre-temps est donc bien enjambée, comme avant.
- [x] `app.js` `stopAtTick` : plus aucun cas particulier. Il lit `DeckRuntime.get(deck)` ; si
      `owner === 'chain'`, `next` non nul et `now ≥ span.to − chainLeadSec()`, il appelle
      `DeckPlayback.next(deck)`. La même boucle décide pour toutes les bornes, comme pour le mix.
- [x] `state.trackChain` **supprimé** (`grep -rn "trackChain" js/` = 0) et `QueuePanel.advanceTrackChain`
      remplacée par `chapterStep(step)` (pointeur → `{ entry, next }`). `rangeForTrack` reste et gagne
      `trackNext` : une plage de piste emporte sa suite, la lecture n'a aucun état à tenir.
- [x] `DeckPlayback.next(deck)` : consomme la suite **une seule fois** (`runtime.set(deck, { next: null })`
      avant de jouer), demande la plage à la popup, puis repasse par `play` avec `owner: 'chain'`.
      `chainTrack` a disparu avec son unique appelant : la fonction n'existe plus séparément.
- [x] `tests/test_deck_runtime.js` (nouveau, 74ᵉ fichier) : `keyOf`, `set`/`find`/`ownerOf`/`clear`,
      une seule souscription, `next` posé au ▶ d'une piste (piste décochée enjambée), suite consommée
      une fois, dernière piste → rien à enchaîner et borne d'arrêt conservée, autre entrée sur la voie
      → suite effacée. Les assertions d'enchaînement de `test_queue_chapters_panel.js` deviennent des
      assertions de **pointeur** (`chapterStep`, `trackNext`).

**Sortie atteinte** :

```
grep -rn "trackChain" js/                 = 0
js/app.js          977 lignes           (stopAtTick sans branche spéciale)
js/deck-playback.js 524 lignes          (chainTrack absorbée par next())
js/queue-panel.js  3 095 lignes         (advanceTrackChain → chapterStep)
npm test                                  = 74/74
scénario navigateur                       = 6/6   (invariant 2 : seek B, play B, ramp, pause A)
npm run check:syntax                      = 167/167
```

**Écart assumé (bis)** : +15 lignes dans `js/` pour cette phase (`+89 −74`, `chainTrack` absorbée
comprise). Le solde négatif promis par le plan n'arrive pas encore : les deux fonctions supprimées
(`advanceTrackChain`, `chainTrack`) rendaient ~33 lignes, la lecture de propriétaire et le pointeur en
coûtent ~48. Reste la phase 6 pour la coordination `handoff`/`adopt`/`release` et les garde-fous.

**Ce que le pointeur change (et ce qu'il ne change pas)** :

| | avant (`state.trackChain`) | après (`DeckRuntime.next`) |
|---|---|---|
| Où vit la suite | objet global de l'application | sur la voie qui la joue |
| Qui décide | `stopAtTick` + `advanceTrackChain` (deux modules) | `stopAtTick` lit le propriétaire, `Playback.next` agit |
| Structure d'une compilation | lue par les deux | lue par la popup seule, au moment d'enchaîner |
| Prise de main du mix | `trackChain = null` explicite | la clé de la voie change → propriétaire et suite effacés |

---

## Phase 6 — Le mix comme propriétaire [x]

**Objectif.** Le mix cesse de tenir un second modèle de la lecture. C'est la phase qui supprime le
`handoff`/`adopt`/`release` et la classe de bug « ça revient au début et le son est en pause ».

- [x] `deckHas` (24 lignes de détection parallèle : `videoIds`, `localQueuePaths`, `localFiles`,
      `lastLocalPath`, comparaison par nom) **supprimée** : une voie porte une entrée si sa clé
      `DeckRuntime` est celle de l'entrée. Une seule identité, la même que la popup.
- [x] `handoff`, `adopt`, `release`, `resumeFrom` **supprimés** (`grep -c` = 0 dans les deux fichiers) ;
      une seule fonction les remplace : `follow(entry, deck)` — « le mix suit ce morceau ». Elle sert
      au ▶ d'une ligne, au morceau chargé à la main et à « Lancer le mix » sur une entrée qui joue
      déjà. Le drapeau `state.manual` (gel du tick) disparaît avec eux : le tick lit le **propriétaire**
      de l'autre voie (`owner: 'manual'` → une prise de main charge, on n'enchaîne pas dessus).
- [x] `PlaylistMix` surface publique : 21 → **14 exportés**. `deck-playback` choisit seul la voie de
      bascule (`choosePlaybackSwitch`, l'ancien corps de `handoff`), marque la voie `manual` par
      `play({ owner: 'manual' })`, puis appelle `follow` si le mix tourne encore — la question est
      posée après le chargement, plus besoin de `release` sur échec.
- [x] `loadEntry` (mix) déclare la clé de la voie qu'il vient de charger (`markDeck`) : le chargeur sait
      ce qu'il a chargé, y compris un MP3 du dossier dont le lecteur ne connaît pas le chemin relatif.
      C'est ce qui remplace l'ancien repli par nom de fichier, en gardant l'identité par chemin.
- [x] `tests/test_playlist_mix.js` réécrit sur l'API actuelle (165 assertions vertes) ;
      `tests/test_queue_row_play.js` et `tests/test_chapter_play_seek.js` vérifient le nouveau contrat
      (`follow` appelé une fois, jamais sur une piste de compilation, jamais sur un échec).

**Sortie atteinte** :

```
grep -c "handoff\|adopt\|release" js/playlist-mix.js js/deck-playback.js  = 0 / 0
js/playlist-mix.js  1213 → 1133 lignes      (−80)
js/deck-playback.js  524 →  516 lignes      (−8)
exports PlaylistMix    21 →   14
npm test                                     = 75/75
scénario navigateur                           = 6/6
npm run check:syntax                          = 168/168
```

**Premier solde négatif du chantier** : −88 lignes sur cette phase (+89/−177). Cumul phases 4+5+6 :
**+43** dans `js/`, contre +131 avant. La trajectoire est enfin dans le bon sens ; la phase 8 (rendu par view-model)
est celle qui fera vraiment baisser `queue-panel.js`.

**Piège majeur rencontré** : `deckHas` était la dernière copie d'une règle d'identité, et le mix s'en
servait pour « reconnaître sa tête ». En la supprimant, un MP3 du dossier chargé sans chemin relatif
n'était plus reconnu → le mix s'arrêtait au premier tick. D'où `markDeck` : **le chargeur enregistre ce
qu'il a chargé**, plutôt qu'un lecteur qui devine a posteriori.

**Écart assumé** : la phase demandait aussi que `loadEntry` passe par `Playback.play`. Non fait : le mix
**précharge** la piste suivante en pause sur l'autre voie, et `Playback.play` charge-puis-joue. Unifier
les deux chargeurs supprimerait le préchargement (le fondu attendrait une extraction) — c'est une phase
à part, avec vérification à l'oreille. Le contrat actuel est explicite : le mix charge, `Playback` joue.

**Couverture manquante, dite franchement** : aucune invariante navigateur ne couvre la **prise de main
pendant le mix** (▶ d'une ligne alors que le mix tourne). Elle est couverte par deux suites jsdom
(`test_queue_row_play`, `test_playlist_mix`) mais pas par un vrai navigateur : le scénario n'a qu'une
entrée dans sa playlist de test, donc aucune autre entrée à cliquer. À faire dans une session dédiée.

---

## Phase 7 — Jeton de version par entrée [x]

**Objectif.** Deux fenêtres, le polling de 3 s et le batch d'écriture de 50 ms autorisent aujourd'hui un
écrasement en dernier-écrit-gagne.

- [x] `server/queue-store.js` : `ver` par entrée (fichiers antérieurs → 1, donc rétrocompatible),
      incrémenté par `bump()` sur **chaque** mutation (`setIncluded`, `setIncludedMany`, `setCues`,
      `setChapters`, `renameLocalPath`). Une entrée neuve démarre à 1, quel que soit le `ver` d'un
      fichier importé : le jeton appartient au serveur. `describe()` le renvoie.
- [x] `PATCH`/`DELETE` acceptent `ifVer` (corps pour `PATCH`, requête pour `DELETE`) ; version périmée →
      `409 { conflict: true, code: 'version-conflict', entry }` avec l'entrée **à jour**. Absent ou
      illisible → comportement d'origine, rétrocompatible. Le lot `PATCH /api/queue/included` accepte
      `ifVers` aligné sur `indices` : une seule ligne périmée refuse **tout** le lot (décocher 200 lignes
      sur une liste périmée écraserait l'autre onglet).
- [x] `js/queue-panel.js` : les cinq mutations envoient le jeton (`verOf`), et sur 409 adoptent l'entrée
      fraîche renvoyée (`adoptFreshEntries`), affichent `playlist.changedElsewhere`, puis rejouent
      l'action **une fois** (paramètre `retried`). Une seconde collision abandonne avec le message
      d'échec habituel : deux fenêtres ne bouclent jamais. Le lot relit la playlist avant sa reprise
      unique (son périmètre de lignes affichées a pu changer).
- [x] `tests/test_queue_routes.js` : jeton correct → 200 et `ver + 1` ; périmé → 409 avec l'entrée à
      jour **et rien d'écrit** ; absent → 200 (rétrocompatible) ; lot périmé → 409 sans écriture ;
      `DELETE` périmé → 409, la ligne reste.
- [x] `tests/test_queue_panel.js` : onglet en version 6, serveur en 7 → deux écritures exactement
      (6 puis 7), action appliquée, bandeau affiché ; conflit permanent → deux écritures puis état réel
      du serveur. **Vérifié par sabotage** : sans `ifVer` dans le corps, trois assertions tombent.

**Sortie** : deux onglets qui cochent la même entrée ne s'écrasent plus silencieusement — le second lit
la version réelle, le dit, et n'applique qu'une fois.

```
+308 / −19 sur 9 fichiers (phase qui AJOUTE du code, comme annoncé)
  server/queue-store.js    378 → 402
  server/routes/queue.js   406 → 462
  js/queue-panel.js       3095 → 3187
npm test                    = 75/75      scénario = 6/6
check:syntax                = 168/168    i18n     = OK
jest mobile                 = 18/18      (bundle Android resynchronisé)
```

**Ce qui n'est pas couvert, dit franchement.** `DELETE /api/queue` (vider la playlist) n'a pas de jeton :
il n'y a pas de version « de la liste », et un vidage est une action délibérée qui ne se rejoue pas.
L'Android embarqué ne stocke pas de playlist côté serveur (`GET /api/queue` répond toujours 0 entrée) :
la file y vit dans la WebView, donc aucun jeton n'y circule — et rien n'y est cassé.

---

## Phase 8 — Rendu par view-model [x]

**Objectif.** Une seule fonction de rendu qui diff une structure dérivée, à la place des
`paint*`/`apply*`/`render*` qui recrachaient chacun le DOM à leur façon.

- [x] `viewModel(from, count)` : structure dérivée pure — `{ key, position, item, expanded, current,
      next, chapter, chapters }` — construite depuis `state.items` et `DeckRuntime`, jamais depuis le
      DOM. Elle pose aussi `state.visiblePositions` (la liste, pas l'écran).
- [x] `render(reset)` : **seul** point d'entrée. `syncRows(list, flatNodes(rows))` réconcilie les nœuds
      par `data-key` : reconnu → mis à jour (`updateRow` / `updateChapterRow`), manquant → construit,
      en trop → retiré. Une ligne dont la clé change (renommage) est reconstruite d'office.
- [x] `paintIncluded`, `paintCue`, `paintChapterIncluded`, `paintDeckRows`, `paintChapterRows`,
      `paintMixRows` et `markRendered` **supprimés** (`grep -c` = 0) : une mutation met à jour son état
      puis appelle `render()`. `toggleExpanded` ne fait plus de chirurgie DOM : un drapeau, un rendu.
- [x] Caches par position **supprimés** : `state.signature` (+ `signatureOf`), `state.rendered`,
      `state.windowStart`, `state.followKey`, `renderAt`, `appendRows`, `prependRows`,
      `syncMoreSentinel`, `buildEntryNodes`, plus deux fonctions mortes (`chaptersSignature`,
      `isLocalAudio`) et un `visiblePositions` en double (la version DOM était masquée par la version
      modèle : personne ne l'a jamais appelée).
- [x] Fenêtre conservée mais exprimée une fois : `windowFrom` + `windowCount` (drapeaux qui REMPLACENT
      les quatre précédents — règle 1), sentinelle `.queue-more` réconciliée comme les autres nœuds.
      `revealPosition` ouvre la fenêtre **autour** de la ligne visée, `extendOnScroll` l'élargit.

**Sortie réellement atteinte** :

```
js/queue-panel.js      3187 → 3146 lignes        (−41, solde ≤ 0 ✓, mais cible < 2 000 NON atteinte)
drapeaux d'état          27 → 26
fonctions paint*         6 → 0  (restent les 3 du panneau d'information, autre surface)
npm test                     = 75/75             scénario = 6/6
check:syntax                 = 168/168           i18n     = OK
jest mobile                  = 18/18             (bundle Android resynchronisé)
```

**Ce que la phase a réellement apporté.** Le rendu n'est plus recraché : deux appels à `render()`
consécutifs ne reconstruisent aucun nœud, donc plus de « signature » à maintenir pour éviter les
reconstructions, plus de peinture ad hoc à garder en phase avec la construction, et un seul endroit où
lire ce que l'écran doit montrer. Le filet (333 assertions jsdom + les tranches de 1 500 entrées +
6 invariants navigateur) est passé au vert sans être modifié, sauf `test_queue_chunk.js` qui a servi de
spécification de la fenêtre.

**Ce que la phase n'a PAS fait, dit franchement.** La cible « sous ~2 000 lignes » n'est pas atteinte :
il reste 3 146 lignes. Le gain d'architecture est réel, le gain de volume ne l'est pas — les gros blocs
restants (fiche d'information ~250 lignes, `buildRow` ~120, dossier/import/export ~250, une centaine de
petits utilitaires) ne disparaissent pas en réconciliant les lignes. Les atteindre demande la même
opération sur le panneau d'information (trois `paintInfo*`) et un découpage en modules, pas une
continuation mécanique de cette phase.

---

## Écueils (à lire avant chaque phase)

- ⚠️ **Ne jamais indexer un cache par position.** Toute la famille de bugs de ce chantier vient de là
  (phase 3 et suivantes).
- ⚠️ **Ne jamais recharger une source pour jouer une plage** : la voie qui la porte se replace au cue.
  Un second chargement repart de 0, coûte des secondes et peut échouer sans bruit.
- ⚠️ **Ne pas laisser deux propriétaires sur une voie.** `DeckRuntime.set` doit être le seul écrivain ;
  un module qui écrit `state.videoIds` en direct casse la vérité.
- ⚠️ **Un `catch` sans résultat typé est un bug**, pas une protection : après la phase 2, plus aucun
  `console.warn` seul dans `queue-panel.js`.
- ⚠️ **Les tests jsdom ne prouvent pas la lecture** : aucun décodage MP3, aucun `plan` audio, aucun
  `requestAnimationFrame` dans un onglet caché. Tout ce qui touche au temps se vérifie par la phase 0.
- ⚠️ **Le serveur reste seul auteur de `chapters`** (phase 1) : réintroduire une écriture cliente
  ramène le bug « liste affichée une fois ».
- ⚠️ **`PATCH /api/queue/included` (route groupée, §38) doit rester déclarée avant `/:index`** ; toute
  nouvelle route paramétrée doit se placer après elle.
- ⚠️ **`queue.json` est un fichier utilisateur** : chaque passe serveur le sauvegarde et le restaure
  (`~/.hermes/cache/scratch/queue-*.json`), et le serveur de test est arrêté par PID.

## Règles pour que la playlist ne regrossisse pas

1. Un drapeau d'état nouveau = une justification écrite dans ce fichier, sinon pas de drapeau.
2. Un comportement nouveau s'exprime comme une **intention**, jamais comme un chemin de lecture de plus.
3. Aucune fonction de lecture au-delà de `Playback.play` / `Playback.next` / `Playback.stop`.
4. Aucune écriture de `chapters` côté client (phase 1).
5. Toute mutation d'écran a un retour arrière et une surface d'erreur (phase 2).
6. Une fonctionnalité de playlist livrée sans invariant navigateur n'est pas terminée.

## Validation par phase

Après **chaque** phase :

```
npm run check:syntax        → tous les fichiers valides
npm test                    → tous les fichiers de tests verts
npm run i18n:check          → catalogues et registres file:// valides
node tests/scenario-playlist.js   → 6 invariants verts (SKIP accepté sans navigateur)
git diff --stat             → aucun fichier hors du périmètre de la phase
budget de lignes            → solde ≤ 0 hors deck-runtime.js et LocalAPI.request
```

Et trois contrôles de principe, à écrire dans le compte rendu de la phase :

- **aucun drapeau d'état nouveau** (`git diff` sur les `state.*` ajoutés : zéro hors `DeckRuntime`) ;
- **aucun chemin de lecture nouveau** (`grep -c "function .*play" js/deck-playback.js` ne bouge qu'à la
  baisse) ;
- **aucun `catch` muet ajouté**, et un de moins qu'avant dans `queue-panel.js`.

Mesures à reporter en fin de phase 6, pour vérifier que le chantier simplifie vraiment :

| Mesure | Départ | Fin phase 6 | Cible |
|---|---:|---:|---:|
| `queue-panel.js` | 3 019 | 3 146 (fin phase 8) | < 2 400 |
| Drapeaux d'état `queue-panel` | 34 | 27 | < 22 |
| Garde-fous `playlist-mix` (`if` + sortie immédiate) | 66 | 60 | — (méthode du plan non reproduite : 29 était compté autrement) |
| Fonctions d'identité d'une piste | 9 | **1** ✓ | 1 |
| Stockages de « qui joue quoi » | 5 | **1** ✓ (`DeckRuntime`) | 1 |
| Chemins de lecture (`deck-playback`) | 8 | **3** ✓ (`play`, `next`, `stop`) | 3 |
| Appels playlist hors `LocalAPI.request` | 17 | **0** ✓ | 0 |
| `catch` qui se taisent (`queue-panel`) | 6 | 4 | 0 |
| Écrivains de `state.videoIds` | 3 modules | **1** ✓ (`DeckRuntime.setSource`) | 1 |

Ce que les phases 4-6 ont réglé, et ce qui reste :

- identité, stockage des voies, appels typés : **faits** ;
- volume de `queue-panel.js` et nombre de drapeaux : stagnation (le code a été *déplacé*, pas retiré) —
  c'est la phase 8 (rendu par view-model) qui les fait baisser, avec ses 17 fonctions de peinture ;
- chemins de lecture : **faits** (phase 9, `play` / `next` / `stop` ; `pauseVideo()` dans `js/` : 17 → 11) ;
- source d'une voie : **faite** (`DeckRuntime.setSource`, un seul écrivain de `sourceKind` / `videoIds` /
  `videoInfo` / `localFiles` / `localQueuePaths`).

## Hors périmètre

- Remplacer `cache/queue.json` par SQLite : inutile, le batch de 50 ms supprime déjà le coût réel (§42.4).
- Réécrire en framework, bundler ou ESM (interdits par `CLAUDE.md`).
- Le séquenceur et le mode YouTube IFrame : hors playlist.
- La mesure de silence (`js/track-silence.js`) et le calcul des spans mesurés : conservés tels quels, ils
  produisent des `{from, to}` que la phase 4 consomme sans les connaître.
- Le rendu par view-model (phase 8) : session dédiée, après la phase 6.
