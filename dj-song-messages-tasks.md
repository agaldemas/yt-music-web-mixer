# 📨 YT Music Web Mixer — Messages DJ entre fenêtres (piste + point de cue)

Une fenêtre envoie une piste YouTube / SoundCloud aux autres fenêtres ouvertes sur le réseau local. Chaque message devient un bouton dans la zone de recherche de chaque deck ; il charge la piste **en pause, exactement au point de cue**. Le message consommé, le suivant devient cliquable, jusqu'à vider la file.

Cas d'usage : j'écoute au casque sur le téléphone, j'envoie la piste à la fenêtre branchée sur les enceintes, avec le moment exact où lancer.

Référence : `js/app.js` (`onSearchSelect`, `createDeckPlayer`), `server/server.js` (`requireLocalToken`), `tests/test_server.js`.

## Légende

- [x] Terminé · [ ] À faire

---

## Principe (KISS)

Une file FIFO en mémoire, un `EventSource` par fenêtre, deux `POST`.

| état | sens |
|---|---|
| `pending` | en file ; seul le plus ancien est cliquable (la tête) |
| `claimed` | chargé dans un deck → retiré de la file partout |
| `expired` | introuvable ou passé par l'utilisateur → retiré sans lecture |

20 messages max, TTL 2 h, rien sur disque. Redémarrage = file vide.

---

## 1. `server/messages.js` [ ]

Un tableau, cinq fonctions.

- [ ] `createMessageStore({ ttlMs, max })` → `{ add, list, head, claim, expire }`.
- [ ] Message : `{ id, createdAt, from: { clientId }, track: { provider, id, url, title, duration }, cueAt, state, claimedBy }`.
- [ ] `head()` = premier `pending`, ou `null`. Le serveur décide de l'ordre, jamais le client.
- [ ] `claim(id, clientId, deck)` : `404` inconnu · `409` si `id !== head().id` · `409 { by }` si déjà pris · sinon `claimed` + renvoie la nouvelle tête.
- [ ] `expire(id)` : `pending` → `expired`, renvoie la nouvelle tête.
- [ ] `add` purge : plus ancien au-delà de `max`, plus vieux que `ttlMs`.

## 2. Routes [ ]

- [ ] `GET /api/msg/list` → `{ ok, head, pending }` (`pending` = nombre en file).
- [ ] `POST /api/msg/send` (`express.json`) → valide `track.provider`, `track.id`, `cueAt` (≥ 0, < durée si connue) → `{ ok, message }`.
- [ ] `POST /api/msg/claim` `{ id, deck }` → `{ ok, next }` ou `409`.
- [ ] `POST /api/msg/expire` `{ id }` → `{ ok, next }`.
- [ ] `GET /api/msg/events?t=<token>` → `text/event-stream`, `Cache-Control: no-store`, `X-Accel-Buffering: no` ; un seul événement `update` (`{ head, pending }`) + `ping` 25 s. Garder les `res` ouverts, les retirer sur `close`.
- [ ] `EventSource` ne pose pas d'en-tête → jeton en query, vérifié à la main, route hors `requireLocalToken`. Mauvais jeton → `403`.
- [ ] Tout `send` / `claim` / `expire` diffusent `update`.

## 3. `js/deck-messages.js` [ ]

- [ ] `window.DeckMessages = { start, send, head, onChange }` ; inactif si `file://`.
- [ ] `clientId` = `crypto.randomUUID()` en `sessionStorage`.
- [ ] `start()` : `GET /api/msg/list`, puis `new EventSource(...)`. Sur `onopen`, refaire le `GET` (couvre les événements manqués — pas de curseur `since`).
- [ ] `onChange(head, pending)` redessine les deux barres.
- [ ] `send({ track, cueAt })` via `LocalAPI.fetch`.

## 4. Bouton dans la zone de recherche [ ]

- [ ] `.deck-msg-bar` juste après `.deck-search` (decks A et B), masquée si `head` est `null`. Contient deux éléments, rien d'autre :
  - un bouton `.deck-msg-btn` : `▶︎ <titre tronqué> · 1:23 / 4:07` (cue / durée totale) ;
  - une pastille `.deck-msg-count` : `+2` si d'autres messages attendent, absente sinon.
- [ ] Clic sur le bouton → `claim` puis `loadDeckAtCue`. `409` → rafraîchir, micro-message « déjà prise ».
- [ ] Bouton `Passer` discret à droite (`.deck-msg-skip`) → `expire`. Soupape indispensable : sinon un message introuvable bloque la file.
- [ ] L'auteur ignore son propre message (`from.clientId`).
- [ ] CSS : trois classes, hauteur ≥ 32 px, titre tronqué par ellipse.

## 5. Envoi [ ]

- [ ] Bouton `📨` dans `.deck-local-row`, actif si une piste est chargée.
- [ ] Modale : titre, cue pré-rempli à `getCurrentTime()` (0 si < 3 s), slider `0 … durée` (pas 1 s), `−5s` / `+5s` / `Début`, valeur en `m:ss`, mention « arrivera en pause à 1:23 », `Envoyer` / `Annuler`.
- [ ] Source SC : `provider: 'soundcloud'` + `url`.

## 6. Réception en pause au cue [ ]

Point délicat : `onSearchSelect` force la lecture (`_pendingPlayRequested = true`).

- [ ] `loadDeckAtCue(deck, videoId, info, cueAt)` dans `app.js` : copie de `onSearchSelect` avec `cueVideoById(...)` et `state.pendingCue[deck] = { videoId, source, cueAt }`.
- [ ] Dans `onReady` / premier `canplay`, si la piste correspond encore → `seekTo(cueAt)` une fois, `pendingCue = null`. Jamais de `playVideo()`.
- [ ] Bandeau « Prêt à 1:23 — play » dans le deck, retiré au premier `playVideo`.
- [ ] Piste indisponible → `POST /api/msg/expire`, tête suivante active, erreur affichée par le deck.
- [ ] Source SC reçue en mode IFrame : refus explicite **sans** consommer (l'utilisateur change de mode ou passe).

## 7. Tests [ ]

Trois fichiers, tous enregistrés dans `tests/run-all.js` (sinon `npm test` ne les exécute jamais). `run-all.js` compte 20 entrées aujourd'hui → 23 après.

- [ ] `tests/test_messages.js` (store + routes, sans navigateur) :
  - FIFO : 3 ajouts → `head()` = #1 ; `claim` → #2 ; `claim` → #3 ; `claim` → `null`.
  - `claim` d'une non-tête → `409` ; seconde fenêtre → `409 { by }` ; même `clientId` → `ok`.
  - `expire` de la tête → tête suivante ; `expire` d'un id inconnu → 404 ; sur un `claimed` → 409.
  - `add` refuse `cueAt` non numérique, négatif ou `>= duration` (400) ; `track.id`/`provider` absents → 400.
  - Purge : 21e ajout éjecte le plus ancien ; `ttlMs` dépassé (horloge injectée) → message absent de `head()` et `list`.
  - Jetons : `POST /api/msg/claim|send|expire` sans `X-Local-Token` → 403 ; `GET /api/msg/events` sans `?t=` ou avec un mauvais jeton → 403.
- [ ] `tests/test_deck_messages.js` (client, stubs `EventSource` + DOM, sur le modèle de `tests/test_search_panel.js`) :
  - `start()` en `file://` → aucun `EventSource` créé, module inactif.
  - `onopen` déclenche un `GET /api/msg/list` de rattrapage.
  - événement `update` → `onChange(head, pending)` appelé avec les bonnes valeurs.
  - `send()` poste le bon corps et remonte l'erreur HTTP.
  - un message dont `from.clientId` est le sien n'est pas affiché.
- [ ] `tests/test_deck_cue.js` (le point risqué de la phase 5, sur le modèle de `tests/test_now_playing.js` avec un faux player) :
  - `loadDeckAtCue` appelle `cueVideoById` et jamais `loadVideoById` ni `playVideo`.
  - le `seekTo(cueAt)` est appliqué une seule fois au `canplay`/`onReady`, et `pendingCue` est remis à `null`.
  - un second `canplay` (même piste) ne rejoue pas le seek.
  - si la piste a changé entre-temps, `pendingCue` est ignoré et aucun seek n'est fait sur la nouvelle piste.
  - erreur de chargement → `POST /api/msg/expire` appelé une fois.
- [ ] `npm run check:syntax`, `npm test` (23/23), puis navigateur sur le serveur **déjà lancé** — jamais un serveur dédié : 2 onglets + téléphone, 3 envois, dépilage complet, bouton retiré partout, piste en pause au cue.
- [ ] Séquenceur : aucun test, aucun changement.

## 8. Documentation [ ]

- [ ] `CLAUDE.md` : une ligne sur `server/messages.js` + `js/deck-messages.js`.
- [ ] `README.fr.md` : usage en 3 phrases.

---

## Ordre et risque

| # | Phase | Risque |
|---|---|---|
| 1 | `server/messages.js` + routes | 🟢 |
| 2 | `tests/test_messages.js` + `tests/test_deck_cue.js` + enregistrement `run-all.js` | 🟢 |
| 3 | `js/deck-messages.js` (SSE) + `tests/test_deck_messages.js` | 🟢 |
| 4 | Bouton + compteur + CSS | 🟢 |
| 5 | Modale d'envoi | 🟢 |
| 6 | `loadDeckAtCue` + `pendingCue` | 🔴 `onReady`/`canplay`, mode, source |
| 7 | Vérification réelle | 🟡 |

## Hors v1

Comptes, historique, accusés de lecture, choix des destinataires, notifications système, prise hors tête, cue modifiable par le destinataire.

## Notes

- **FIFO assumée** : le plus ancien d'abord, on ne court-circuite pas la file. Un message impossible se passe avec `Passer`.
- **Pas de `since`** : après une reconnexion SSE, un `GET /api/msg/list` suffit — la file tient dans une réponse.
- **Pas d'audio dans le message**, juste une référence : chaque fenêtre résout la piste avec son propre backend.
- **`cueVideoById` + seek one-shot**, pas `pendingRestore` (qui sert à la reprise après bascule de mode).
