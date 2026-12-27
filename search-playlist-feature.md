# 🔎 Recherche dans la playlist

Plan dédié à l'ajout d'une recherche dans la popup **♫ Playlist** (`#queue-modal`), pour retrouver et
sélectionner rapidement une entrée par **nom de fichier, titre, artiste ou identifiant** (ID YouTube /
numérique SoundCloud), sans défilement d'une liste de plusieurs centaines de lignes.

Références : `piped-enhancement-tasks-list.md` §26–§28 (playlist, entrées locales, mix, surlignage),
`js/queue-panel.js`, `index.html` (modal `#queue-modal`), `css/styles.css` (`.queue-*`),
`locales/web/fr.json` + `en.json`, `tests/test_queue_panel.js`.

Légende : `[x]` terminé · `[~]` en cours · `[ ]` à faire.

**État : implémenté et vérifié (2026-12-14).** Voir la section « Vérification réelle » en fin de document.

## Contexte

- La popup rend **toutes** les entrées d'un coup dans `#queue-body` (`render()` → `buildRow()`),
  avec un index affiché (`position + 1`) et `data-index` / `data-position` sur chaque `.queue-row`.
- Une entrée locale (`src: 'local'`) n'a que `path` / `title` (nom de fichier sans extension, §28.4) :
  les tags ID3 ne sont **pas** lus à la création (1 278 pistes USB, lecture disque trop lente).
- Une entrée distante (`yt` / `sc`) porte `id`, `title`, `uploader`.
- Le rafraîchissement périodique (`refresh()` toutes les 3 s tant que la popup est ouverte) rappelle
  `render()` — il ne doit ni perdre la saisie ni voler le focus.
- `renderMixUi()` et `applyNowPlaying()` parcourent les `.queue-row` déjà rendues ; les index réels
  vivent dans `dataset.index` / `dataset.position`, donc un filtrage d'affichage ne casse rien s'il
  conserve ces attributs.

## Décisions de cadrage (à ne pas rouvrir)

1. **Filtrage client pur, zéro réseau.** Tout est déjà en mémoire (`state.items`) ; pas de route
   serveur, pas de `GET` supplémentaire, pas de lecture disque. La recherche est instantanée.
2. **Sous-chaîne, insensible à la casse et aux accents.** Chaque terme saisi (séparé par espaces) doit
   apparaître dans au moins un des champs de l'entrée (**ET** entre termes, **OU** entre champs).
   Pas de moteur flou (fuzzy) : KISS, résultats prévisibles.
3. **Champs indexés par entrée** (`searchKey`) : `title`, `uploader`, `path`, `id`, nom de fichier
   complet (avec extension, pour `MELKIOR...WEND.mp3`). Une entrée locale sans titre utilise `path`.
4. **Le filtre ne modifie jamais la playlist.** `state.items`, `count`, l'export JSON, le mix
   (`PlaylistMix` fige `QueuePanel.items()`) et le badge restent sur la liste complète. Seul
   l'affichage est réduit.
5. **L'index affiché reste l'index réel dans la playlist** (pas la position dans la liste filtrée) :
   supprimer ou ▶ une ligne filtrée agit sur la bonne entrée, et les index ne « bougent » pas à
   l'effacement de la requête.
6. **Recherche par tags ID3 des MP3 locaux : hors v1.** Les tags ne sont pas lus par la playlist
   (choix §28.4) ; chercher `title` + `uploader` + `path` couvre le nom de fichier et les métadonnées
   distantes. Voir « Hors v1 » pour la piste optionnelle.

## Comportement visé

- En-tête de la popup (ou bandeau sous l'en-tête, au-dessus de `#queue-mix-status`) : un champ
  `🔎 Rechercher un titre, un fichier, un ID…` + bouton `✕` pour effacer (visible quand le champ
  n'est pas vide). Placé sous `#queue-totals` ou dans la barre d'en-tête — voir Phase 1.
- Saisie → la liste affiche seulement les entrées correspondantes, **sans re-rendu complet** (une
  seule passe DOM sur les lignes déjà construites : `hidden` sur les non-correspondantes) ou re-rendu
  filtré — voir Phase 2 (choix : masquage `hidden`, car il préserve focus, état des boutons et coût
  O(n) sans reconstruction).
- Compteur `#queue-search-count` à droite du champ : `12 / 504` pendant un filtre, total seul sans
  requête. `#queue-totals` garde le total et la durée, inchangés par le filtre.
- Aucun résultat : liste vide, **aucun texte d'erreur** (règle §26.2 : la popup reste muette), le
  compteur affiche `0 / N`.
- Le filtre survit au rafraîchissement 3 s (la requête et le focus ne sont jamais perdus), et il est
  **réinitialisé** à la fermeture de la popup.
- `▶` et `🗑` fonctionnent sur les lignes filtrées ; le surlignage du morceau en cours et du mix
  (`is-mixing`, `is-next`) continue de s'appliquer aux lignes visibles.
- **Le filtre verrouille la lecture** : `▶ Lancer le mix`, `>>`, les bandeaux Playlist et la tête de
  playlist sont bornés aux lignes affichées (`matchesQuery`). Le mix fige ce périmètre au démarrage
  (`Mix 3/49 filtrés « salif »`) et, tant qu'il tourne, le champ est **désactivé**
  (`syncSearchLock`, infobulle `tooltips.playlist.searchLocked`, ✕ comprise) et `setQuery()` refuse
  toute nouvelle valeur : le mix joue son instantané, un filtre changé ferait annoncer par `>>` et
  les bandeaux une suite qu'il ne jouera jamais. À l'arrêt du mix le champ redevient actif, avec la
  valeur du périmètre qui vient de jouer.

## Phases

### Phase 1 — Champ de recherche (`index.html`, `css/styles.css`, i18n)

- [x] **HTML** : dans `#queue-modal`, sous `<header class="modal-header">` et avant
      `#queue-mix-status`, un bloc `.queue-search` :
      ```html
      <div class="queue-search" role="search">
        <input id="queue-search-input" class="queue-search-input" type="search" autocomplete="off"
               spellcheck="false" data-i18n-placeholder="playlist.searchPlaceholder"
               data-i18n-aria-label="playlist.searchAria" />
        <button id="queue-search-clear" class="queue-search-clear" type="button" hidden
                data-i18n-title="tooltips.playlist.searchClear"
                data-i18n-aria-label="tooltips.playlist.searchClear">✕</button>
      </div>
      ```
      `type="search"` donne le bouton natif sur certains navigateurs : `appearance: none` et le
      bouton ✕ maison sont préférés pour un rendu identique partout.
- [x] **CSS** : `.queue-search` en flex, champ borné à `flex: 0 1 320px` (267 px à 390 px de large), thème sombre existant (`#15181f`,
      bordure `#2a2f3d`), hauteur ~32 px, `:focus-visible` visible ; `.queue-search-clear` aligné à
      droite dans le champ, `[hidden]` explicite ; aucune régression de la modale à 390 px (le bloc
      prend la largeur, pas la barre d'en-tête déjà chargée).
- [x] **i18n FR/EN** (`locales/web/fr.json`, `en.json`) : `playlist.searchPlaceholder`,
      `playlist.searchAria`, le compteur est construit en JS à partir du libellé « morceaux » existant (aucune clé dédiée),
      `tooltips.playlist.searchClear`. Vérifier `npm run i18n:check`.
- [x] **Câblage** (`js/queue-panel.js` `init()`) : `els.search`, `els.searchClear` résolus par `id`
      (comme les autres boutons), `input` → `setQuery(value)`, `click` sur ✕ → `setQuery('')` +
      focus champ, `Escape` dans le champ → efface la requête **sans fermer la popup** (le handler
      global Échap de la modale vérifie que la cible n'est pas `#queue-search-input` avec une requête
      non vide).

### Phase 2 — Filtrage et rendu (`js/queue-panel.js`)

- [x] **`normalizeSearch(text)`** : minuscules + suppression des diacritiques
      (`String.prototype.normalize('NFD').replace(/[\u0300-\u036f]/g, '')`), avec repli si
      `normalize` absent. Exportée pour les tests.
- [x] **`entrySearchKey(item)`** : concatène `title`, `uploader`, `path`, `id` et le nom de fichier
      complet (`path.split('/').pop()`), normalisés ; mémoïsée dans `item._searchKey` (ou une `Map`
      parallèle indexée par `index`) pour ne pas recalculer à chaque frappe. Recalculée dans `apply()`
      et `setLocalItems()`.
- [x] **`matchesQuery(item, terms)`** : `terms.every(t => key.indexOf(t) !== -1)` ; `terms` = requête
      normalisée découpée sur les espaces, vides retirés.
- [x] **`applyFilter()`** : parcourt `els.body.querySelectorAll('.queue-row')`, pose
      `row.hidden = !match`, met à jour `#queue-search-count` (`shown / total`), `#queue-totals`
      (total + durée) et la visibilité du bouton ✕. **Aucune reconstruction de lignes**, aucun
      changement de `state.items`.
- [x] **`setQuery(value)`** : stocke `state.query`, appelle `applyFilter()` ; débounce ~80 ms
      optionnel (liste déjà en DOM, `applyFilter` est linéaire et rapide — un appel direct reste
      KISS, à ne débouncer que si mesure nécessaire).
- [x] **`render()`** : après construction des lignes, appelle `applyFilter()` si `state.query` non
      vide (le rafraîchissement 3 s reconstruit les lignes, le filtre doit être réappliqué sans
      toucher au champ ni au focus). Conserver la position de défilement (`scrollTop`) si la liste
      filtrée ne change pas.
- [x] **`open()` / `close()`** : `open()` garde la requête précédente ou repart vide (choix :
      repartir vide à l'ouverture, plus prévisible) ; `close()` vide `state.query` et le champ.
- [x] **`renderMixUi()` / `applyNowPlaying()`** : inchangés (ils parcourent toutes les `.queue-row`,
      y compris masquées ; le toggle de classe reste correct). Vérifier qu'aucune ligne masquée ne
      réapparaît à cause de `hidden` écrasé par le CSS d'une autre règle.
- [x] **Export** : ajouter `setQuery`, `matchesQuery`, `normalizeSearch`, `filteredCount` à
      `window.QueuePanel` pour les tests (les autres API restent inchangées).
- [x] **Suppression pendant un filtre** : `removeAt(index)` utilise l'index réel (déjà porté par
      `data-index`) ; après `refresh()`, le filtre est réappliqué. Cas `state.ephemeral` (playlist
      locale non synchronisée) : `setLocalItems()` recalcule les clés et `render()` réapplique.

### Phase 3 — Accessibilité, i18n, finitions

- [x] Champ `aria-label` traduit, `role="search"`, compteur dans une zone `aria-live="polite"`
      discrète (`#queue-totals` l'est déjà indirectement — vérifier qu'il n'annonce pas à chaque
      frappe de façon agressive ; sinon `aria-live="off"` sur le compteur et un `sr-only` dédié).
- [x] Navigation clavier : Tab atteint le champ, `Échap` efface la requête, `Entrée` ne soumet rien
      (pas de `<form>`).
- [x] Focus non volé par le polling 3 s : `render()` ne doit pas recréer `#queue-search-input`
      (il vit hors de `#queue-body`).
- [x] Libellés FR/EN vérifiés dans les deux catalogues ; aucune chaîne en dur dans le JS (le JS
      n'écrit que des nombres dans le compteur, le reste vient du JSON).

### Phase 4 — Tests et validation

- [x] **`tests/test_queue_panel.js`** (jsdom, `LocalAPI` factice) — nouveaux cas :
  - filtre par titre (casse/accents : `melkior` trouve `MELKIOR…`, `é` trouve `e`) ;
  - filtre par nom de fichier avec extension (`wend.mp3`) et par chemin relatif (`Album/01`) ;
  - filtre par `id` YouTube et par id SoundCloud numérique ;
  - ET entre termes (`salif jazz` n'affiche que les entrées contenant les deux) ;
  - compteur `shown / total`, aucun texte quand zéro résultat ;
  - `▶` et `🗑` sur une ligne filtrée agissent sur le bon index réel ;
  - le filtre survit à `refresh()` (re-rendu) sans vider le champ ;
  - ✕ et Échap effacent la requête ; fermeture/réouverture repart vide ;
  - playlist locale (`state.ephemeral`) : filtre + suppression recalculent correctement.
- [x] **`npm run check:syntax`**, **`npm test`**, **`npm run i18n:check`**.
- [x] **Navigateur** (serveur déjà en écoute, playlist réelle ou simulée via `LocalAPI.fetch`
      substitué) : popup avec plusieurs centaines d'entrées → frappe → liste réduite sans saut de
      mise en page ; focus conservé pendant 2 cycles de polling ; ▶ sur ligne filtrée charge la bonne
      piste ; 🗑 sur ligne filtrée retire la bonne entrée ; Échap dans le champ efface sans fermer
      la popup ; modale sans débordement à 390 px et 800 px ; aucune erreur console.

## Écueils

- ⚠️ **Ne pas filtrer `state.items`** : cela casserait l'export JSON, le mix (snapshot figé mais
  aussi `items()` relu), le badge et les index `DELETE /api/queue/:index`. Filtrer l'affichage
  uniquement.
- ⚠️ **Ne pas ré-indexer les lignes filtrées** : `data-index` et l'index affiché restent ceux de la
  playlist complète ; sinon suppression et ▶ visent la mauvaise piste.
- ⚠️ **Ne pas recréer le champ de recherche dans `render()`** : le polling 3 s volerait le focus à
  chaque cycle.
- ⚠️ **Ne pas toucher au serveur** : aucune route, aucun champ de `queue-store.js`, aucun changement
  de `cache/queue.json`.
- ⚠️ **Tags ID3 locaux** : ne pas ajouter de lecture disque à la création de playlist (§28.4 :
  1 278 fichiers, l'affichage doit rester immédiat). Voir « Hors v1 » si la recherche par tags devient
  nécessaire.
- ⚠️ **Le verrou du champ vit dans `renderMixUi()`**, pas dans les gestionnaires d'événements : le mix
  publie son statut par `onChange`, et la popup peut être fermée puis rouverte pendant qu'il tourne —
  `open()` rejoue `render()` → `renderMixUi()` → `syncSearchLock(running)`. Verrouiller seulement sur
  l'événement `input` laisserait un champ actif après réouverture. Même raison pour `setQuery()` :
  il refuse la valeur au niveau de la fonction, sinon un remplissage programmatique (autofill,
  restauration `localStorage`, Échap) contournerait le `disabled`.

## Hors v1

- **Recherche par tags ID3 des MP3 locaux** (titre/artiste/album réels du fichier) : nécessiterait une
  lecture paresseuse des tags (serveur `GET /api/library/tags?path=` ou lecture navigateur du handle),
  un cache et une décision sur les 1 278 fichiers. À ouvrir seulement si le nom de fichier ne suffit
  pas.
- Surlignage des termes trouvés dans le titre, tri par pertinence, filtres par source
  (`yt`/`sc`/`local`), recherche dans la fenêtre d'ajout ou dans les résultats de recherche.
- Raccourci clavier global pour focus la recherche (`Ctrl/Cmd+F` dans la popup) — simple à ajouter
  plus tard si demandé.

## Vérification réelle (2026-12-14)

- `node tests/test_queue_panel.js` : 4 entrées mixtes (`yt`, `sc`, `local`), filtre par titre, artiste,
  nom de fichier avec extension, chemin relatif, ID YouTube et ID SoundCloud, casse et accents ignorés,
  termes cumulés (ET), compteur `1 / 4` → `0 / 4`, `▶` et `🗑` sur ligne filtrée qui visent l'index réel
  (3), filtre conservé après `refresh()`, Échap dans le champ qui efface sans fermer, ✕, réouverture
  sans filtre. Toutes les assertions passent.
- `npm run check:syntax` 117/117, `npm test` 44/44, `npm run i18n:check` valide (registres
  `locales/web/generated` régénérés).
- Navigateur sur le serveur déjà en écoute (5400, playlist réelle de 1 274 entrées) : champ large de
  320 px, compteur à sa droite (`1274` sans requête, `41 / 1274` avec `keita`, en-tête toujours
  `1274 morceaux · 0:00`) ; requête
  `_La_Diff` → 1 ligne visible ; `.mp3` → 1 272 lignes (recherche par nom de
  fichier) ; requête impossible → 0 ligne, `0 / 1274`, aucun texte d'erreur ; ✕ → 1 274 lignes,
  champ vide. À 390 px : modale 358 px, champ 334 px, ✕ à 337 px, aucun débordement horizontal ;
  à 800 px : champ 730 px dans une modale de 760 px.
- Aucun changement serveur : `js/queue-panel.js`, `index.html`, `css/styles.css`, catalogues de langue.
