# Slice compilation → pistes dans la playlist et la fiche morceau

Plan d'implémentation. Légende : `[x]` fait, `[ ]` à faire, `[~]` partiel.

## 0. Ce que la sonde a donné (à ne pas re-deviner)

```
yt-dlp -J --skip-download 'https://www.youtube.com/watch?v=t5-sSL5XBiU'
```

- `duration: 4699`, `uploader: Robert Keizers`, titre `CULTURE (Roots Reggae) - a compilation of my personal favs...`
- `chapters[]` : **20 entrées déjà fournies par YouTube**, `{start_time, end_time, title}`,
  `"01 Love Shine Bright" 0 → 242`, … , `"20 Down In Jamaica" 4450 → 4699`.
- `description` : la même liste sous la forme `01 Love Shine Bright 0:00` (titre **puis** horodatage),
  puis un lien Wikipédia et un disclaimer.

Conséquences de conception :

- La structure existe en métadonnée côté YouTube (`chapters`), lisible en un seul appel `yt-dlp -J`.
  C'est la source primaire ; la description est le repli (vidéos où le créateur a écrit des
  horodatages sans activer les chapitres YouTube).
- Deux ordres de ligne coexistent dans la nature : `titre … 0:00` (ici) et `0:00 … titre`.
  Le parseur doit accepter les deux, jamais supposer un seul.
- Le champ `title` des chapitres ne contient **que** le titre (`"06 Zion Gate"`), pas l'artiste :
  sur une compilation d'un seul groupe, l'artiste n'est pas dans la source. On ne l'invente pas
  (voir §4).
- Décision d'affichage (tranchée) : une piste s'affiche par **son titre**, suivi de son **timing de
  début** et de sa **durée** — et de rien d'autre. Pas de numérotation « 7. » ni de préfixe d'index,
  dans la playlist comme dans la fiche. Le numéro reste **interne** (`index`, `data-chapter`) : il
  sert au câblage, au `TRCK` et au nom de fichier à l'export, jamais à l'écran.
  Format identique sur les deux surfaces, aligné sur ce que la compilation fait déjà :
  `Zion Gate            19:08 · 3:38`. Le formateur existe déjà — `fmtTime()`
  (`js/queue-panel.js:93`) rend déjà `M:SS` et bascule en `H:MM:SS` au-delà d'une heure, ce qui est
  indispensable ici (débuts à `1:08:58` sur une compilation de 1:18:19) : **le réutiliser, ne pas
  en écrire un second**. Durée = `end - start`, calculée une fois côté parseur, jamais arrondie à
  la minute.
- **Le titre est prioritaire sur le timing.** Quand la largeur manque, c'est le couple horaire qui
  descend d'une ligne (aligné à droite sous le titre) — jamais le titre qui rétrécit, s'ellipse ou
  se coupe. Le `.queue-title` existant est `nowrap` + `text-overflow: ellipsis` dans une colonne
  `minmax(0,1fr)` : **ce n'est pas le comportement voulu ici**, une ligne de chapitre ne réutilise
  donc pas `.queue-title` telle quelle (recette exacte au §5). Corollaire : aucune troncature en JS,
  la ligne porte le titre complet et c'est la mise en page qui s'adapte.

## 1. Format standard pour porter les pistes dans un MP3

Il existe, et un seul : les **frames ID3v2 `CHAP` + `CTOC`** (chapters + table of contents).
`CHAP` = un élément de chapitrage `{element id, start, end, start offset, end offset, TIT2, …}` ;
`CTOC` = l'index ordonné des `CHAP` (top-level, `ordered`, `top-level`). Définies en ID3v2.3
(spécification informelle de T. Nilsson) et officielles en ID3v2.4. `CUESHEET` (v2.4) et un
`.cue` externe décrivent la même chose ; on ne les écrit pas en v1 (voir §9).

Réalité de support, à dire dans la doc et dans l'UI : VLC, foobar2000, mpv, MusicBrainz Picard
lisent `CHAP` ; iTunes/Musique, Windows Media Player et la plupart des autoradios l'ignorent.
Donc **la copie qui fait foi dans l'app reste l'entrée de playlist** (`chapters` persisté dans
`cache/queue.json`), les frames `CHAP`/`CTOC` sont l'export normalisé, et les MP3 découpés
(§7) sont la sortie réellement portable.

Écriture : `js/id3-write.js` possède déjà tout le nécessaire — `frameBytes(id, body, version)`
est générique, `assemble(b, state, kept, added)` réinsère des frames en conservant les octets
MPEG et la version du tag existant (v2.3 → UTF-16, v2.4 → UTF-8). Il faut donc **ajouter deux
constructeurs de frames** (`chapFrame`, `ctocFrame`) et une fonction `chapters(input, list,
opts)` — **pas un second writer**. Le module est déjà dual (`module.exports` + `window`), comme
`js/audio-info.js` : le serveur le `require` pour écrire dans `cache/audio/*.mp3`.

## 2. Phase A — Extraction et contrat serveur

- [x] `server/routes/youtube.js` : `GET /api/chapters/:id` (validation `RE_VIDEOID` déjà en place).
  Réponse :
  ```json
  { "id":"t5-sSL5XBiU", "durationSec":4699, "source":"yt-chapters",
    "tracks":[ {"index":1,"start":0,"end":242,"dur":242,"label":"Love Shine Bright","artist":"","title":"Love Shine Bright"} ],
    "warnings":[] }
  ```
  `source` ∈ `yt-chapters | description | none`. `none` → `tracks: []` et HTTP 200
  (une vidéo sans structure n'est pas une erreur ; le client n'affiche rien).
- [x] `server/youtube-chapters.js` (nouveau, à côté de `youtube-meta.js` /`youtube-description.js`) :
  - `readChaptersCache(id)` / `writeChaptersCache(id, data)` : `cache/meta/chapters-<id>.json`,
    TTL 24 h, taille bornée comme le cache meta existant (même compte que
    `youtube-meta.js` ; rien de neuf dans `config.js` hors une constante `CHAPTERS_MAX` = 500).
  - `probeYtdlpChapters(id)` : `yt-dlp -J --skip-download --no-playlist` → ne garde que
    `{duration, chapters}`. Réutiliser `runMetaYtdlp` si son `-J` ramène déjà `chapters` ;
    sinon un `execFile` dédié sous le timeout `limits.ytdlpBinTimeoutMs` (objet mutable, cf. `config.js`).
  - `parseDescriptionChapters(description, durationSec)` : parseur pur, la partie qui compte.
- [x] Parseur, règles explicites (chacune testée) :
  - une ligne candidate contient **exactement un** horodatage `\b\d{1,2}:\d{2}(?::\d{2})?\b` et
    du texte ≥ 2 caractères de part et d'autre **ou** avant lui — donc `01 Love Shine Bright 0:00`
    (titre puis temps) et `0:00 Love Shine Bright` (temps puis titre) passent tous les deux,
    sans regex d'ordre figé. Longueur de ligne ≤ 120.
  - rejeter : lignes sans texte exploitable, horodatages non strictement croissants (une seule
    inversion ⇒ ligne jetée, la monotonie du reste est revérifiée), horodatage > `durationSec + 5`.
  - accepter seulement si **≥ 3** lignes valides après nettoyage — un « 0:00 intro » isolé
    dans un blabla ne devient pas une tracklist.
  - `end` = `start` de la piste suivante ; dernière `end` = `durationSec`. `dur = end - start` est
    calculé **une seule fois ici** : ni le client ni l'écriture ID3 ne refont la soustraction, et
    l'affichage `début · durée` du §3/§5 lit `dur` tel quel.
  - nettoyage du libellé : `^\(?\d{1,3}[.)\s-]+` retiré et mémorisé dans `index` (interne, jamais
    affiché — voir §0) ; `artist` extrait
    seulement si le libellé contient ` - ` / ` – ` / ` — ` / ` : ` avec un artiste non vide des deux
    côtés ; sinon `artist: ""` et `title` = libellé entier.
- [x] Tests : `tests/test_chapters_parse.js` (les deux ordres, monotonie, garde durée, faux positif
  « 3:21 » dans une phrase, numérotation, `artist` absent) et `tests/test_chapters_route.js`
  (cache, `source`, `RE_VIDEOID` 400, `none` → 200 vide). Enregistrer dans `tests/run-all.js`.

## 3. Phase B — Fiche morceau (fenêtre d'information)

- [x] La fiche est **une seule** : `#queue-info-modal` (`index.html:132`), remplie par
  `js/queue-panel.js` (`openInfo`, `AudioInfo.renderRows` en `js/queue-panel.js:922`), et partagée
  deck / playlist. Ne pas créer de panneau pour les chapitres : ajouter une section « Pistes »
  (liste cliquable) sous les métadonnées techniques, masquée quand `tracks` est vide.
- [x] Rendu : `titre` + `début · durée` (`fmtTime(start)` · `fmtTime(end - start)`), aucune
  numérotation, `data-index` en attribut, un clic = cue de la piste (`cueAt`/`cueEndAt`, §5).
  Le couple horaire est aligné à droite en texte discret, chiffres à largeur fixe
  (`font-variant-numeric: tabular-nums`) — pas une colonne de tableau, pas de nouvelle règle de
  couleur. Piste en cours marquée en **gras + ▶**. Même règle de priorité qu'au §5 : la fiche est
  large, mais sur un téléphone en portrait le timing passe à la ligne sous le titre plutôt que de
  comprimer le titre.
- [x] Chargement : `GET /api/chapters/:id` appelé à l'ouverture de la fiche pour l'entrée
  `yt`/`sc` concernée, résultat mémorisé côté client dans la fiche (map `id → tracks`) et
  joint à l'entrée de playlist (§5) pour que l'expander soit instantané.
- [x] i18n : clés `chapters.title`, `chapters.count`, `chapters.source.youtube`,
  `chapters.source.description`, `chapters.empty`, `chapters.export.*` en `fr` **et** `en`,
  puis `npm run i18n:check`.
- [x] Un enregistrement local (`src:"local"`) : lit ses `CHAP` via `js/id3.js` (`parseTag`) et
  affiche la même liste — le même composant, une seule implémentation.

## 4. Phase C — Structure persistée dans l'entrée de playlist

- [x] `server/queue-store.js` : ajouter `chapters` à `pickFields` (validation : tableau ≤
  `CHAPTERS_MAX`, `start/end` finis, `0 ≤ start < end ≤ durationSec` quand connue, `enabled` booléen
  par défaut `true`, `label/title/artist` strings ≤ 200). `snapshot()` inchangé sinon.
- [x] `server/routes/queue.js` : `PATCH /api/queue/:index/chapters` (`express.json({limit:'64kb'})`),
  sur le modèle exact de `/api/queue/included` (`:198`) : index hors bornes → 404, corps invalide → 400.
  Faire lire `chapters` par `GET /api/queue` (déjà servi par `list()`).
- [x] Client : `js/queue-panel.js` `apply()` recopie `chapters` dans `state.items[i]` ;
  `signatureOf(items)` (`js/queue-panel.js:410`) doit inclure un hash court des chapitres, sinon
  une modification de structure ne redessine rien.
- [x] Invariant à ne pas casser : **les chapitres ne sont pas des entrées de playlist**. Le parent
  reste une seule ligne, l'index de playlist ne bouge jamais, et l'auto-mix continue de voir une
  entrée par vidéo. Un chapitre sélectionné pour lecture passe par `cueAt`/`cueEndAt`, il n'est
  jamais ajouté à `state.items`.

## 5. Phase D — Expander dans la playlist

- [x] Ligne parent : bouton `▸` (`.queue-expand`, `aria-expanded`) visible seulement si
  `item.chapters.length > 1`. Placement dans la ligne (à côté de « ! info »), même style de petit
  bouton que l'existant.
- [x] Rendu des enfants : lignes `div.queue-chapter-row` **avec la classe `queue-chapter-row` et
  sans la classe `queue-row`**, contenant `titre` puis, alignés à droite, `début · durée`
  (`fmtTime()` réutilisé). Ni « 7. », ni index : le numéro reste un attribut (`data-chapter`).
  Bornes exposées en `title` de la ligne pour le survol (`19:08 → 22:46`), sans coût de rendu.
- [x] **Priorité au titre — recette CSS, sans media query et sans query de conteneur.** La ligne
  enfant est un `flex` qui se replie, pas la grille 10 colonnes du parent :
  - `.queue-chapter-row { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 10px; }`
  - `.queue-chapter-title { flex:1 1 62%; min-width:0; white-space:normal; overflow-wrap:anywhere; }`
    — **jamais** `nowrap` ni `text-overflow:ellipsis` (contrairement à `.queue-title`) ;
  - `.queue-chapter-time { flex:0 1 auto; margin-left:auto; white-space:nowrap;
    font-variant-numeric:tabular-nums; }`
  Fonctionnement : le `flex-basis` de 62 % garantit que, dès que le titre ne peut plus cohabiter
  sur la ligne avec le bloc horaire, celui-ci est **replié** sur une seconde ligne et poussé à
  droite par `margin-left:auto` — la ligne grandit en hauteur, le titre garde toute la largeur et
  se replie mot à mot si besoin. Le seuil est piloté par la largeur disponible, donc il suit la
  largeur du panneau (popup, téléphone portrait, fenêtre étroite) sans valeur en dur à maintenir.
  Indentation : alignée sur la colonne du titre parent (≈ 170 px sur desktop) quand la place le
  permet, sinon repli sur un simple retrait de 12 px pour ne pas manger la largeur utile.
- [x] Vérification de cette règle, obligatoire : à trois largeurs (panneau desktop, ~420 px,
  portrait 360 px), un titre long (`"09 Get Ready To Ride The Lion To Zion"`) doit afficher son
  texte **complet** — mesurer `scrollWidth <= clientWidth + 1` sur `.queue-chapter-title` et
  vérifier que le bloc horaire est passé en `y` supérieur au titre. Un titre ellipsé ou un
  `scrollWidth` supérieur au conteneur = recette ratée.
- [x] La ligne enfant reprend la mécanique de rendu de la ligne parent (mêmes classes de texte,
  `data-` numériques) : un formateur, un helper de durée, zéro duplication de mise en forme.
- [x] Piège de cette phase : `visiblePositions()`
  (`js/queue-panel.js:267`), `syncIncludeVisible()` (`:274`) et `renderMixUi()` (`:1338`) itèrent
  `querySelectorAll('.queue-row')` et lisent `dataset.position` — des lignes enfants portant
  `queue-row` casseraient l'inclusion globale, le shuffle et le compteur. Les enfants portent
  `data-position` **du parent** + `data-chapter`.
- [x] Case à cocher par piste (`data-chapter`, pas `data-position`) → `enabled` ; une seule requête
  `PATCH /api/queue/:index/chapters` par changement (pas de rafale par clic).
- [x] Lecture d'une piste : `cueAt = start`, `cueEndAt = end` de la piste, via le chemin existant
  de cue. Le bouton ▶ de la ligne parent continue de jouer la compilation entière (et de mixer
  l'entrée entière) — c'est le seul comportement non ambigu sans nouvelle machine à états.
- [x] Une piste décochée = exclue de l'export (§7) et sautée quand on enchaîne les pistes depuis la
  liste (clic ▶ puis fin de piste → piste incluse suivante, sinon fin). Le **mix automatique**
  n'est pas modifié en v1 (§9).
- [x] Pas de reconstruction globale : l'ouverture/fermeture d'un expander insère/retire les enfants
  dans le DOM de cette ligne uniquement (une playlist de 1 200 lignes ne se redessine pas).
  Après `render()`, l'état ouvert/fermé est restauré pour la position mémorisée.

## 6. Phase E — Écrire les chapitres dans le MP3 (standard ID3v2)

- [x] `js/id3-write.js` : `chapters(input, tracks, opts)` qui
  - supprime les `CHAP`/`CTOC` existants,
  - ajoute un `CTOC` racine (`toc` = `"toc"`, flags top-level + ordered, child ids `ch1..chN`),
  - ajoute N frames `CHAP` (`element id` = `ch1..chN`, start/end en ms, `startOffset/endOffset = 0xFFFFFFFF`,
    sous-frame `TIT2` = **titre sans numérotation** (le libellé nettoyé du §2), `TIT1` seulement
    si un artiste est connu),
  - préserve les autres frames (`kept`), les octets MPEG et la version du tag.
- [x] Écriture effective : pour un fichier distant caché, route `POST /api/chapters/:id/embed`
  (yt/servi par `server/`) qui appelle `media.js` + le module dual ; pour un fichier local, appel
  direct depuis `js/queue-panel.js`. Même writer des deux côtés, jamais un second.
- [x] Vérification obligatoire par `ffprobe -show_chapters -of json` sur un vrai MP3
  (`tests/samples/`), aller-retour : 20 chapitres écrits = 20 lus, bornes au ms près, `TIT2` intact,
  taille audio inchangée (`ffprobe` duration avant/après). Un MP3 sans tag → on en crée un v2.4.
- [x] Déclencheur UI : « ⬇ Chapitres » dans la fiche morceau (verbe + objet, comme les autres
  boutons), actif seulement si l'entrée est en cache.

## 7. Phase F — Export en pistes séparées (optionnel, hors chemin critique)

**Contrainte de conception, non négociable : rien d'autre n'en dépend.** La playlist, l'expander, la
fiche morceau, les `CHAP`/`CTOC` du §6 et la lecture d'une piste par `cueAt`/`cueEndAt` doivent
fonctionner intégralement si cette phase n'est jamais livrée. C'est un module de **sortie**,
déclenché par un bouton (« ⬇ Extraire les pistes »), jamais traversé par le rendu, le mix, la
persistance ni la lecture. Conséquence concrète sur le code :

- aucun appel à `/api/slice` hors du gestionnaire de ce bouton ;
- aucune dépendance nouvelle en tête de `js/queue-panel.js` : un module séparé
  `js/chapter-export.js`, appelé à la demande, et son absence (`window.ChapterExport` indéfini)
  masque simplement le bouton au lieu de casser le panneau ;
- les tests A–E et G passent sans les fichiers de cette phase ; `tests/run-all.js` doit rester vert
  si on retire `js/chapter-export.js` et sa route.

- [ ] `POST /api/slice/:id` (corps : `{ indices: [...], targetPath?: string }`) :
  - source = MP3 déjà en cache (`cachePathFor` / `hasCached` d'`extract.js`) ; si absent → 409
    « morceau non mis en cache » (l'app ne déclenche pas une extraction de 4 h sans le dire).
  - découpe via `cutAudioSegment(inputPath, outputPath, start, end)` (`server/media.js:119`,
    déjà `-c copy`, ne touche pas la source).
  - tags par piste : `ARTIST` (artiste connu, sinon uploader de la compilation), `TITLE` (titre),
    `TRCK` (`index/total`), `TALB` (titre de la compilation) — via le writer unique + un
    `CHAP` unique, plus un `.chapters.json` side-car écrit à côté (copie de vérité pour les
    lecteurs qui ignorent `CHAP`).
  - nom de fichier : `mp3-filename.js` existant (`<artiste>-<titre>.mp3` assaini, collisions refusées).
  - retour : `{ created:[{path,index,start,end}], skipped:[...] }`. Refus si la cible est hors
    racine bibliothèque validée (`resolveLibraryFile`), jamais une écriture arbitraire.
- [ ] Puis `POST /api/queue` avec les pistes créées comme entrées `src:"local"` (facultatif,
  demandé par l'UI : bouton « ⬇ Extraire et ajouter à la playlist »).
- [ ] Progression : le slicing de 20 pistes sur 1 h 18 n'est pas instantané en E/S — réutiliser le
  mécanisme de progression existant (`progress.js`, clé `slice:<id>`) plutôt qu'un spinner muet.



## 9. État de livraison (vérifié)

Livré et mesuré le 2026-12-29 :

- **Extraction** : trois sources dans cet ordre — frames `CHAP` du MP3, `chapters` yt-dlp, puis
  horodatages de la description. Sur la vidéo réelle : `GET /api/chapters/t5-sSL5XBiU` avec le MP3
  en cache → **8 ms**, `source: "file"`, 20 pistes, titres sans numérotation ; à froid (sans cache)
  → 9,8 s, `source: "yt-chapters"` ; description seule → 20 pistes, zéro alerte.
- **Playlist** : sonde de fond (une requête par source et par session ; vidéo au-delà de 15 min ou
  durée inconnue, MP3 local toujours), dépliant `▸`, lignes `.queue-chapter-row` qui ne sont pas
  des `.queue-row`, compteur et index inchangés, `▶` d'une piste → `cueAt`/`cueEndAt` de la piste,
  y compris pour un MP3 local lu par `/api/library/chapters` (test `tests/test_queue_chapters_panel.js`).
- **Fiche** : section « Pistes » en **lecture seule** (titre + `début · durée`), aucun bouton.
- **Métadonnée standard** : `CHAP`+`CTOC` écrits dans le MP3 en cache au passage quand la structure
  vient du réseau, relus par `readChapters` **et** par `ffprobe -show_chapters` (bornes exactes,
  octets MPEG identiques au bit près, `TIT2`/`TPE1`/`TALB` préservés) — `tests/test_id3_chapters.js`.
- **Mise en page** mesurée dans Chromium (700 / 420 / 360 / 300 px) : le titre n'est jamais tronqué
  (`scrollWidth === clientWidth`), il se replie mot à mot, et le bloc horaire passe seul sur la
  ligne suivante à 360 px et moins.
- **Suites** : `npm test` → 69/69 fichiers, `npm run check:syntax` → 160/160, `npm run i18n:check`
  → catalogues et registres `file://` valides.

Reste ouvert, volontairement :

- **Phase F (export en pistes séparées)** : non implémentée, aucune autre phase n'en dépend.
- **APK** : les assets web ont changé (`js/queue-panel.js`, `css/styles.css`, `index.html`,
  `locales/`) ; `sync-web-assets.sh` puis republication à faire quand la version mobile est demandée.
- **Fichier local** : ses frames `CHAP` se relisent (`Id3Write.readChapters`) mais la fiche d'une
  entrée `src:"local"` n'affiche pas encore de section Pistes.


## 10. Corrections après retour d'usage (29/12)

Trois défauts constatés en vrai, corrigés :

1. **Le découpage n'était pas dans le MP3.** `yt-dlp --embed-metadata` écrit déjà les chapitres
   dans le MP3 extrait — l'app ne les lisait pas et ne voyait que sa propre copie en playlist,
   d'où « ça a marché une fois puis plus rien ». Désormais `GET /api/chapters/:id` rend **d'abord
   les frames `CHAP` du MP3** (`source: "file"`, 8 ms, sans réseau), et quand la structure vient
   du réseau elle est écrite dans le MP3 en cache au passage (`embedFileChapters`, idempotent).
2. **Rien pour un fichier local.** Nouvelle route `GET /api/library/chapters?path=` (lecture des
   4 Mio de tête, frames `CHAP`) : un MP3 local porteur de chapitres reçoit son dépliant et ses
   pistes comme une vidéo. Une entrée locale est toujours sondée (lecture de fichier, pas de réseau).
3. **Boutons inutiles dans la fiche.** Le bouton « ⬇ Écrire les chapitres » (devenu sans objet
   puisque l'écriture est automatique) et les `▶` de la fiche sont **supprimés** : la fiche liste,
   la playlist joue.


## 11. Deuxième retour d'usage : tracklist lisible, zéro redondance (29/12)

- **Parseur** : en plus des lignes simples, les plages en crochets `[00:00-05:10] Artiste - Titre`
  (description de `V2MMb6KCHCk`) et plusieurs entrées sur une même ligne, crochet vide ignoré.
  Un préfixe d'horodatage recopié par yt-dlp dans un titre de chapitre (`49:37] Wicked Squad - …`)
  est retiré (`stripTimestampPrefix`) avant la numérotation et le découpage artiste/titre.
- **Fiche** : la liste des pistes **remplace la description** quand le morceau en porte une (la
  description était la même tracklist). Les lignes de métadonnées qui répètent un texte déjà
  affiché sont retirées (`dedupeInfoRows`) : `description`, `synopsis` et `Full description`
  fusionnent, `purl` et `Artwork` restent.
- **MP3 local sans `CHAP`** : si les tags portent l'URL YouTube d'origine (`purl`, commentaire,
  `ytwm.id`), la structure est demandée à cette vidéo et attachée à l'entrée locale.
- Vérifié sur les fichiers réels en cache : `V2MMb6KCHCk` → 15 pistes en 10 ms (`source: file`,
  `Vandal | Fatty Fatty` … `Wicked Squad | No Police Kaotik Remix`), `t5-sSL5XBiU` → 20 pistes
  en 5 ms. Suite `tests/test_chapters_info_sheet.js` ajoutée.


## 12. Troisième retour d'usage : la fiche vidéo réelle (29/12)

- **La liste n'apparaissait pas sur la fiche d'une vraie entrée** : une réponse vide
  (`tracks: []`) était mémorisée dans le cache client par source — `[]` est truthy — et
  condamnait la fiche pour toute la session. Un résultat vide n'est plus mémorisé : la
  prochaine ouverture redemande la structure. Vérifié par test
  (`tests/test_chapters_info_sheet.js`, scénario « réponse vide non condamnée »).
- **Repeinte tardive** : `renderInfo` (métadonnées arrivées après les pistes) appelait
  `paintInfoChapters(item)` sans liste et effaçait la liste déjà affichée. Les pistes de la
  fiche en cours sont retenues dans `infoState.chapters` (vidées à chaque nouvelle fiche).
- **Doublons de champs** : les métadonnées libres recopient les champs du haut (artiste,
  ID YouTube, vues, date). `dropInfoRepeats` garde la première occurrence d'une valeur
  (comparaison sans espaces : « 2 560 553 » = « 2560553 ») ; `Date 2012` et `Genre Music`
  restent car ce sont d'autres informations.
- En-tête de fichier servi en `Cache-Control: public, max-age=0` + ETag : un rechargement
  de page suffit à prendre le nouveau JS (aucun service worker).
- Contrôle réel (serveur local, entrée `V2MMb6KCHCk` ajoutée par l'API) : fiche ouverte →
  **15 pistes** (`Fatty Fatty 0:00 · 5:09` … `No Police Kaotik Remix 45:13 · 4:23`),
  description masquée, lignes `Description`/`synopsis`/`Full description` absentes,
  `Commentaire`, `Pochette`, `Date`, `Genre` conservés.


## 13. Quatrième retour : dépliant absent de la playlist (30/12)

- **Cause** : la sonde de fond de la playlist mémorisait `chapterProbed[key] = true` même quand
  la réponse était vide (serveur pas encore redémarré → analyse yt-dlp en échec ou vide) : aucun
  nouvel essai pour toute la session, donc pas de dépliant `▸`.
- **Correctif** : `chapterProbed[key]` porte `{ at, tries }` ; nouvel essai au plus toutes les
  45 s, trois fois par source et par session (`CHAPTER_PROBE_RETRY_MS`, `CHAPTER_PROBE_TRIES`).
- **MP3 local sans `CHAP`** : `/api/library/chapters` lit désormais l'id YouTube dans les tags du
  fichier (`readFileYouTubeId` : commentaire `YTWM`, `purl`, URL d'origine), demande la structure
  de la vidéo, la sert (source `yt-chapters`/`description`) et l'écrit dans le fichier
  (`embedFileChapters`) — le second appel répond `file` en quelques millisecondes.
- **Vérifié au navigateur** (serveur redémarré, entrée `V2MMb6KCHCk`) : dépliant `▸` présent,
  déployé → 15 lignes `.queue-chapter-row`, `Fatty Fatty 0:00 · 5:09` …
  `No Police Kaotik Remix 45:13 · 4:23`.
- Rappel d'usage : un serveur déjà lancé garde l'ancien code — **redémarrer le serveur** puis
  recharger la page.


## 14. Cinquième retour : les pistes doivent se voir sans clic (30/12)

- Le dépliant existait (le `▸` devant le titre sur la capture) et la structure était bien enregistrée
  (`cache/queue.json` : 15 pistes) — mais replié, donc invisible.
- **Déploiement par défaut** : `isExpanded(position)` vaut `state.expanded[position] !== false`.
  Les lignes `.queue-chapter-row` sont insérées au rendu ; le `▾` replie, seul l'état replié est
  mémorisé pour la session.
- Tests adaptés (déployé d'emblée, filtrage par `data-position`, le local aussi déployé).
- Vérifié au navigateur : playlist ouverte → 1 `.queue-row`, **15 `.queue-chapter-row` visibles
  sans clic** (`Fatty Fatty 0:00 · 5:09` … `No Police Kaotik Remix 45:13 · 4:23`), clic `▾` → 0,
  re-clic → 15.


## 15. Sixième retour : le ▶ d'une piste jouait toujours depuis 0 (30/12)

- **Cause** : `playQueueItem` posait bien `stopAt` (fin de la piste) mais ne demandait
  jamais le placement au `cueAt`. Pour une vidéo, `applyToDeck` pose `pendingCue` +
  `cueVideoById`, et `pendingCue` n'est consommé que dans `onReady` — un lecteur déjà prêt ne
  repasse pas par `onReady`, donc aucun seek. Et côté wrapper piped, un `seekTo` demandé avant
  que la source soit chargée était perdu (`audio.currentTime` ignoré sans durée).
- **Correctif** : `playQueueItem` appelle `player.seekTo(cueStart)` avant `playVideo()` ;
  `js/audio-player.js` mémorise `pendingSeek` quand la source n'est pas prête (pas de durée) et
  l'applique au `canplay`, avant la lecture ; `pendingSeek` est remis à zéro à chaque nouvelle
  source (`beginLoad`). Le fichier local gardait déjà son seek (`loadQueuedLocalFileOnDeck`).
- **Test** `tests/test_chapter_play_seek.js` : `playQueueItem({cueAt: 242, cueEndAt: 548})` →
  `seekTo(242)` puis `playVideo()`, `stopAt` = 548, le deck reçoit le cue ; une entrée sans cue
  ne déclenche aucun seek ; le wrapper pose `pendingSeek` avant chargement et l'applique au
  `canplay` avant `pendingPlay`.

## 16. Septième retour : le mix reprenait la piste, et un rechargement repartait de 0 (30/12)

- **Cause 1** : `playQueueItem` rendait la main à `PlaylistMix` (`handoff()` → `adopt()` après le
  fondu). `adopt()` reprend la tête de liste, efface `stopAt` : le morceau demandé ne s'arrêtait
  plus à sa fin.
- **Cause 2** : la piste était chargée sur la voie libre, donc **rechargée** — un chargement part
  toujours de 0 et peut échouer (flux expiré), d'où « ça repart au début et le son est coupé ».
- **Correctif** : une piste de compilation porte `track: true` (`playChapterItem`).
  `playQueueItem` la joue alors seule : `PlaylistMix.stop({keepPlaying:true})`, la voie qui a déjà
  la source (`deckHoldingItem` : `videoIds`/`lastLocalPath`) se replace au cue **sans recharger**,
  sinon la voie libre ; l'autre voie est mise en pause ; `stopAt` = fin de la piste. Aucun
  `adopt()`, aucun fondu.
- **Cause 3 (affichage)** : le cache de session bloquait la sonde (`chapterCache[key]` → `continue`)
  et le compteur d'essais restait à 3. Vider la playlist puis remettre la compilation donnait une
  entrée sans pistes. Le cache est désormais **réappliqué** sur l'entrée (au plus une écriture
  toutes les 5 s) et `add()`/`postItems()` remettent la sonde à zéro.
- **Tests** : `test_chapter_play_seek.js` (mix en marche : `stop` appelé, `adopt` jamais, seek du
  cue, `stopAt` = fin ; voie qui porte déjà la source : aucun rechargement) et
  `test_queue_chapters_panel.js` (repli → fermeture → réouverture ; playlist vidée puis
  compilation remise → pistes affichées).
- **Vérifié au navigateur** (serveur de test, compilation MP3 locale) : ▶ d'une piste alors que la
  compilation est déjà chargée → journal `pause B`, `seek A 60`, `stopA=120`, aucun rechargement.

## 17. Huitième retour : mettre en avant la piste en cours, fondre entre deux pistes (30/12)

- **Piste en cours** : seule la compilation parente était teintée (`.is-mixing` sur `.queue-row`).
  `paintChapterRows()` lit la position réelle de chaque voie (`getCurrentTime`, état lecture ou
  pause), trouve la plage qui la contient et pose `.is-playing` + `aria-current="true"` sur la
  `.queue-chapter-row` correspondante. Repeint au rendu, à chaque `applyNowPlaying()` (y compris
  pendant le mix) et à chaque sondage de 3 s, donc la mise en avant suit la lecture d'une
  compilation qui défile. Styles : fond bleuté + liseré, titre en gras.
- **Fondu de bascule** : `AudioEngine.fadeDeck(deck, to, secondes)` (rampe sur `muteGain`, hors
  crossfader). Une piste de compilation se joue sur la voie qui porte déjà le fichier : la piste
  en cours s'efface (1,2 s), la nouvelle se place au cue et remonte. L'autre voie s'efface aussi
  au lieu d'être coupée net.
- **Vérifié au navigateur** (serveur de test, MP3 local, états de voie forcés) : position 75 s →
  seule « Mind Who You Beg For Help » est marquée ; position 10 s → « Love Shine Bright » ; ▶ de
  la piste 2 pendant la lecture → journal `fade A 0`, puis 1,8 s après `seek A 60`, `play A`,
  `fade A 1`, `stopAt = 120`.
- **Tests** : `test_queue_chapters_panel.js` (une seule piste marquée, la bonne, `aria-current`,
  hors plage → aucune) et `test_chapter_play_seek.js` (fondu sortant puis entrant `A:0` → `A:1`).

## 18. Neuvième retour : enchaînement automatique d'une piste à l'autre, en changeant de voie (30/12)

- **Manque** : une piste s'arrêtait à sa fin, rien ne suivait ; aucune bascule de voie ni fondu
  entre deux morceaux de la compilation.
- **Chaîne** : jouer une piste pose `state.trackChain = { position, index, total, deck }`
  (`playQueueItem`, depuis `trackPosition`/`trackIndex`/`trackTotal` de la plage).
  `app.js` `stopAtTick` déclenche `QueuePanel.advanceTrackChain(deck)` **1,2 s avant** la fin.
- **Bascule** : `DeckPlayback.chainTrack(autreVoie, plage, voieSortante, 1,2 s)` charge la piste
  suivante sur l'**autre** voie, se place à son `cueAt`, pose `stopAt` = sa fin, joue, puis
  `fadeCrossfaderToDeck` bascule le crossfader en 1,2 s et met la voie sortante en pause. Aucun
  mix, aucune reprise de liste. Une piste décochée est enjambée ; après la dernière, la chaîne se
  ferme et la lecture s'arrête normalement.
- **Mise en avant** : `deckHoldsItem()` reconnaît la voie qui porte le fichier (source chargée,
  pas seulement `nowPlaying`), et une voie en lecture prime sur une voie en pause — la ligne
  marquée suit donc la bascule.
- **Vérifié au navigateur** (serveur de test, MP3 local à 2 pistes, position forcée en fin de
  piste) : journal `pause B`, `seek B 60`, `play B`, `ramp 1.00`, `pause A` ; `stopAt` passe de
  `{A:60}` à `{B:120}` ; `trackChain` de `{index:0, deck:'A'}` à `{index:1, deck:'B'}` puis
  `null` en fin de compilation.
- **Tests** : `test_queue_chapters_panel.js` (enchaînement sur l'autre voie, bornes 242 → 548,
  fondu > 0, chaîne avancée, dernière piste → rien, chaîne fermée).
