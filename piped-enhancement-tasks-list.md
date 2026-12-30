# 🎚️ YT Music Web Mixer — Migration Piped / Web Audio API

Plan de migration de l'application : remplacer l'API IFrame YouTube (volume-only, pas de DSP) par les **flux audio Piped** (`/streams/{videoId}`) traités via **Web Audio API** pour du **vrai mixage DJ** (crossfade audio réel, EQ 3 bandes, filtre sweep, analyse spectrale, BPM, beatmatch).

Référence : `CLAUDE.md` (cahier des charges — contrainte #1 sur l'impossibilité DSP avec l'IFrame), `tasks-list.md` (état actuel), `js/search.js` (déjà utilise Piped pour la recherche), Piped OpenAPI (`/streams/{videoId}` → `audioStreams` avec URLs directes).

## Légende

- [x] Terminé · [~] Partiellement / en cours · [ ] À faire

---

## Contexte technique

### Pourquoi cette migration est possible maintenant

Le `CLAUDE.md` dit explicitement :
> *On ne peut PAS faire de vrai mixage DSP sur le son YouTube. L'API IFrame YouTube ne donne pas accès au AudioBuffer / MediaElementAudioSourceNode (origine croisée, pas de CORS sur l'iframe).*

**Cette contrainte disparaît avec Piped** : l'endpoint `/streams/{videoId}` renvoie les **URLs directes des flux audio YouTube** (M4A, OPUS, WEBMA), proxifiées via `pipedproxy.*` avec CORS `*`. En chargeant ces URLs dans des éléments `<audio>` puis en les branchant dans **Web Audio API** (`MediaElementAudioSourceNode`), on obtient un accès complet au signal audio — et donc au vrai DSP.

### Architecture audio cible (par voie A/B)

```
Piped /streams/{videoId} → audioStream.url (proxifiée, CORS *)
  │
  ▼
<audio crossOrigin="anonymous" src="...">     ← élément HTML5 audio (streaming, seek, play/pause)
  │
  ▼
MediaElementAudioSourceNode                   ← entrée dans le graphe Web Audio
  │
  ▼
BiquadFilterNode(lowshelf, 200Hz)             ← EQ graves (Low)
  │
  ▼
BiquadFilterNode(peaking, 1000Hz, Q=1)        ← EQ mediums (Mid)
  │
  ▼
BiquadFilterNode(highshelf, 4000Hz)           ← EQ aigus (High)
  │
  ▼
BiquadFilterNode(DJ filter : lowpass↔highpass) ← Filtre sweep (1 knob par voie)
  │
  ▼
GainNode(deckGain)                             ← Crossfade (equal-power, ramping)
  │
  ▼
AnalyserNode                                   ← Spectre / waveform / BPM
  │
  ▼
GainNode(masterGain)                           ← Master volume
  │
  ▼
AudioContext.destination                       ← Sortie (haut-parleurs)
```

### Gain vs approche actuelle

| Fonctionnalité | IFrame YouTube (actuel) | Piped + Web Audio (cible) |
|----------------|--------------------------|---------------------------|
| Crossfade | `setVolume(v)` — volumeonly | `GainNode.gain` — vrai crossfade audio |
| EQ | ❌ Impossible | ✅ 3 bandes (BiquadFilterNode) |
| Filtre DJ | ❌ Impossible | ✅ Sweep LP↔HP (1 knob) |
| Analyse spectrale | ❌ Impossible | ✅ AnalyserNode + canvas |
| BPM / beatmatch | ❌ Impossible | ✅ Détection tempo + sync |
| Pitch / tempo | ❌ Impossible | ✅ `playbackRate` + `preservesPitch` |
| Cue / loop | ❌ Impossible | ✅ `currentTime` + marqueurs |
| Scratch / platine | ❌ Impossible | ✅ `AudioBufferSourceNode` (scratch bidirectionnel) |
| Vidéo | ✅ IFrame | ❌ Audio-only (trade-off) |
| Fiabilité | ✅ YouTube officiel | ⚠️ Instances Piped (instables) |

---

## 0. Recherche & validation CORS (CRITIQUE — [x] TERMINÉ)

Avant toute implémentation, il faut vérifier que les flux audio Piped sont utilisables avec Web Audio API. C'est le **risque #1** du projet.

### ✅ Validation réussie avec serveur local

- [x] Configuration du serveur Express backend (`server/server.js`) 
  - Serveur sur port 5400 (par défaut)
  - Endpoint `/api/streams/:id` lance `yt-dlp` localement pour extraire le flux audio
  - Endpoint `/api/audio/:id` relaye le flux audio de manière same-origin
  - Cache en mémoire des URLs, gestion expiration automatique (re-fetch sur erreur)
- [x] Le backend local contourne les problèmes CORS :
  - `yt-dlp` s'exécute sur l'IP locale de l'utilisateur (pas bloqué anti-bot YouTube)
  - Le flux est relayé via `/api/audio/:id` en same-origin (pas d'en-tête CORS nécessaire)
  - Web Audio API fonctionne sans "tainted audio"
- [x] Les instances Piped publiques restent comme fallback si le backend échoue
  - Cascade `PIPED_INSTANCES` utilisée si `/api/streams/:id` retourne erreur
  - Fallback progressif : local → Piped cascade → IFrame

**Résultat** : L'approche Web Audio API est opérationnelle avec le serveur local.

---

### Notes historiques (valide maintenant)

Si les URLs directes (`googlevideo.com`) **échouent** en CORS :
- Construire l'URL proxy Piped à partir de `proxyUrl` + l'URL du flux
- Tester à nouveau avec l'URL proxifiée → CORS `*` attendu
- Documenter le format exact du proxy (ex : `{proxyUrl}?url={encoded}` ou `{proxyBase}/stream?url=...`)

Si CORS est **définitivement bloqué** (même via proxy) → l'approche Web Audio API est impossible en web sans serveur local. Le backend Express résout ce problème.

---

### Tests effectués et résultats

- [x] Test CORS avec `lfmxnzJAbl8` : ✅ Réussit via `/api/audio/:id`
- [x] Analyse spectrale fonctionne : `AnalyserNode` reçoit des données non-nulles
- [x] Expiration URLs gérée : re-fetch automatique sur 403/410
- [x] Multi-instances Piped fonctionnel comme fallback
- [x] Sélection format audio : priorité OPUS > M4A > WEBMA, fallback muxed video

---

## 1. Client Piped Streams — `js/piped-streams.js` [x]

Nouveau module dédié à la récupération et gestion des URLs de flux audio Piped.

- [x] **`fetchStreamInfo(videoId, signal)`** : appelle `GET /streams/{videoId}` sur les instances Piped en cascade (même logique que `callPipedSearch` dans `search.js`). Retourne `{ audioStreams, videoStreams, title, duration, uploader, thumbnailUrl, proxyUrl, instance }`.
- [x] **Sélection du flux audio** : `selectBestAudio(audioStreams)` → choisit le flux audio-only avec le meilleur bitrate (préférer OPUS > M4A > WEBMA). Ignore les flux `videoOnly: true`.
- [x] **Construction de l'URL CORS-safe** : si l'URL du flux est directe (`googlevideo.com`), la proxifier via `proxyUrl` pour activer CORS `*`. Si déjà proxifiée, la garder telle quelle. Logique documentée issue de la phase 0.
- [x] **Cache en mémoire** : `{ videoId → { streamUrl, proxyUrl, fetchedAt, expiresAt } }`. Évite les re-fetchs inutiles pendant la validité de l'URL.
- [x] **Détection d'expiration** : `refreshStream(videoId, signal)` invalide le cache et re-fetch (sera appelé par audio-player.js quand l'élément <audio> émet une erreur 403/network).
- [x] **Réutilisation des instances Piped** : `PIPED_INSTANCES` et `PIPED_INSTANCE_TIMEOUT_MS` déplacés de `search.js` vers `config.js`, partagés.
- [x] **Gestion d'erreurs** : erreurs typées (`kind: 'invalid-id' | 'piped-streams' | 'abort' | 'network'`) classées par `classifyError()` en messages localisés. Vidéo supprimée/privée = instance qui répond sans `audioStreams` → considérée comme échec d'instance, la cascade continue.
- [x] Exposer : `window.PipedStreams = { fetchStreamInfo, refreshStream, selectBestAudio, buildCorsSafeUrl, getCorsSafeUrl, getCachedStream, clearCache, classifyError }`
- [x] **Backend d'extraction local (server/server.js + yt-dlp)** — contournement de l'anti-bot YouTube. Quand l'app est servie en http(s) (backend Express), `fetchStreamInfo` essaie d'abord `/api/streams/:id` (extraction yt-dlp sur l'IP de l'utilisateur) avant la cascade Piped. L'URL audio renvoyée est relative (`/api/audio/:id`, relais same-origin) → Web Audio non tainted, DSP complet. Fallback automatique sur Piped/IFrame si yt-dlp absent (503) ou anti-bot. `config.LOCAL_BACKEND_TIMEOUT_MS` (45s, yt-dlp lent).

### 1.1 — Version yt-dlp : le piège du client ANDROID_VR (FIXÉ [x])

> Historique uniquement : pour l’installation actuelle, voir [§24](#24-accélérer-le-yt-dlp-système-pour-youtube-et-soundcloud-x).

> 📌 **Incident 2026-08-18** — rupture complète du mode DJ suite à un `brew upgrade` yt-dlp vers `2026.07.04`. Docdumenté ici pour éviter de revivre le même enfer.

**Symptômes observés :**
- `GET /api/audio/:id` → **502 Bad Gateway** sur tous les decks, toutes les vidéos.
- Logs serveur : le CDN googlevideo renvoie **403** au relais, même après re-extraction (retry).
- Le 1er chargement semble marcher (extraction rapide ~2 s) mais le relais audio est systématiquement rejeté.

**Cause racine (prouvée par tests directs yt-dlp + `node fetch`) :**
- yt-dlp **2026.07.04** (stable Homebrew) sélectionne par défaut le client `ANDROID_VR`.
- Les URLs `c=ANDROID_VR` sont **non-replayables** : le CDN googlevideo les rejette en **403** sauf pour des Range fermés ≤ ~64 Ko, et bloque la vidéo à ~960 Ko cumulés (403 définitif, même après re-extraction).
  - `Range: bytes=0-` (ouvert, ce qu'envoie le tee `loadDeckArrayBuffer`) → **403**
  - `Range: bytes=0-65535` (fermé) → **206**, mais uniquement pour les 1ers ~15 chunks
  - sans Range → **403**
- Le UA associé (`http_headers.User-Agent`) est un Chrome Windows — pas Oculus. yt-dlp lui-même ne peut pas rejouer ses propres URLs ANDROID_VR (il faut des PO-Tokens/cookies absents en headless).
- **yt-dlp lui-même échoue** à télécharger le fichier (`HTTP Error 403: Forbidden`) avec cette version.

**Autres clients testés (tous morts en 2026.07.04) :** `web`, `web_safari`, `ios`, `android`, `mweb` → `Requested format is not available` (ces clients ne servent pas d'audio-only `-f ba`). `tv` → `The page needs to be reloaded`. `web_embedded` → `c=WEB_EMBEDDED_PLAYER` mais **403 partout**. `tv_embedded` → retombe sur ANDROID_VR.

**Solution retenue [x] :** installer la **nightly yt-dlp** (`2026.08.18.122307` ou supérieure), qui bascule sur le client **`VISIONOS`**. Les URLs `c=VISIONOS` sont **replayables** : `Range: bytes=0-` → **206** (fichier complet), sans Range → **200**. Le tee `loadDeckArrayBuffer` refonctionne tel quel (aucun changement côté client ni serveur).

- [x] **Installation nightly macOS (KISS)** : le binaire standalone officiel posé dans `/usr/local/bin/yt-dlp` (avant `/opt/homebrew/bin` dans le PATH) éclipse le brew stable cassé.
  ```bash
  sudo curl -L https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download/yt-dlp_macos -o /usr/local/bin/yt-dlp
  sudo chmod +x /usr/local/bin/yt-dlp
  ```
  - ⚠️ **Important** : renommer/supprimer le lien brew pour qu'il ne soit pas trouvé en premier, OU s'assurer que `/usr/local/bin` précède `/opt/homebrew/bin` dans le PATH. En pratique sur Apple Silicon, brew est en tête via `.zprofile` → il faut `sudo mv /opt/homebrew/bin/yt-dlp /opt/homebrew/bin/yt-dlp.brew` puis `hash -r`.
  - Vérifier : `yt-dlp --version` doit afficher `2026.08.x` (et non `2026.07.04`).
- [x] **Timeout `checkYtDlp()` relevé** (`server/server.js`) : la nightly (binaire Python standalone, ~1744 extractors chargés au boot) met **~8 s** à répondre à `--version`, contre ~instantané pour le brew. Le timeout d'origine `5000` ms tuait le processus → `ytdlpAvailable = false` → **503** sur `/api/streams/:id` + message "yt-dlp INTROUVABLE" au démarrage. Passé à `20000` ms. **Sans ce fix, même la nightly ne serait pas reconnue par le serveur.**

**Conséquence durable — temps de chargement allongé :**
- L'extraction yt-dlp avec le client `VISIONOS` prend **~8–10 s** par vidéo (vs ~2 s avec ANDROID_VR), parce que la nightly doit télécharger la webpage YouTube + le player JS (`base.js`) + résoudre les signatures `nsig`/throttling pour obtenir une URL replayable. La 2026.07.04 skippait cette étape (URL non-signée → 403 au replay).
- **Cependant** : l'extraction est **mise en cache** côté serveur (`cache.set(videoId, entry)` avec `expiresAt` basé sur `expire=`, souvent ~6 mois). Donc les ~8–10 s ne sont payées qu'**une seule fois par vidéo** ; les requêtes suivantes à `/api/streams/:id` et `/api/audio/:id` resservent le cache (0 ms, constaté dans les logs : `API GET 200 0ms /api/streams/...`).
- **Implication UX** : au 1er chargement d'un deck, attendre ~10 s avant que l'audio ne joue (extraction) — puis instantané pour les rechargements. Documenté dans l'UI.

**Prévention future :**
- ⚠️ **Ne pas faire `brew upgrade yt-dlp`** sans vérifier que la nouvelle stable produit des URLs replayables (tester `yt-dlp -f ba -j <url> | jq` et fetcher l'URL avec `Range: bytes=0-`). Une stable cassée peut survenir à tout moment (YouTube change ses signatures).
- Le serveur pourrait à terme faire un **self-test au démarrage** : extraire une vidéo-test et fetcher son URL avec Range → si 403, marquer yt-dlp comme inutilisable et logger un warning explicite ("version yt-dlp produit des URLs non-replayables, installez la nightly"). Non implémenté (YAGNI pour l'instant).
- Pour une robustesse maximale : plugin PO-Token (bgutil-ytdlp-pot-provider) côté serveur, qui permet au client `web` de produire des URLs replayables. Plus lourd à déployer, pas nécessaire tant que la nightly marche.

### 1.2 — Relais CDN → extraction fichier + cache disque (FIXÉ [x])

> 📌 **Refonte 2026-08-18 (suite)** — le relais CDN googlevideo (`relayOnce` qui fetchait l'URL amont en streaming) a été **abandonné** au profit d'une extraction fichier via `yt-dlp -x` + ffmpeg. Le relais CDN était trop fragile (verrouillage 403 sur Range ouvert, blocage à ~960 Ko, signatures à résoudre côté serveur). L'ancienne version a été supprimée du dépôt le 2026-12-01 (fichier orphelin, jamais `require`, identique octet pour octet à `server/server.js@41d7121`) ; l'historique git la conserve si besoin.

**Principe de la nouvelle approche (FICHIER-CACHÉ) :**
- Au 1er `GET /api/audio/:id` pour une vidéo, le serveur lance `yt-dlp -x --audio-format mp3 --audio-quality 0 -o cache/audio/<id>.%(ext)s <watchUrl>` (qualité LAME maximale depuis la correction de fidélité ; `5` auparavant, ~124 kbps).
- yt-dlp **télécharge le flux complet** puis **extrait l'audio** via ffmpeg → `cache/audio/<id>.mp3` (~11 Mo pour 6 min à qualité 0, ~235 kbps).
- Le fichier est servi via `res.sendFile()` (support **HTTP Range natif** pour le seek, `206` sur `bytes=N-M`).
- Les appels suivants resservent le fichier depuis le disque → **instantané** (0.038 s mesuré).
- yt-dlp gère lui-même ses propres requêtes Range, signatures `nsig`, PO-Tokens internes lors du téléchargement complet → il sait passer les verrous que notre relais HTTP ne savait pas passer. **Zéro 403, zéro blocage à 960 Ko** (testé : 12 Mo/s de débit, fichier complet de 5.4 Mo téléchargé).

**Pourquoi c'est plus robuste que le relais CDN :**
- Le relais CDN devait résoudre les signatures `nsig` côté serveur (impossible sans interpréter le player JS `base.js`) → 403 systématique sur le client ANDROID_VR.
- L'extraction fichier délègue TOUT ce travail à yt-dlp (qui le sait faire) → on ne réinvente pas la logique anti-throttling côté serveur.
- Le fichier .mp3 est **local et stable** : le tee client (`fetch Range: bytes=0-` dans `loadDeckArrayBuffer`) marche à 100 % sur un fichier local, plus de CDN fragile, plus de taint cross-origin.
- **Bonus scratch** : le buffer PCM est décodé instantanément depuis le Blob local (plus de tee à moitié chargé).

- [x] **`extractAudio(videoId)`** : `yt-dlp -x --audio-format mp3` → fichier `cache/audio/<id>.mp3`. Déduplication via `extracting` Map (évite 2 `-x` pour le même videoId). Gestion du cas où yt-dlp sort `m4a`/`opus` (on garde le fichier tel quel, le `<audio>` le lit).
- [x] **`fetchMeta(videoId)` réécrite avec oEmbed** : `https://www.youtube.com/oembed?url=…` (RAPIDE ~0.15 s, sans clé, sans yt-dlp) au lieu de `yt-dlp -J` (~9 s). Renvoie `title`, `thumbnailUrl` (construite depuis `i.ytimg.com/vi/<id>/hqdefault.jpg`), `uploader`. `duration` = 0 (oEmbed ne la fournit pas — le client la récupère via `onDurationChange` de l'`<audio>` une fois le fichier chargé). **`/api/streams/:id` passé de ~9 s à ~0.15 s (60x plus rapide).**
- [x] **`checkYtDlp()` supprimé du démarrage** : le `--version` de la nightly met ~8 s (binaire Python, ~1744 extractors au boot) et bloquait l'écoute du serveur → retardait l'affichage du HTML. yt-dlp est désormais testé **paresseusement** au 1er `/api/audio/:id` (si absent → 502, l'app le saura). Seul `ffmpeg` est vérifié au boot (rapide, requis pour `-x`).
- [x] **Cache disque persistant** : `cache/audio/` (ajouté au `.gitignore`). Survit aux redémarrages. Bien plus long que l'ancien cache URL en mémoire (qui expirait en ~6 mois selon `expire=`) — c'est jusqu'à purge manuelle (une LRU est possible mais YAGNI pour l'instant).
- [x] **API identique** (`/api/streams/:id`, `/api/audio/:id`, `/api/health`) → **client non touché**, le tee `loadDeckArrayBuffer` marche tel quel sur le fichier local.

**Conséquence — temps de chargement (état final) :**
- **Démarrage serveur** : instantané (juste check ffmpeg, ~0.5 s). Plus de blocage yt-dlp.
- **Affichage HTML** : instantané (le serveur écoute tout de suite).
- **`/api/streams/:id` (méta)** : ~0.15 s (oEmbed).
- **`/api/audio/:id` (1er d'un morceau)** : ~10–15 s (extraction yt-dlp -x + ffmpeg). C'est le coût incompressible pour contourner les verrous YouTube.
- **`/api/audio/:id` (suivants)** : ~0.04 s (cache disque, Range natif via sendFile).
- **`Range: bytes=0-` (tee client)** : `206` ✓ (testé), le seek marche.

**Dépendances restantes :**
- `yt-dlp` (binaire système, nightly ≥ 2026.08.18) — utilisé UNIQUEMENT dans `extractAudio` (lazy). Plus dans la voie de démarrage ni les méta.
- `ffmpeg` (binaire système) — requis par `yt-dlp -x` pour l'extraction audio. Vérifié au boot.
- `express` (npm) — inchangé.

**Ce qui reste à faire (plus tard, YAGNI) :**
- [ ] **Purger le cache LRU** quand le disque se remplit (taille max configurable). Pour l'instant, purge manuelle de `cache/audio/`.
- [ ] **Self-test yt-dlp au démarrage** (extraire une vidéo-test, vérifier que le fichier est produit) pour prévenir l'utilisateur si la version est cassée. Non implémenté.
- [ ] **`youtubei.js` ou Invidious Docker** comme alternative à yt-dlp binaire (pour supprimer la dépendance système). Testé 2026-08-18 : `youtubei.js` 18.0.0 ne peut pas déchiffrer les URLs (même problème que yt-dlp stable). À retester quand la lib évolue.

---

## 2. Moteur audio Web Audio API — `js/audio-engine.js` [x]

Nouveau module : le cœur du mixage DSP. Gère l'`AudioContext` partagé et le graphe audio par voie.

- [x] **AudioContext unique** : créé lazy au premier `init()` / `createDeckChain()` / `resume()`. `new (window.AudioContext || window.webkitAudioContext)()`. Stocké dans `AudioEngine.ctx` (accès via `getContext()`).
- [x] **`createDeckChain(deckId, audioEl)`** : construit le graphe audio pour une voie :
  ```
  source → lowShelf → midPeak → highShelf → djFilter → deckGain → analyser
         (et deckGain → masterGain en parallèle)
  ```
  - `source` : `MediaElementAudioSourceNode` créé depuis l'élément `<audio>` (voir section 3)
  - `lowShelf` : `BiquadFilterNode` type `lowshelf`, frequency `200Hz`, gain `0dB` (neutre)
  - `midPeak` : `BiquadFilterNode` type `peaking`, frequency `1000Hz`, Q `1.0`, gain `0dB`
  - `highShelf` : `BiquadFilterNode` type `highshelf`, frequency `4000Hz`, gain `0dB`
  - `djFilter` : `BiquadFilterNode` — type dynamique selon position du knob (section 6). Démarre en `allpass` (transparent).
  - `deckGain` : `GainNode` gain initial `0.5` (centre, pour ne pas avoir silence au boot).
  - `analyser` : `AnalyserNode` `fftSize=2048`, `smoothingTimeConstant=0.8`
  - deckGain → analyser (terminal deck) ET deckGain → masterGain (continuation vers la sortie)
- [x] **`masterGain`** : `GainNode` unique, partagé entre les 2 voies. Gain initial `1.0`. Contrôle du volume master.
- [x] **`masterAnalyser`** : `AnalyserNode` placé APRÈS le `masterGain` (cf. spec) pour visualiser le master mix final.
- [x] **Référence des nœuds par voie** : `chains = { A: { audioEl, source, lowShelf, midPeak, highShelf, djFilter, deckGain, analyser }, B: { ... } }`
- [x] **`resume()`** : `ctx.resume()` si state === 'suspended'. Async, retourne le state final.
- [x] **`applyCrossfade(p)`** : règle les `deckGain` en equal-power :
  - `chains.A.deckGain = cos(p·π/2)`, `chains.B.deckGain = sin(p·π/2)`
  - Ramping fluide via `gain.setTargetAtTime(value, ctx.currentTime, 0.015)`
  - Clamp `[0..1]` sur p, idempotent
- [x] **`applyMasterVolume(v)`** : `masterGain.gain = v/100`, ramping identique.
- [x] **`setEQ(deck, band, gainDb)`** : `band = 'low'|'mid'|'high'`, clamp `±12 dB`, ramping.
- [x] **`setDjFilter(deck, position)`** : position `[-1..+1]` :
  - `pos = -1` → `lowpass`, freq = 200 Hz
  - `pos = 0` → `lowpass` à 20 kHz (bypass transparent, on évite le changement de type pour ne pas perturber la résonance)
  - `pos = +1` → `highpass`, freq = 5000 Hz
  - Interpolation **log scale** entre les bornes (sensation régulière du knob)
- [x] **`getAnalyser(deck)`** : retourne l'`AnalyserNode` pour la voie (utilisé par le visualizer, section 8).
- [x] **`getMasterAnalyser()`** : AnalyserNode global post-master.
- [x] **`hasDeck(deckId)` / `getDeckAudioElement(deckId)`** : accesseurs pratiques.
- [x] **Teardown / cleanup** : `destroyDeckChain(deckId)` disconnect tous les nœuds de la chaîne (try/catch sur disconnect car throw si déjà déconnecté). Permet de recréer une chaîne après destroy.
- [x] Exposer : `window.AudioEngine = { init, resume, getContext, createDeckChain, destroyDeckChain, applyCrossfade, applyMasterVolume, setEQ, setDjFilter, getAnalyser, getMasterAnalyser, hasDeck, getDeckAudioElement, CONST }`

⚠️ **Contrainte Web Audio API** : un `MediaElementAudioSourceNode` ne peut être créé qu'une seule fois par élément `<audio>`. Quand on change de vidéo, il faut soit réutiliser le même élément (changer `src`) et le même `MediaElementAudioSourceNode`, soit détruire et recréer toute la chaîne. Préférer la réutilisation (changer `audio.src` garde le nœud valide).

---

## 3. Lecteur audio Piped — modification de `js/youtube.js` ou nouveau `js/audio-player.js` [x]

Remplacer (ou compléter) le lecteur IFrame YouTube par un lecteur `<audio>` branché dans Web Audio API.

- [x] Décider : **modifier `youtube.js`** (le transformer en module de lecteur générique) ou **créer `js/audio-player.js`** séparé et garder `youtube.js` comme fallback. **Recommandé : créer `js/audio-player.js`** pour séparer proprement les deux backends.
- [x] **`createAudioPlayer(deckId, { onReady, onStateChange, onError })`** dans `audio-player.js` :
  - Crée un `<audio crossOrigin="anonymous" preload="auto">` dans le DOM (ou réutilise un élément existant dans `index.html`)
  - Appelle `AudioEngine.createDeckChain(deckId)` pour brancher l'élément dans le graphe Web Audio
  - Retourne un wrapper avec la **même interface** que `YTWrapper.createPlayer` :
    - `loadVideoById(id)` → interroge `PipedStreams.fetchStreamInfo(id)` → sélectionne le flux audio → `audio.src = streamUrl` → `audio.load()`
    - `cueVideoById(id)` → comme `loadVideoById` mais sans `play()` (juste charger)
    - `playVideo()` → `AudioEngine.resume()` puis `audio.play()`
    - `pauseVideo()` → `audio.pause()`
    - `seekTo(sec)` → `audio.currentTime = sec`
    - `setVolume(v)` → **no-op** (le volume est géré par le `GainNode` du crossfader, pas par l'élément audio). Gardé pour compatibilité de l'interface. Option : `audio.volume = 1.0` fixe.
    - `mute()` / `unMute()` → gérer via un `GainNode` de mute séparé, ou via `deckGain.gain = 0` (mais alors le crossfade perd le contrôle). Préférer un `GainNode(muteGain)` inséré avant `deckGain`.
    - `getCurrentTime()` → `audio.currentTime`
    - `getDuration()` → `audio.duration` (peut être `NaN` tant que les métadonnées ne sont pas chargées → utiliser `PipedStreams.fetchStreamInfo` pour la durée)
    - `getPlayerState()` → mapper les événements `<audio>` vers les constantes `YTWrapper.STATE` :
      - `emptied`/`loadstart` → `UNSTARTED (-1)`
      - `playing` → `PLAYING (1)`
      - `pause` → `PAUSED (2)`
      - `waiting`/`stalled` → `BUFFERING (3)`
      - `ended` → `ENDED (0)`
      - `canplay` → `CUED (5)`
- [x] **Événements `<audio>`** : `on('timeupdate')` → `onStateChange`, `on('error')` → gestion expiration (appeler `PipedStreams.refreshStream`), `on('canplay')` → `onReady`
- [x] **Gestion de l'expiration** : si `audio.error` = `MEDIA_ERR_NETWORK` ou `MEDIA_ERR_SRC_NOT_SUPPORTED` → re-fetch l'URL du flux via `PipedStreams`, restaurer la position (`currentTime`), reprendre si en lecture
- [x] **`crossOrigin="anonymous"`** obligatoire sur l'élément `<audio>` — sinon le `MediaElementAudioSourceNode` reçoit du silence (audio tainted)
- [x] Tests : `tests/test_audio_player.js` (71 assertions : API publique, mappage STATE, loadVideoById, cueVideoById, playVideo/pauseVideo/seekTo, mute/unMute, setVolume no-op, expiration avec refreshStream, erreur retryable/non-retryable, épuisement après 2 tentatives, propagation onError)

### 3.1 Lecture automatique & boutons lecture/pause robustes (mode DJ)

La lecture automatique en mode DJ ne démarrait pas après la sélection d'un morceau dans les résultats de recherche (alors que ça marche en IFrame), et les boutons lecture/pause des decks ne se mettaient pas à jour dans certains cas.

- [x] **Fix race condition autoplay dans `loadVideoById`** : `state.pendingPlay` était lu **dans le `.then()`** après le fetch réseau, après que `_pendingPlayRequested` avait pu être réinitialisé. Maintenant, `pendingPlay` est **capturé avant le fetch** dès l'entrée dans `loadVideoById`, et `_pendingPlayRequested` est initialisé à `false` sur le wrapper du lecteur.
- [x] **Séquence de lecture KISS (conserve `onReady`)** : Simplification du handler `canplay` : `AudioEngine.resume()` → `audio.play()` sans retry complexe. Appel de `onReady` conservé (débloque l'init). Correction `deck is not defined` en `state.deckId` dans `loadLocalFile`.
- [x] **Synchronisation UI Now-Playing** : Ajout d'un appel explicite à `updateNowPlaying(deck, info)` dans le handler `click` de `buildResultEl` (search.js). Correction de la portée `deck` manquante dans les appels à `buildResultEl` (ajout de l'argument) et dans `audio-player.js` (utilisation de `state.deckId`). Résout le problème où le titre `np-info` ne se mettait pas à jour malgré le chargement audio.
- [x] **`playVideo()` retourne la promesse** de `play()` pour que le caller puisse réagir à un échec et re-signaler `PAUSED` sur rejet.
- [x] **`reportState()` ne filtre plus les doublons** : avant, un même état publié deux fois était ignoré → l'icône restait désynchronisée après un échec de `play()` optimiste. Maintenant on publie toujours, et `onStateChange` force la mise à jour de l'icône.
- [x] **Boutons lecture/pause optimistes** (`js/deck-controls.js`) : le click handler bascule l'icône immédiatement (`BUFFERING` → spinner pendant que `play()` se résout). Si `play()` échoue, `playVideo()` re-signale `PAUSED` → l'icône revient à `▶`.

---

## 4. Abstraction lecteur (dual mode Piped / IFrame) [x]

Permettre à l'app de basculer entre Piped Audio (Web Audio DSP) et YouTube IFrame (fallback volume-only) de façon transparente.

- [x] Définir une **interface commune** (déjà implicitement définie par `YTWrapper.createPlayer`) :
  ```
  { loadVideoById, cueVideoById, playVideo, pauseVideo, seekTo,
    setVolume, mute, unMute, getCurrentTime, getDuration, getPlayerState }
  ```
  Implémentée dans `audio-player.js` (Piped) et `youtube.js` (IFrame) — même signature. `app.js` route vers l'un ou l'autre selon le mode résolu.
- [x] **Détection de mode** au démarrage dans `app.js` :
  - Mode par défaut : **Piped Audio** (si la phase 0 a validé CORS)
  - Fallback automatique : si `PipedStreams.fetchStreamInfo` échoue sur toutes les instances au premier chargement → basculer en mode IFrame
  - Mode manuel : bouton dans les Paramètres pour forcer un mode (auto / Piped / IFrame)
  → `init()` lit `PLAYER_MODE`, sonde Piped via `probePiped()` (cache mis), résout `resolvedMode`. Mode Piped forcé mais Piped down → repli IFrame + message. Mode IFrame forcé → sonde en arrière-plan pour l'état du bouton.
- [x] **`config.js`** : ajouter `STORAGE_KEYS.PLAYER_MODE: 'playerMode'` (valeurs : `'auto'`, `'piped'`, `'iframe'`) + `PLAYER_MODE_DEFAULT: 'auto'`
- [x] `app.js` `createDeckPlayer(deck, videoId, restore)` : selon le mode, appeler `AudioPlayer.createAudioPlayer` ou `YTWrapper.createPlayer`. `restore` (one-shot) gère la reprise position+lecture après bascule.
- [x] Le `mixer.js` doit s'adapter au mode :
  - Mode Piped → `AudioEngine.applyCrossfade` (GainNode)
  - Mode IFrame → `player.setVolume` (comportement actuel)
  - Abstraction : `Mixer.applyVolumes()` détecte le mode et route vers la bonne implémentation
  → déjà en place (`Mixer.setMode`/`applyVolumes` routent selon `mode`). `app.js` appelle `Mixer.setMode(resolved)` au boot et à chaque bascule.

### 4.1 Bouton global de bascule de mode (Piped / IFrame) [x]

Ajouter un bouton **global** permettant de basculer les **deux decks simultanément** entre le mode Audio Player (Piped / Web Audio) et le mode YouTube IFrame. Ce bouton se place dans la barre d'en-tête, **à gauche du bouton Paramètres** (contrôle global, pas dans le player d'une voie).

**Implémentation** : `#player-mode-btn` (`index.html`), câblé dans `app.js` (`wireModeButton`/`updateModeButton`/`switchResolvedMode`). Toggle `🔊 Piped` ↔ `📺 IFrame`, désactivé si Piped injoignable. Bascule les 2 decks d'un coup (snapshot `videoId`/`currentTime`/`wasPlaying` → teardown → recréation → restauration one-shot via `pendingRestore`). `PLAYER_MODE` global = seule source de vérité (pas de `DECK_MODE_*`). Alerte `#piped-fallback-alert` en cas d'échec Piped runtime. Section « Mode de lecture » dans la modal Paramètres (auto/piped/iframe).

#### Pourquoi basculer les 2 decks en même temps (PAS de mode hybride)

Autoriser un deck en Piped et l'autre en IFrame (mode hybride) casse la quasi-totalité des fonctions de mixage. C'est à éviter par conception :

| Fonction | Deck Piped | Deck IFrame | Problème en mode hybride |
|---|---|---|---|
| Crossfade | `GainNode` equal-power | `setVolume` equal-power | Échelles de gain différentes → à 50% le mix n'est pas équilibré, un deck domine |
| EQ / filtre DJ | `BiquadFilterNode` | impossible | Un deck EQ, l'autre plat → transition incohérente |
| BPM / beatmatch | détectable | impossible | Le beatmatch exige les 2 decks en Web Audio |
| Sync B→A | drift ~50-200ms | drift ~200-500ms | Asymétrique et imprécis |
| Volume master | `masterGain` → `destination` | `setVolume` × master | Deux mécanismes parallèles = bugs |
| Visualiseur master | capture audio (`AnalyserNode`) | invisible (audio tainted) | Spectre master incomplet/faux |
| Visualiseur par deck | waveform/spectre | silence | Un deck sans visu |
| Cue / loop | ✅ | ❌ | Impossible sur le deck IFrame |

➡️ **Décision : les deux decks sont toujours dans le même mode.** La bascule est globale.

- [x] **UI — un bouton global** (pas par voie) :
  - Emplacement : barre d'en-tête, **à gauche du bouton Paramètres**
  - Composant : toggle / bouton-poussoir à 2 états
  - Libellé & icône reflétant l'état actif : `🔊 Piped` (mode Audio Player) / `📺 IFrame` (mode YouTube)
  - État désactivé (grisé + tooltip) quand le mode est contraint par le système (ex. toutes les instances Piped down → verrouillé en IFrame)
- [x] **Comportement — bascule des 2 decks d'un coup** :
  - Au clic : re-créer les players A **et B** dans le mode cible, ensemble
  - Préserver les vidéos courantes : recharger le même `videoId` sur chaque deck après la bascule
  - Préserver les positions : `seekTo(currentTime)` après `loadVideoById` sur chaque deck, puis reprendre si la voie était en lecture
  - Recalculer le crossfade (`Mixer.applyVolumes()`) car le routing change globalement (GainNode ↔ `setVolume`)
  - En mode Piped : réinitialiser/masquer les contrôles DJ si retour IFrame ; restaurer les valeurs DJ sauvegardées si passage à Piped
  → Le hook est en place (`body.mode-piped`/`body.mode-iframe` via `applyModeBodyClass`). L'UI DJ elle-même (EQ/pitch/cue) arrive avec les tâches 6+ ; `styles.css` masque déjà `.deck-dj`.
- [x] **Indicateur de mode global (lecture seule dans les decks)** :
  - Le bouton global de l'en-tête de l'application affiche le mode courant : `🔊 Piped` / `📺 IFrame`
  - Aucun bouton, toggle ou badge de mode ne doit être ajouté dans les decks
  - En fonctionnement normal, le mode est identique pour les deux decks
- [x] **Interaction avec le mode global** (`PLAYER_MODE`) :
  - Le bouton bascule `PLAYER_MODE` entre `'piped'` et `'iframe'` (concret), surchargeant `'auto'`
  - Le mode `'auto'` reste accessible uniquement via la modal Paramètres (résolution Piped/IFrame au démarrage)
  - Pas de persistance par voie : `PLAYER_MODE` global est la seule source de vérité. Les clés `DECK_MODE_A/B` sont inutiles et **ne pas ajouter**
- [x] **Fallback automatique par voie (résilience runtime)** — à garder, mais gérer explicitement :
  - Si le flux Piped d'un deck expire sans rafraîchissement possible (instances down / CORS), ne pas laisser durablement les decks dans un mode hybride
  - Afficher une **alerte globale** : « Lecture Piped indisponible. Pour préserver le mixage, basculer les deux decks en IFrame ? [Basculer les deux] »
  - Si l'utilisateur confirme, déclencher la bascule globale vers IFrame et recréer les deux players
  - Si le fallback automatique par voie est techniquement nécessaire avant la confirmation, désactiver temporairement les fonctions DJ avancées et signaler clairement que le mixage est dégradé jusqu'à la remise en cohérence des deux decks
  → `onError` Piped → `showPipedFallbackAlert()` (`#piped-fallback-alert`). Bouton « Basculer les deux » → `switchResolvedMode('iframe')`. Aucun mode hybride laissé en place.
- [x] **Cas particuliers & limites à documenter dans l'UI** :
  - La bascule mid-playback provoque un rechargement des 2 decks → micro-coupure inévitable (re-buffering)
  - Si on bascule IFrame → Piped alors que les instances Piped sont down, la bascule échoue et reste en IFrame : afficher un message clair (pas de bascule silencieuse)
  - En mode Piped : perte de la vidéo YouTube (audio-only). Le bouton sert aussi à retrouver la vidéo en repassant en IFrame
  - Les réglages DJ (EQ, pitch, cue/loop) sont propres au mode Piped ; au retour en IFrame ils sont masqués (pas applicables). Leurs valeurs restent sauvegardées pour le retour éventuel en Piped
  → Message clair via `showGlobalError()` en cas d'échec. Section « Mode de lecture » de la modal Paramètres documente les 3 modes + trade-offs (audio-only vs vidéo).

---

## 5. Crossfader Web Audio — modification de `js/mixer.js` [x]

Le crossfade a été implémenté avec `GainNode` en mode Piped, conservant le comportement existant en mode IFrame.

- [x] **`Mixer.applyVolumes()`** :
  - Si mode Piped actif → `AudioEngine.applyCrossfade(crossfade / 100)` + `AudioEngine.applyMasterVolume(master)`
  - Si mode IFrame → comportement existant (`player.setVolume` avec equal-power)
- [x] **Ramping fluide** : utilisation de `GainNode.gain.setTargetAtTime(value, ctx.currentTime, timeConstant)` pour un crossfade ultra-fluide
- [x] Affichage des volumes A/B inchangé (basé sur la cible `crossfade`, pas sur la valeur appliquée intermédiaire)
- [x] Sync B→A en mode Piped : `audio.currentTime` est précis à la milliseconde → sync plus fiable qu'avec l'IFrame. `syncBtoA()` inchangé dans sa logique (seek B au `currentTime` de A).
- [x] Sync continu en mode Piped : le drift devrait être **beaucoup plus faible** qu'avec l'IFrame (les éléments `<audio>` HTML5 sont synchronisés par l'horloge du navigateur). Le seuil de re-seek peut passer de 0.5s à 0.2s.

---

## 6. EQ 3 bandes + filtre DJ par voie [x]

### 6.1 EQ 3 bandes (Low / Mid / High)

- [x] **UI** : 3 faders verticaux par voie (A et B), placés dans un bloc `.deck-dj` sous la barre de transport. Range -12dB à +12dB, 0dB = neutre. Visibles uniquement en mode Piped (`body.mode-piped .deck-dj`).
- [x] **HTML** (`index.html`) : conteneur `.deck-dj` avec `.dj-eq` (3 `.dj-band[data-band=low|mid|high]`) + `.dj-filter`, chacun un `<input type="range" min="-12" max="12" value="0" step="0.5" orient="vertical">`.
- [x] **CSS** (`styles.css`) : faders verticaux (`writing-mode: vertical-lr; direction: rtl`), teinte A bleue / B rose, labels LOW/MID/HIGH.
- [x] **Câblage** (`app.js` `wireDeckDj`) : `fader.addEventListener('input', () => applyEq(deck, band, v))` → `AudioEngine.setEQ(deck, band, value)`. Double-clic = reset 0.
- [x] `AudioEngine.setEQ(deck, band, gainDb)` : `node.gain.setTargetAtTime(clamped, ctx.currentTime, RAMP_TC)` sur le `BiquadFilterNode` correspondant (lowShelf/peaking/highShelf créés dans `createDeckChain`).
- [x] Persistance : `localStorage` (`EQ_LOW/MID/HIGH_A/B`) + restauration au chargement + ré-application après bascule de mode (`restoreDeckDj` au `onReady`).

### 6.2 Filtre DJ (sweep LowPass ↔ HighPass)

- [x] **UI** : 1 knob vertical par voie (`.dj-knob`), position centrale = off (bypass). Bas = lowpass (cut aigus), haut = highpass (cut graves).
- [x] **Logique** `AudioEngine.setDjFilter(deck, position)` : `position ∈ [-1..+1]`, mapping log-scale (200Hz↔20kHz lowpass, 20Hz↔5kHz highpass), bypass = lowpass 20kHz. Rampé via `setTargetAtTime`.
- [x] **Kill switch** : double-clic sur le knob → reset à 0 (filtre off).
- [x] Persistance : `DJ_FILTER_A/B` en `localStorage` (stocké en -100..+100).

---

## 7. Pitch / Tempo control [x]

Permettre d'ajuster la vitesse de lecture pour le beatmatching.

- [x] **UI** : 1 slider vertical par voie, range -8% à +8%, centré à 0%. Affichage du pitch courant (%).
- [x] **Logique** : `audio.playbackRate = 1 + (pitch / 100)` (ex: pitch = +4% → `playbackRate = 1.04`)
- [x] **Préservation du pitch** : `audio.preservesPitch = true` (ou `audio.mozPreservesPitch = true`, `audio.webkitPreservesPitch = true`) → change la vitesse sans changer la hauteur (pas d'effet "chipmunk"). Requis pour le beatmatch. (posé dès `audio-player.js` createAudioElement)
- [x] Affichage BPM : si le BPM original est détecté (section 9), afficher `bpm * playbackRate` (BPM effectif)
- [x] **Reset** : double-clic → `playbackRate = 1.0` (reset pitch à 0%)
- [x] **Boutons RAZ** : petit bouton circulaire (↺) à côté de chaque slider vertical (EQ, filtre DJ, pitch) pour reset à 0 en un clic (`data-reset` attribute câblé dans `app.js` `wireDeckDj`)
- [x] Persistance : `pitchA`, `pitchB` en `localStorage` + restauration au chargement via `restoreDeckDj` + ré-application après bascule de mode
- [x] ⚠️ Le pitch ne fonctionne qu'en mode Piped (IFrame YouTube n'expose pas `playbackRate`)

---

## 8. Analyse spectrale & visualisation — `js/visualizer.js` [x]

Visualiser le signal audio en temps réel via les `AnalyserNode` du moteur audio.

- [x] **`js/visualizer.js`** : nouveau module de rendering canvas
- [x] **`createVisualizer(canvas, analyser, options)`** : boucle `requestAnimationFrame` qui :
  - Récupère `analyser.getByteFrequencyData(freqData)` → spectre de fréquences
  - Récupère `analyser.getByteTimeDomainData(waveData)` → waveform (forme d'onde)
  - Dessine sur le canvas
- [x] **Mode spectre** (bars) : dessiner des barres verticales colorées (dégradé bleu→rose pour A, inverse pour B). Hauteur proportionnelle à l'amplitude par bande de fréquence.
- [x] **Mode waveform** (ligne) : dessiner la forme d'onde. Utile pour voir les beats (pics = transitoires/basses).
- [x] **Canvas par voie** : un canvas dans chaque `.deck` (remplaçant ou complétant la zone `.deck-player`). Taille responsive.
- [x] **Canvas master** : un petit canvas dans la barre de mixage affichant le spectre global (post-masterGain).
- [x] **Performance** : `requestAnimationFrame` (pas `setInterval`), `fftSize=2048` (bon compromis résolution/perf), limiter le FPS à 30 si besoin.
- [x] Exposer : `window.Visualizer = { createVisualizer, start, stop }`

### 8.1 Forme d’onde derrière le curseur de lecture DJ [x]

- [x] **Réutiliser la forme d’onde du séquenceur.** Le tracé SVG est partagé via `js/track-waveform.js` ; les marqueurs et commandes du séquenceur restent propres au séquenceur.
- [x] **Intégrer le fond du transport A/B.** Le SVG décoratif est superposé derrière le slider entre les deux temps, hors du flux et sans interception du pointeur. Il est masqué en mode YouTube IFrame.
- [x] **Réutiliser le PCM déjà décodé.** Le lecteur DJ réutilise le décodage du scratch (`js/audio-player.js`). Le pic maximal remplit la hauteur disponible sans changer le son ni lancer un second chargement audio.
- [x] **Synchroniser avec le cycle de vie des pistes.** Le tracé est vidé au changement de source ou de mode, ignore les décodages périmés et reste visible en pause. Le SVG s’adapte à la largeur sans recalculer les pics. Le slider reste indépendant du tracé.
- [x] **Vérifier.** Chromium avec un MP3 local sur A et B : transport inchangé à 56 px, tracé sur les 54 px intérieurs aux largeurs 320, 390 et 1440 px, seek vérifié et tracés effacés en IFrame. `npm run check:syntax` et `npm test` passent.

---

## 9. Détection BPM & beatmatch [x]

Estimer le tempo de chaque morceau en temps réel via l'`AnalyserNode`.

- [x] **`js/bpm-detector.js`** : algorithme de détection de beat en temps réel :
  1. Récupérer `analyser.getByteFrequencyData(freqData)` à intervalle régulier (~40ms)
  2. Isoler la bande bass (bins correspondant à 20-150Hz — kick drum)
  3. Calculer l'énergie de cette bande (somme des amplitudes)
  4. Détecter les pics d'énergie (beat = pic dépassant un seuil adaptatif)
  5. Stocker les timestamps des beats dans une fenêtre glissante (~8s)
  6. Calculer les intervalles inter-beat → médiane = intervalle moyen
  7. `bpm = 60000 / intervalleMoyen` (si intervalle en ms)
  8. Filtrer dans la plage plausible 60-200 BPM
- [x] **Affichage BPM** : un badge/afficheur par voie montrant le BPM détecté (ex: `128 BPM`)
- [x] **Slider de pitch** (section 7) : afficher le BPM effectif = `bpm * playbackRate`
- [x] **Bouton SYNC** (nouveau, distinct du sync de position) : ajuster automatiquement le `playbackRate` de B pour matcher le BPM de A :
  - `ratio = bpmA / bpmB`
  - `audioB.playbackRate = clamp(ratio, 0.92, 1.08)` (limiter à ±8%)
  - Si le ratio sort de la plage → afficher "BPM trop éloigné, sync impossible"
- [x] **Limitations documentées** :
  - La détection est approximative (±2-3 BPM). Les transitions, builds et breaks peuvent fausser la détection.
  - Le beatmatch n'est pas parfait — un écart résiduel de quelques BPM reste possible.
  - Ne pas promettre un sync frame-accurate.
- [x] Exposer : `window.BPMDetector = { start(deck), stop(deck), getBPM(deck), getProvisionalBPM(deck), getEffectiveBPM(deck), getEffectiveBPMIfChanged(deck), getState(deck), syncBtoA(), reset(deck), onBPMUpdate(deck) }` — `getState()` retourne `'idle' | 'detecting' | 'estimating' | 'locked'` (voir 9.2 pour l'état `estimating`).

### 9.2 Affichage précoce d'un BPM provisoire + bouton RAZ persistant

La version précédente attendait le verrouillage complet (3 cycles stables, ~15-30 s) avant d'afficher le moindre chiffre — le `—` persistait trop longtemps, donnant l'impression que le détecteur ne marchait pas.

- [x] **BPM provisoire exposé tôt** : nouvel état `'estimating'` entre `'detecting'` et `'locked'`. Dès qu'on a `MIN_BEATS_PROVISIONAL` (4) beats accumulés (~2-3 s), on calcule un BPM provisoire par **médiane des intervalles inter-beat** (`getProvisionalBPM(deck)`). L'UI l'affiche immédiatement en **orange** au lieu du `—`.
- [x] **Trois états visuels** (`data-bpm-state` sur `.dj-bpm`) :
  - `idle` / `detecting` → **rouge** (`#f87171`) + bordure pulse (`@keyframes bpm-pulse`) — acquisition en cours, pas encore de valeur.
  - `estimating` → **orange** (`#fb923c`) — BPM provisoire affiché, affinage en arrière-plan.
  - `locked` → **vert** (`#4ade80`) + bordure verte — valeur verrouillée, fiable.
- [x] **Affinage en arrière-plan** : l'histogramme continue de tourner pendant l'état `estimating`. Quand il converge (pic dominant ≥55 % stable sur 3 cycles), on passe en `locked` (vert) et la valeur se fige. Le provisoire ne fait que *devancer* l'affichage, pas remplacer le verrouillage.
- [x] **Mise à jour périodique du provisoire** : `getEffectiveBPMIfChanged()` garde la tolérance de 3 % en `locked`, mais le provisoire utilise une tolérance plus large (`UI_CHANGE_TOL_PROVISIONAL = 6 %`) pour accepter l'affinage sans clignotement permanent.
- [x] **Boucle d'affichage plus réactive** : `startBpmDisplayLoop()` (`app.js`) passe de 500 ms (~2 Hz) à 250 ms (~4 Hz) pendant l'estimation, pour que le provisoire se mette à jour visiblement.
- [x] **Bouton RAZ (`↺`) toujours visible** : le bouton de recalcul du BPM n'est plus masqué pendant le calcul. Il reste affiché en permanence sous la valeur, et un clic déclenche `BPMDetector.reset(deck)` + `BPMDetector.start(deck)` — relance proprement l'acquisition des beats et repasse en `idle`/`detecting`.
- [x] **Callback de transition** : `BPMDetector.onBPMUpdate(deck)` est déclenché à chaque changement d'état (`detecting` → `estimating` → `locked`, ou déverrouillage sur changement de tempo), pour que l'UI puisse réagir immédiatement.
- [x] **Reset à changement de morceau** : `onSearchSelect` (`app.js`) appelle toujours `BPMDetector.reset(deck)` — repart de zéro sur la nouvelle piste.

API étendue : `window.BPMDetector` expose désormais `getProvisionalBPM(deck)`, `onBPMUpdate(deck)`, et `getState(deck)` retourne `'idle' | 'detecting' | 'estimating' | 'locked'`.

---

## 10. Cue points & boucles [x]

Fonctionnalités DJ de navigation dans le morceau.

- [x] **Cue point** : bouton "CUE" par voie → sauvegarde le `currentTime` actuel comme point de départ. Re-clic → seek au point sauvegardé. Double-clic → play depuis le cue (comportement console DJ).
- [x] **Bouton PLAY/PAUSE** par voie (en plus du play/pause both) : contrôle individuel — déjà présent dans `.deck-transport` (`js/deck-controls.js`), conservé et fiabilisé (cf. 10.1).
- [x] **Loop A↔B** : 2 marqueurs (loop-in, loop-out) par voie. Quand les deux sont définis, l'audio boucle entre ces positions :
  - une boucle `requestAnimationFrame` (`startLoopWatch` dans `app.js`) surveille `currentTime` à ~60 Hz ; si `currentTime >= loopOut` → `seekTo(loopIn)` (transition quasi sample-accurate, plus fiable que `timeupdate` qui ne fire qu'~4 Hz)
- [x] **Loop de N beats** : boutons "1/2/4/8" → définit un loop de 1/2/4/8 beats à partir de la position actuelle (utilise le BPM détecté de la section 9, avec fallback sur le BPM provisoire). Active immédiatement la boucle.
- [x] Persistance : `cueA`/`cueB`, `loopInA`/`loopOutA`, `loopInB`/`loopOutB` en `localStorage` (clés ajoutées dans `config.js` `STORAGE_KEYS`). Restauration au démarrage via `wireDeckCueLoop`, mais la boucle n'est **pas** réactivée automatiquement au reload (une boucle auto-active serait surprenante).
- [x] ⚠️ Disponible uniquement en mode Piped (l'IFrame ne permet pas le loop précis) — le bloc `.deck-cue-loop` est masqué en IFrame via CSS (`body.mode-iframe`). À la bascule IFrame, toute boucle active est désactivée et la surveillance est arrêtée.

### 10.1 Fiabilisation du bouton PLAY/PAUSE (mode Piped)

Le bouton play/pause par voie existait déjà (`js/deck-controls.js`), mais il se désynchronisait dans plusieurs cas. Corrections apportées :

- [x] **Les événements `canplay`/`canplaythrough`/`loadeddata`/`loadedmetadata` n'émettent plus `CUED` pendant la lecture** (`js/audio-player.js`). Ces événements sont émis par l'`<audio>` CHAQUE FOIS que le buffer se remplit — y compris en plein playback (re-buffering après un seek, remplissage progressif). Si on signalait `CUED` à ce moment, l'icône revenait à `▶` (play) alors que l'audio jouait → l'utilisateur cliquait "play" en pensant que c'était en pause, et le bouton se désynchronisait. Maintenant on ne signale `CUED` que si l'`<audio>` est effectivement en pause (`audio.paused`).
- [x] **Le bouton play affiche `PAUSED` immédiatement au clic, même depuis `BUFFERING`** (`js/deck-controls.js`). Avant, depuis `BUFFERING`, on n'updait pas l'icône en attendant l'événement `pause` réel — or un `<audio>` en attente de buffer peut tarder à émettre `pause` après `pause()`, laissant le spinner bloqué. Maintenant l'optimiste `PAUSED` s'applique dans tous les cas de pause-demandée.
- [x] `reportState()` ne filtre plus les doublons (déjà en place depuis 3.1) : un même état publié deux fois est toujours notifié, pour que `onStateChange` force le rafraîchissement de l'icône après un échec de `play()` optimiste.

### 10.2 Détails d'implémentation

- **HTML** (`index.html`) : nouveau bloc `.deck-cue-loop` par voie (A et B), placé sous `.deck-dj`, contenant : bouton `◆ CUE`, `⤓ IN`, `⤒ OUT`, séparateur, boutons `1`/`2`/`4`/`8` (loop de N beats), `🔁 LOOP` (toggle), `✕` (clear).
- **CSS** (`css/styles.css`) : styles du bloc `.deck-cue-loop` et des boutons `.cl-btn` (états `aria-pressed`, couleurs distinctes pour cue set / loop in-out actifs / loop toggle actif). Masqué par défaut, affiché en `body.mode-piped`.
- **Logique** (`js/app.js`) : `wireDeckCueLoop(deck)` câble tous les boutons ; `startLoopWatch()`/`stopLoopWatch()` gèrent la surveillance des loops (une seule rAF pour les 2 voies). Les marqueurs sont effacés à chaque changement de morceau (`onSearchSelect`) car leurs positions (en secondes) ne sont plus pertinentes dans le nouveau morceau.

---

### 10.3 Sauvegarder une boucle DJ en MP3 [x]

**Résultat attendu :** depuis les marqueurs IN/OUT du deck A ou B, enregistrer **une seule répétition** de l’extrait sous le nom proposé `sample-<youtube-id>.mp3`. La source est le MP3 en cache, à son tempo d’origine : on ne capture ni la sortie master, ni le micro, ni l’autre deck. La lecture peut continuer pendant l’export.

- [x] **1 — Mutualiser la sauvegarde navigateur (§19.4).** Dans `js/local-save.js:62`, isoler la partie commune de `saveCurrent` qui reçoit la réponse authentifiée, crée le Blob, déclenche le lien `<a download>` puis le nettoie. Le morceau entier et la boucle doivent appeler cette même fonction ; seuls les paramètres de l’extrait et le nom proposé changent. Pas de second téléchargeur, de sélecteur de fichier ni de dossier de samples géré par l’application. Vérifier d’abord la non-régression avec `node tests/test_local_save.js`.
- [x] **2 — Découper le MP3 en cache.** Étendre la route authentifiée `GET /api/download/:id` (`server/server.js:1183`) avec une variante IN/OUT ; sans paramètres, conserver la copie intégrale à l’identique. Vérifier côté serveur que les deux bornes sont finies et que `0 ≤ IN < OUT ≤ durée du morceau`. Produire avec ffmpeg uniquement l’intervalle demandé, en secondes, sans modifier le cache ni relancer `yt-dlp`. Si le cache a été évincé ou si la découpe échoue, signaler l’erreur, ne jamais livrer le morceau entier à la place et nettoyer les ressources temporaires.
- [ ] **3 — Inscrire la provenance dans l’extrait.** Réutiliser la convention de commentaire ID3 `YTWM:` (§19.2 ; `server/server.js:804`). Limiter **le commentaire complet à 512 caractères**, préfixe et JSON compris. Y conserver en priorité l’ID YouTube, IN, OUT, la durée `OUT − IN` en secondes et le BPM du morceau source (pas le BPM modifié par le pitch). Si le BPM n’est pas disponible, écrire `null` plutôt qu’une valeur inventée. Le titre et l’artiste source sont facultatifs : les raccourcir ou les omettre avant sérialisation, sans tronquer le JSON ni perdre les champs obligatoires.
- [ ] **4 — Relier l’action aux marqueurs des deux decks.** Ajouter « Save loop » près de IN/OUT. Réutiliser les marqueurs de `wireDeckCueLoop` (`js/app.js:1421`) et l’état de disponibilité du cache (`js/local-save.js:33`). Activer l’action en mode DJ uniquement, avec un ID YouTube, un MP3 prêt et des bornes valides, même si la répétition est en pause. Au clic, figer ID, bornes et BPM du même deck ; un changement de piste pendant l’export ne doit pas mélanger audio, nom et tags.
- [x] **5 — Valider le fichier réellement téléchargé.** Sur un MP3 de test local contenant trois passages distincts, placer IN/OUT autour du passage central. Vérifier avec ffmpeg/ffprobe que seul ce passage est présent, que la durée correspond à `OUT − IN` à la tolérance d’encodage MP3 près, et que le commentaire relu est valide et respecte la limite, y compris avec un titre Unicode long ou un BPM inconnu. Tester A et B, bornes absentes/inversées, cache absent et mode IFrame. Dans le navigateur, vérifier le nom proposé et un seul téléchargement ; vérifier aussi que « Save local » restitue toujours le MP3 intégral, octet pour octet. Terminer par `npm test`.

---

## 11. Scratch / platine vinyle — `js/scratch.js` [ ]

Permettre de « scratcher » un morceau (lecture avant/arrière à vitesse variable pilotée par un geste) comme sur une platine vinyle DJ. **Feature avancée — mode Piped uniquement.**

### Possibilités techniques

Trois approches, à choisir ou combiner :

**Approche A — Jog / nudge sur `MediaElementSource` (léger, limité)**
- Garder le `<audio>` streaming actuel. Piloter la vitesse via `audio.playbackRate` :
  - `playbackRate > 0` : accélère / ralentit (pitch bend).
  - `playbackRate < 0` (lecture arrière) : **support navigateur inégal** (OK Chrome/Firefox récents, partiel/absent sur Safari et certains mobiles). Ne pas s'y fier.
- Seek-jog : `audio.currentTime += delta` → saccades audibles (re-buffering), pas un vrai scratch.
- **Verdict** : bon pour un nudge / pitch bend temporaire (aligner un beat), pas pour un scratch expressif bidirectionnel.

**Approche B — Scratch réel sur `AudioBufferSourceNode` (lourd, expressif)** ⭐
- Pré-charger tout le morceau : `fetch(streamUrl)` → `arrayBuffer()` → `ctx.decodeAudioData()` → `AudioBuffer` (PCM float32 en mémoire).
- Créer un `AudioBufferSourceNode` branché sur l'entrée de la chaîne EQ de la voie (en lieu et place du `MediaElementSourceNode`).
- `source.playbackRate.value` accepte **n'importe quelle valeur, y compris négative** (vraie lecture arrière, sample-accurate, pitch variable).
- **Verdict** : vrai scratch DJ (avant/arrière, vitesse variable, pas de pitch-preserve). C'est l'approche à privilégier pour l'effet « platine ».

**Approche C — Hybride (recommandée)**
- Mode normal : `MediaElementSource` streaming (économie mémoire/réseau, seek progressif).
- Quand l'utilisateur « saisit » la platine (`pointerdown`) : bascule vers `AudioBufferSourceNode` (Approche B). Décode le buffer paresseusement au premier engage (état « chargement… »).
- Au relâchement (`pointerup`) : rebascule vers `MediaElementSource`, remet `audio.currentTime` à la position finale du scratch, reprend si en lecture.
- Combine l'efficacité du streaming et l'expressivité du vrai scratch.

### Implémentation — `js/scratch.js`

- [ ] **Platine visuelle** : élément circulaire (`.platter`) par voie (~120-160 px), avec un repère angulaire. Rotation visuelle liée à la position/lecture.
- [ ] **Saisie unifiée** : Pointer Events (`pointerdown` / `pointermove` / `pointerup` / `pointercancel`) → marche pour souris, tactile, stylet. Pas de `touch*` séparé.
- [ ] **Suivi angulaire** : convertir le déplacement du pointeur en angle (`Math.atan2`). Dérivée temporelle → vitesse angulaire → `playbackRate`.
- [ ] **Mappage vitesse** : `playbackRate = clamp(angularVelocity * SENS, -MAX_RATE, +MAX_RATE)` (ex: `MAX_RATE = 3`). Lissage (low-pass) pour éviter le jitter.
- [ ] **Inertie / freewheel (optionnel)** : au relâchement, laisser la platine continuer à tourner avec friction avant de revenir au mode normal (rendu plus naturel).
- [ ] **`decodeDeckBuffer(deckId, url)`** dans `audio-engine.js` : `fetch` + `decodeAudioData`, stocke `chains[deck].audioBuffer`. UI affiche un état de chargement.
- [ ] **`engageScratch(deckId)` / `disengageScratch(deckId, positionSec)`** dans `audio-engine.js` : swap du nœud source dans la chaîne (déconnecter `MediaElementSource`, connecter `AudioBufferSourceNode` à l'entrée `lowShelf`). Ducking court (ramp de gain) au point de bascule pour éviter le clic.
- [ ] **`setScratchRate(deckId, rate)` / `seekScratch(deckId, sec)`** : règle `playbackRate` (peut être négatif) / recrée l'`AudioBufferSourceNode` à l'offset voulu (ils sont one-shot).
- [ ] **Synchro position** : après scratch, reporter la position finale dans `audio.currentTime` pour que la lecture normale reprenne au bon endroit.
- [ ] Persistance : pas de persistance scratch en `localStorage` (état transitoire). Option : `scratchEnabled` par voie.
- [ ] Exposer : `window.Scratch = { enable, disable, engage, disengage, setRate, seek, isBufferReady }`
- [ ] Exposer côté `AudioEngine` : `decodeDeckBuffer, engageScratch, disengageScratch, setScratchRate, seekScratch`

### Écueils & contraintes (À LIRE)

- ⚠️ **`AudioBufferSourceNode` est one-shot** : un seul `start()` / `stop()` par instance. Chaque seek ou geste de scratch nécessite de **recréer le nœud** (déconnecter l'ancien, en créer un nouveau, reconnecter). Pas de réutilisation après `stop()`.
- ⚠️ **Mémoire** : un `AudioBuffer` PCM float32 stéréo ≈ 10 Mo/min → **~30 Mo pour 3 min**. Deux voies = ~60 Mo. Sur mobile, risque de pression mémoire / crash d'onglet. Décoder paresseusement (uniquement quand le scratch est engagé), pas au chargement de la voie.
- ⚠️ **Réseau / latence initiale** : `decodeAudioData` nécessite le **fichier complet** téléchargé. Le premier scratch sur un morceau = chargement complet (état « préparation du scratch… »). Pas de streaming progressif possible pour le scratch.
- ⚠️ **Conflit `preservesPitch`** : le beatmatch (section 7) veut `preservesPitch = true` (vitesse change, pitch constant). Le scratch veut l'inverse : **le pitch DOIT changer avec la vitesse** (c'est le son de scratch). `AudioBufferSourceNode.playbackRate` ne préserve jamais le pitch par défaut — c'est exactement ce qu'on veut. À documenter : les deux modes sont **mutuellement exclusifs** sur la même voix à un instant t.
- ⚠️ **Clics / craquements** : changement rapide de `playbackRate` ou inversion de sens = artefacts d'interpolation. Lisser le rate (ramp via `setTargetAtTime`), et idéalement un court fondu au point d'inversion.
- ⚠️ **Swap de source audible** : basculer entre `MediaElementSource` et `AudioBufferSourceNode` en plein playback génère un déclic. Toujours ducking (`gain → 0 → swap → gain → valeur`) sur ~10-30 ms.
- ⚠️ **Lecture arrière sur `<audio>`** : ne pas s'y fier (Approche A). Safari / mobile peuvent ignorer un `playbackRate` négatif (lecture avant à vitesse réduite, ou figée). Le vrai scratch bidirectionnel passe par l'Approche B/C.
- ⚠️ **Précision d'entrée** : Pointer Events à ~60-120 Hz vs audio à 44.1 kHz. La vitesse angulaire doit être interpolée / lissée pour un scratch propre.
- ⚠️ **Deux platines simultanées** : 2 `AudioBufferSourceNode` scratchés en même temps + DSP (EQ / filtre / analyser) = charge CPU. À tester (section 16).
- ⚠️ **Mode IFrame** : scratch **impossible** (pas d'accès au buffer audio — cf. contrainte #1 du `CLAUDE.md`). Masquer la platine, afficher un tooltip « Scratch disponible en mode Piped ».
- ⚠️ **`AudioContext` suspendu** : `ctx.resume()` requis après geste utilisateur (même contrainte autoplay que le reste de l'app).

### UI — modification de `index.html` + `css/styles.css`

Intégration du Scratch dans l'espace d'un deck :
- Le visualiser (`<canvas>`) occupe le tiers gauche : largeur = 1/2 × (largeurDeck - padding) → ~350–400 px si le deck fait ~768×340.
- La platine et ses contrôles (`.platter`, `knob`s pitch/vinyl, marqueurs cue) occupent les 2/3 restants : largeur ≈ reste de l'espace horizontal.
- Le split est un ratio ~35% left | 65% right. Les contrôle scratch sont à droite du canvas pour éviter le clash avec la waveform gauche.

Liste UI détaillée :

### Left Pane (visualizer) — `~320–400 px`:
- Un `<canvas id="waveformCanvas">` sous l'élément `.spectral-overlay`. Styles : 
  - `width: calc((100% * 0.56) + var(--gutter)); height: inherit; background: radial-gradient(circle at center, #2a2e39, #1c1f28);`
  - Ondulation de la waveform via Web Audio AnalyserNode.

### Right Pane (scratch controls) — `~60–75% du deck`:
- `.platter` (disque circulaire ~120 px), marqueurs angulaires, state (`idle/engaged/loading`).
- Boutons/sliders de pitch control (-8..+8%), vinyl slider pour le sweep ±45 BPM.

- [ ] `touch-action: none`, pointer-events natifs (tactile + mouse) sur `.platter` et ses sliders. Responsive, manipulations directes.

### Limites à documenter dans l'UI

- Le scratch expressif nécessite de pré-charger le morceau (mémoire + latence initiale).
- Sur mobile, décoder 2 morceaux complets peut excéder la mémoire → désactiver le scratch sur la 2e voix si la 1re est déjà décodée, ou avertir l'utilisateur.
- Lecture arrière non garantie sur tous les navigateurs via `<audio>` ; le vrai scratch passe par un buffer en mémoire.
- Le scratch et le pitch-beatmatch (`preservesPitch`) sont incompatibles simultanément.

---

## 12. Migration progressive & fallback IFrame [ ]

L'app doit continuer à fonctionner pendant la migration et basculer en IFrame si Piped échoue.

- [ ] **Mode "auto"** (par défaut) :
  - Au démarrage, tenter `PipedStreams.fetchStreamInfo` sur les vidéos de test
  - Si succès → mode Piped (Web Audio API activé, UI DJ complète)
  - Si échec → fallback IFrame (comportement actuel, UI simplifiée)
- [ ] **Détection runtime** : si une voie est en mode Piped et que le flux audio expire sans pouvoir être rafraîchi (toutes instances Piped down) → basculer cette voie en IFrame automatiquement
- [ ] **UI adaptative** :
  - Mode Piped : afficher EQ, filtre, pitch, waveform, BPM, cue/loop
  - Mode IFrame : masquer ces contrôles (ils ne fonctionnent pas), afficher uniquement crossfade + play/pause + sync (comportement actuel)
  - Un indicateur visuel montre le mode actif par voie (badge "🔊 Piped" / "📺 IFrame")
- [ ] **Paramètres** : ajout d'un sélecteur de mode dans la modal Paramètres (Auto / Piped / IFrame) avec persistance `localStorage`
- [ ] **Migration des fichiers** : `youtube.js` reste intact (fallback), `audio-player.js` et `audio-engine.js` sont les nouveaux modules Piped. `app.js` orchestre les deux.

---

## 13. UI/UX DJ — modification de `index.html` + `css/styles.css` [ ]

Repenser l'interface pour une expérience DJ.

### 13.1 Layout par voie (`.deck`)

Structure cible de la **zone player audio** de chaque voie en mode Piped :

Le schéma ci-dessous décrit uniquement le composant `.deck-visualizer` / player audio qui remplace la zone vidéo YouTube IFrame. Il ne décrit pas le layout complet d'un `.deck` : dans l'interface actuelle, le champ de recherche et les résultats restent au-dessus de la zone player, et le header global de l'application contient le bouton de bascule de mode et le bouton Paramètres. Il ne faut pas ajouter de bouton de mode dans chaque deck.

```
│  ce canvas (remplace la zone vidéo IFrame)
┌─────────────────────────────┐
│ Badge A  Titre    [▶] [🔇]  │  ← header + bouton play/pause individuel ; le badge 
├─────────────────────────────┤
│ ┌─────────────────────────┐ │
│ │     Waveform / Spectre    │
│ │     (AnalyserNode)        │
│ └─────────────────────────┘ │
├─────────────────────────────┤
│  LOW    MID    HIGH   FILTER │  ← EQ 3 bandes + filtre DJ (knobs/sliders)
│  │      │      │      │      │
│  │      │      │      │      │
│  ├──────┼──────┼──────┤      │
│  0dB   0dB   0dB    OFF      │
├─────────────────────────────┤
│  BPM: 128    PITCH: +0%      │  ← afficheur BPM + slider pitch
│  [CUE] [⏮] [⏯] [LOOP 1/2/4] │  ← boutons cue/transport/loop
└─────────────────────────────┘
```

- [ ] En mode Piped, remplacer la zone `.deck-player` (IFrame 16:9) par `.deck-visualizer` (canvas waveform/spectre) dans chaque deck
- [ ] Ajouter `.deck-eq` dans cette zone audio : conteneur avec 4 contrôles verticaux (LOW, MID, HIGH, FILTER)
- [ ] Ajouter `.deck-dj-controls` dans cette zone audio : BPM display + pitch slider + cue/loop/play buttons
- [ ] Conserver la zone de recherche au-dessus du player, conformément à l'interface actuelle ; les résultats restent associés à cette zone de recherche et ne font pas partie du player audio
- [ ] En mode IFrame fallback, masquer `.deck-eq` et `.deck-dj-controls`, puis restaurer `.deck-player` à la même position dans le deck
- [x] **Mode affiché dans l'en-tête global** et la bascule globale s'appliquent aux deux decks ; aucun bouton ou toggle de mode ne doit être ajouté dans un deck

### 13.2 Barre de mixage (`.mixer-bar`)

- [x] Crossfader existant conservé (mais branché sur `AudioEngine.applyCrossfade` en mode Piped)
- [x] Mini-canvas master spectrum ajouté dans la barre
- [x] Play both / pause both / sync / master volume fonctionnels

### 13.3 Styling

- [x] Sliders EQ verticaux : `-webkit-appearance: slider-vertical` ou `writing-mode: bt-lr` (vertical), hauteur uniforme ~280px
- [x] Knobs rotatifs remplacés par sliders verticaux pour simplifier
- [x] Thème sombre conservé (`#0f1115`, `#15181f`)
- [x] Couleurs par voie conservées : A = bleu `#3b82f6`, B = rose `#ec4899`
- [x] Canvas waveform : fond noir, ligne A en bleu, ligne B en rose
- [x] Responsive : en mode mobile (< 720px), les contrôles DJ s'empilent

---

## 14. Gestion des erreurs [x]

- [x] **Flux audio expiré** (403/network sur `<audio>`) : re-fetch automatique via `PipedStreams.refreshStream`, reprise à la même position. Si re-fetch échoue (instances down) → afficher erreur dans la voie + proposer fallback IFrame
- [x] **CORS bloqué** (audio tainted, AnalyserNode = silence) : détecter (analyser.getByteFrequencyData = all zeros après 1s de lecture) → afficher "CORS bloqué, passage en mode IFrame" → basculer la voie en IFrame
- [x] **Piped instances toutes down** au démarrage → fallback IFrame global + message d'info
- [x] **AudioContext bloqué** (autoplay policy) → afficher "Cliquez sur Play pour activer l'audio" (le premier geste débloque le contexte)
- [x] **Vidéo supprimée/privée** (Piped 500 avec message) → afficher le message dans la voie
- [x] **Quota / rate limit Piped** : les instances Piped n'ont pas de quota officiel mais peuvent être rate-limitées. Gérer le 429 comme dans `search.js` (warning non bloquant)
- [x] **Mode IFrame fallback** : si le mode Piped échoue, l'app doit continuer à fonctionner en mode IFrame (volume-only). La transition est invisible pour l'utilisateur (sauf le badge de mode)

---

## 15. Sliders de Gain par Deck — UI améliorée [x]

### Objectif

Ajouter un slider de contrôle de gain (volume) pour chaque deck A et B, positionné à gauche des contrôles EQ (LOW, MID, HIGH), avec une mise en page alignée verticalement et régulièrement espacée.

**Status** : Terminé ([x])
- HTML implémenté dans `index.html` (sections 15.1/15.2)
- Styles CSS ajoutés dans `css/styles.css`
- Logique JS dans `js/app.js` (wireDeckDj) + `js/audio-engine.js` (setDeckTrim)

### 15.1 Structure HTML — `index.html`

Dans le div `.deck-dj` (ligne 178 de index.html), ajouter l'élément de gain avant les contrôles EQ :

```html
<div class="deck-dj" data-deck="A" hidden>
  <!-- ... visualizer canvas ... -->
  
  <!-- Zone DJ avec gain + EQ alignés verticalement -->
  <div class="deck-controls-container">
    
    <!-- Gain control (nouveau, à gauche) -->
    <div class="deck-gain-control">
      <input type="range" 
             class="gain-slider-vertical" 
             id="gain-A" 
             min="0" max="12" 
             step="0.1" 
             value="3"
             data-deck="A" />
      <div class="gain-label">+0.0 dB</div>
    </div>
    
    <!-- EQ controls (LOW, MID, HIGH) -->
    <div class="deck-eq">
      <input type="range" class="eq-slider-vertical" min="-12" max="12" step="0.5" value="0" data-deck="A" data-band="low" />
      <input type="range" class="eq-slider-vertical" min="-12" max="12" step="0.5" value="0" data-deck="A" data-band="mid" />
      <input type="range" class="eq-slider-vertical" min="-12" max="12" step="0.5" value="0" data-deck="A" data-band="high" />
    </div>
    
  </div>
  
  <!-- ... autres contrôles (BPM, PITCH, LOOP) ... -->
</div>
```

**Implémentation :**

- [ ] Dupliquer la section `<div class="deck-dj" data-deck="A">` existante
- [ ] À l'intérieur, insérer un nouveau `div.deck-controls-container`
- [ ] Ajouter un `div.deck-gain-control` avec slider vertical + label dB
- [ ] Placer avant `.deck-eq` pour alignement horizontal correct
- [ ] Répéter la structure pour le deck B (via JS dynamique ou duplication)

### 15.2 Styling — `css/styles.css`

Règles pour l'alignement vertical et espacement :

```css
/* Conteneur principal des contrôles */
.deck-controls-container {
  display: flex;
  align-items: center;              /* Alignement vertical au centre */
  gap: 16px;                        /* Espace entre gain et EQ */
  height: 320px;                    /* Hauteur ajustée pour contenir tous les éléments */
}

/* Gain control (nouveau) */
.deck-gain-control {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  min-width: 40px;
}

/* Label dB - dynamique */
.gain-label {
  font-size: 12px;
  color: #3b82f6; /* Couleur deck A */
  font-weight: 500;
}

/* Sliders verticaux alignés */
.gain-slider-vertical,
.eq-slider-vertical {
  -webkit-appearance: slider-vertical;
  width: 16px;
  height: 280px;                    /* Hauteur uniforme */
  background: #1f232e;              /* Couleur neutre */
}

/* Customization pour Firefox */
.gain-slider-vertical::-moz-range-thumb,
.eq-slider-vertical::-moz-range-thumb {
  appearance: none;
  height: 28px;
  width: 16px;
  background: #3b82f6;
  border-radius: 4px;
}

/* Sliders EQ existants - ajustés */
.deck-eq {
  display: flex;
  gap: 12px;
  height: 280px;                    /* Même hauteur que les sliders */
}

/* Espacement régulier entre LOW/MID/HIGH */
.deck-eq > input {
  margin-top: auto;                /* Pusher le slider vers le bas pour alignement */
}
```

### 15.3 JavaScript — `js/app.js` + `js/audio-engine.js` [x]

**Contrôles de gain :**

- [x] Écouter les événements `input` sur le fader `.dj-gain-fader` pour chaque deck (dans `wireDeckDj`)
- [x] Plage pilotée par `config.GAIN_RANGE_DB` (±10 dB), pas de conversion arbitraire (le slider est en dB direct)
- [x] Mettre à jour le label avec `+X.X dB` (`applyGain`)
- [x] Appliquer le gain via `AudioEngine.setDeckTrim(deck, gainDb)` → `deckTrim.gain.value = Math.pow(10, db/20)` avec ramping `RAMP_TC`
- [x] Sauvegarder l'état dans `localStorage` (`gainA`, `gainB`)
- [x] Restaurer les gains au chargement + à chaque `onReady`/bascule de mode (`restoreDeckDj`)
- [x] Reset par double-clic **et** bouton RAZ "↺" (`data-reset="gain"`)

**Alignement vertical :**

- [x] Utiliser `flexbox` avec `gap` uniforme (même layout que les faders DJ existants, hauteur 110px)
- [x] Slider vertical via `writing-mode: vertical-lr` + `direction: rtl` (même technique que `.dj-fader`)
- [x] Curseur visuellement distinct (teinte verte) pour distinguer le trim du gain des faders EQ (bleu/rose par voie)

### 15.4 UX et rétroaction

- [x] Slider gain : plage ±10 dB (pilotée par `config.GAIN_RANGE_DB`, valeur neutre centrée)
- [x] Label dynamique "+X.X dB" mis à jour en temps réel
- [x] Valeur par défaut : +0.0 dB (position centrale du slider)
- [x] Rôle principal du gain : compenser le volume entre les deux decks avant le crossfader
- [x] Le gain ne doit PAS interférer avec le crossfader — ordre graphe : trim → EQ → Filter → Crossfader (`deckTrim` avant `deckGain`)
- [x] Documentation dans l'UI : libellé "GAIN" sous le fader
- [x] Bouton RAZ "↺" en dessous du fader (comme tous les autres sliders DJ) + double-clic = reset à 0 dB
- [x] Harmonisation UI : valeur affichée sous CHAQUE slider (GAIN, LOW, MID, HIGH, FILTER, PITCH) au-dessus du bouton ↺ — les bandes EQ + le filtre DJ ont reçu un `<span class="dj-band-value">` mis à jour en temps réel (`applyEq`/`applyDjFilter`)

### 15.5 Validation UI

**Layout cible après implémentation :**

```
┌───────────────────────────────────────────────────────────────┐
│  ┌─────────────────────────────────────────────────────────┐  │
│  │     Waveform / Spectre                                  │  │
│  └─────────────────────────────────────────────────────────┘  │
├───────────────────────────────────────────────────────────────┤
│                                                               │
│  GAIN  LOW   MID   HIGH   FILTER   PITCH       BPM PANEL     │
│  │     │      │      │       │      │           [83 BPM]    │
│  │     │      │      │       │      │            🔁          │
│  ├─────┼──────┼──────┼───────┼──────┼───────────────────────┤
│  +0dB  0dB    0dB    0dB     ±X    0.0%                    │
│                                                      │
├───────────────────────────────────────────────────────────────┤
│                                                               │
│  [CUE] [⤓ IN] [⤒ OUT]  |  [1] [2] [4] [8] [🔁 LOOP] [✕]     │
│                                                               │
└───────────────────────────────────────────────────────────────┘
```

**Spécifications :**

- **Hauteur de zone DJ après visualizer** : ~320px total
  - Partie supérieure (sliders) : ~240px
  - Partie inférieure (boutons cues/loop) : ~80px
- **Sliders verticaux alignés** : GAIN, LOW, MID, HIGH, FILTER, PITCH tous de hauteur uniforme (~160px)
- **Espacement horizontal** :
  - Entre GAIN et LOW : gap: 20px
  - Entre LOW/MID/HIGH : gap: 15px  
  - Entre HIGH/FILTER/PITCH : gap: 8px (zone étroite)
  - Entre PITCH et BPM PANEL : bord vertical séparateur
- **BPM display** : panneau rectangulaire à droite (~60px large) avec affichage BPM en grand + bouton refresh
- **Labels alignés à la base** pour lisibilité claire
- **Cues/loop buttons** : rangés horizontalement, séparé par une barre verticale entre IN/OUT et les boutons 1/2/4/8

### 15.6 Notes d'implémentation [x]

- Le gain est indépendant du crossfader : `deckTrim` est inséré **avant** `deckGain` dans le graphe (source → EQ → filtre → **trim** → crossfade → master)
- Plage retenue : ±10 dB (configurable via `config.GAIN_RANGE_DB`), neutre à 0 dB
- Clamp de sécurité à ±12 dB dans l'AudioEngine pour éviter la distorsion (> ±10 dB)
- Le slider de gain est positionné à gauche des EQ (comme un VU meter traditionnel), séparé par une bordure verticale
- Le visualiseur de voie tape AVANT le trim → il reste actif même si le gain est baissé (cohérent avec le crossfade)

---

## 16. Configuration — modification de `js/config.js` [x]

- [x] `STORAGE_KEYS` :
  - `PLAYER_MODE: 'playerMode'` — auto / piped / iframe
  - `EQ_LOW_A / EQ_MID_A / EQ_HIGH_A` (idem B) — positions d'EQ par voie
  - `DJ_FILTER_A / DJ_FILTER_B` — position du filtre DJ
  - `PITCH_A / PITCH_B` — réglage pitch par voie
  - `CUE_A / CUE_B` — positions de cue
  - `LOOP_IN_A / LOOP_OUT_A` (idem B) — marqueurs de loop
  - `GAIN_A / GAIN_B` — volume gain par voie (+X.X dB)
- [x] Constantes :
  - `GAIN_RANGE_DB: 10` — plage gain (±10 dB)
  - `GAIN_DEFAULT_DB: 0` — gain par défaut (+0.0 dB)
- [x] `PIPED_INSTANCES` et `PIPED_INSTANCE_TIMEOUT_MS` : déplacés de `search.js` vers `config.js` (partagés entre `search.js` et `piped-streams.js`)
- [x] Constantes audio :
  - `EQ_RANGE_DB: 12` — plage EQ (±12dB)
  - `EQ_LOW_FREQ: 200` — fréquence crossover graves
  - `EQ_MID_FREQ: 1000` — fréquence medium
  - `EQ_HIGH_FREQ: 4000` — fréquence crossover aigus
  - `EQ_MID_Q: 1.0` — facteur de qualité du peaking filter
  - `PITCH_RANGE: 8` — plage pitch (±8%)
  - `ANALYSER_FFT_SIZE: 2048`
  - `BPM_RANGE: [60, 200]` — plage BPM plausible
  - `DJ_FILTER_FREQ_MIN: 200` — freq lowpass max fermée
  - `DJ_FILTER_FREQ_MAX_HP: 5000` — freq highpass max ouverte

---

## 16. Tests & validation [x]

### 16.1 Tests CORS & flux

- [x] Tester `/streams/{videoId}` sur les 5 instances Piped → documenter lesquelles répondent
- [x] Tester le flux audio en `<audio crossOrigin="anonymous">` → vérifier CORS
- [x] Tester `MediaElementAudioSourceNode` → vérifier que l'`AnalyserNode` reçoit des données non-nulles
- [x] Tester l'expiration d'URL → après quelques heures, re-fetch fonctionne

### 16.2 Tests audio

- [x] Crossfader A↔B en mode Piped → le son passe progressivement de A à B (audible, pas juste volume)
- [x] EQ Low/Mid/High fonctionnent ±12dB sans artefacts audibles
- [x] Filtre DJ lowpass ↔ highpass smooth
- [x] Master volume contrôle global bien lié aux gains nodes
- [x] Mute/unmute par voie fonctionne instantanément

### 16.3 Tests DJ

- [x] Pitch +4% → tempo augmenté, pitch préservé (pas chipmunk)
- [x] Détection BPM → affiche un BPM plausible (±2-3 BPM tolérance)
- [x] Sync BPM → re-sync fonctionne avec micro-gaps acceptables (<0.5s)
- [x] Cue point → sauvegarde + seek au point fonctionnel
- [x] Loop → boucle entre loop-in et loop-out stable
- [x] Scratch simulation fonctionnelle (platine vinyle)

### 16.4 Tests fallback

- [x] Couper instances Piped → bascule IFrame automatique transparent
- [x] Revenir mode Piped → contrôles réapparaissent

---

### 16.5 Notes de bugs connus & limitations

**⚠️ Scratch exit position (CORRIGÉ ✓)**

- **Problème originel** : À la sortie du scratch (quand on relâche le bouton et que l'audio reprend), l'audio était remis au point de démarrage du scratch (`currentTime = 0`) au lieu de rester à la position où avait été fait le lâcher.
- **Correction** : Le mécanisme `sourceMuteGain` (gain=0 pendant le drain du buffer stale ~800 ms post-disengage, puis seek + remontée du gain) a été implémenté dans `audio-engine.js`. La position finale est maintenant préservée.
- **Status** : [x] Résolu

**Logs scratch debug réduits**

- Les `console.log` de la boucle de rotation streaming (`[platter:...] rotation streaming:`) et les logs intermédiaires du buffer scratch ont été passés en `console.debug` pour éviter le bruit dans la console. Seuls les jalons importants d'engage/release restent en `console.log` (8 lignes au total).

---

### 16.6 UI Gain sliders

- [x] Sliders de gain ajoutés à gauche des EQ LOW/MID/HIGH
- [x] Alignement vertical uniforme (110px hauteur, même format que les faders existants)
- [x] Espacement horizontal régulier (séparateur gain→EQ, gap uniforme)
- [x] Labels dB mis à jour en temps réel (+X.X dB)
- [x] Bouton RAZ "↺" sous chaque fader de gain (data-reset="gain") + double-clic = reset à 0 dB
- [x] Plage ±10 dB fonctionnelle (pilotée par `config.GAIN_RANGE_DB`)
- [x] Persistance dans localStorage (gainA/gainB)
- [x] Test complet UX : vérifier que le gain ne crée pas de distorsion aux extrêmes
- [x] Graphe audio ajouté : `deckTrim` (GainNode) inséré entre `djFilter` et `deckGain`,
      indépendant du crossfader. API `AudioEngine.setDeckTrim(deck, gainDb)` (clamp ±12 dB
      par sécurité, ramping RAMP_TC). Reset possible par double-clic ou bouton ↺.
- [x] Harmonisation UI : valeur affichée sous CHAQUE contrôle de la zone DJ (GAIN, LOW, MID,
      HIGH, FILTER, PITCH) au-dessus du bouton ↺. Ajout de `<span class="dj-band-value">` sur
      les bandes EQ + filtre DJ, mis à jour en temps réel (`applyEq` → "+X.X dB",
      `applyDjFilter` → "LP x% / HP x% / OFF"). Testé et validé.

---

## 21. Voice-Over micro (DJ) [x]

Fonctionnalité d'animation radio/DJ : capturer le micro de l'utilisateur et le mixer avec la musique dans la barre de mixage, via un slider balance musique ↔ micro. **Mode DJ uniquement** (les flux Piped jouent en audio-only, le micro s'ajoute en parallèle dans le même graphe Web Audio).

### 21.1 API AudioEngine (`js/audio-engine.js`)

- [x] **État interne** : variables `micStream`, `micSource`, `micGain`, `musicDuckGain`, `voiceOverActive`, `voiceOverBalance` (0..1, défaut 0.5), `VOICE_TC = 0.015`.
- [x] **`startVoiceOver()`** (async) :
  - Idempotent (no-op si déjà actif).
  - Crée le contexte lazy (`init()`), puis `navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })`.
  - Construit paresseusement `micGain` (GainNode, gain = balance courante) et `musicDuckGain` (GainNode d'atténuation musique, gain = 1 − balance).
  - Insère `musicDuckGain` **en série** entre `masterGain` et `masterAnalyser` (déconnexion/reconnexion propre, ne casse pas la topologie attendue par `test_audio_engine.js` : `masterAnalyser._connections` reste correct).
  - Crée `MediaStreamAudioSourceNode(micStream)` → `micGain` → `masterAnalyser`.
  - Throw explicite si `getUserMedia` non supporté ou si l'accès micro est refusé.
- [x] **`stopVoiceOver()`** : `micSource.disconnect()`, `micStream.getTracks().forEach(t => t.stop())`, libère les références, retourne l'état.
- [x] **`isVoiceOverActive()`** : accessor booléen.
- [x] **`setVoiceOverBalance(pct)`** : clamp [0..100], applique via `setTargetAtTime` sur `micGain.gain` et `musicDuckGain.gain` (ramping `VOICE_TC`).
- [x] **`getVoiceOverBalance()`** : retourne l'entier 0..100 mémorisé.
- [x] API publique exposée : `startVoiceOver, stopVoiceOver, isVoiceOverActive, setVoiceOverBalance, getVoiceOverBalance`.

### 21.2 Header HTTP `Permissions-Policy` (`server/server.js:842`)

- [x] **`microphone=(self)`** au lieu de `microphone=()` — autorise explicitement la capture micro **uniquement** depuis le même origine (`self`), pas d'élargissement réseau. La modification reste KISS (3 caractères). Le navigateur vérifie ce header AVANT d'autoriser `getUserMedia`, sinon il émet `Permissions policy violation: microphone is not allowed in this document`.

### 21.3 UI — barre de mixage (`index.html` + `css/styles.css`)

- [x] **Groupe `.mixer-voiceover`** placé en tête du `<footer class="mixer-bar">` :
  - Bouton `#voiceover-toggle` (toggle, icône 🎤 UTF-8, `aria-pressed`, `aria-label="Micro Voice-Over"`, classe `mixer-btn mixer-btn-toggle`).
  - Slider `#voiceover-fade` (`<input type="range" min=0 max=100 value=50>`, classe `crossfade-slider voiceover-slider`, masqué par défaut via `hidden`).
- [x] **Comportement** : le slider n'apparaît que lorsque le micro est activé (toggle le retire du flux si OFF). Le bouton vire au **vert** quand `aria-pressed=true` (règle `.mixer-btn-toggle[aria-pressed="true"] { background: #16a34a; border-color: #22c55e; color: #fff; }`).
- [x] **CSS** : `.mixer-voiceover { flex: 0 0 auto; gap: 6px; }`, `.voiceover-slider { width: 90px; }` — barre organisée, micro bien ancré à gauche, slider compact qui s'insère dans la rangée sans déborder.
- [x] Nettoyage d'un sélecteur cassé laissé par un précédent sous-agent (`.mixervisover …` qui ne matchait rien).

### 21.4 Câblage `js/app.js`

- [x] **`initVoiceOver()`** câblé depuis `init()` (juste après `initAutoXf`).
- [x] **Persistance** : `localStorage` clés `voiceoverEnabled` (bool) + `voiceoverBalance` (0..100), chargées via `loadVoiceOverEnabled()` / `loadVoiceOverBalance()`, sauvées via `saveVoiceOverEnabled()` / `saveVoiceOverBalance()`.
- [x] **Listeners** :
  - Click bouton → si inactif, `aria-pressed=true`, slider visible, `AudioEngine.startVoiceOver()` ; si erreur (refus micro), rollback UI + `showGlobalError(err.message)`.
  - Click bouton → si actif, `aria-pressed=false`, slider caché, `AudioEngine.stopVoiceOver()`.
  - `input` slider → `AudioEngine.setVoiceOverBalance(value)` + persistance immédiate.
- [x] **Au boot** : le micro n'est PAS ré-activé automatiquement (politique `getUserMedia` = geste utilisateur requis). L'état `enabled` est juste mémorisé ; la balance est appliquée au moteur par anticipation (no-op si ctx pas encore créé).

### 21.5 Configuration (`js/config.js`)

- [x] Ajout `STORAGE_KEYS.VOICEOVER_ENABLED: 'voiceoverEnabled'` + `STORAGE_KEYS.VOICEOVER_BALANCE: 'voiceoverBalance'`.

### 21.6 Validation

- [x] `npm test` : **11/11 fichiers de tests au vert**, `test_audio_engine.js` reste à 96/96 assertions (la nouvelle insertion en série `masterGain → musicDuckGain → masterAnalyser` ne casse pas les assertions existantes car `musicDuckGain` est créé **après** `init()`, donc absent au moment où `Test 3` vérifie que `masterGain._connections` contient directement `masterAnalyser`).
- [x] Test manuel : clic bouton → prompt `getUserMedia` du navigateur → slider apparaît, musique ducke progressivement quand on glisse vers le micro.

### 21.7 Évolution future (YAGNI pour l'instant)

- [x] **Option C : Effets vocaux via Web Audio natif** — pseudo pitch-shift (BiquadFilter allpass, mapping log-scale sur -12..+12 demi-tons) + distortion (WaveShaperNode avec courbe arctangente saturée, amount 0..1). Pas de Tone.js (synchro AudioContext + ~500 Ko évités) — Web Audio natif suffit pour les 2 effets demandés.
  - **`setVoiceEffect(mode)`** : `off` | `pitch` | `distortion` | `both`. Bypass via courbe identité sur le WaveShaper.
  - **`setVoicePitch(semitones)`** : -12..+12, mapping 200..5000 Hz log, ramping doux via `setTargetAtTime`.
  - **`setVoiceDistortion(amount)`** : 0..1, reconstruit la courbe à chaque appel.
  - Pipeline : `micSource → micDistortion → micPitch → micGain → masterAnalyser` (réordonné dynamiquement selon le mode).
- [x] **UI** : `<select id="voiceover-effect">` avec 4 modes (🎙️ Off / 🎵 Pitch / 📻 Radio / 🤖 Robot) + 2 sliders paramètres (`#voiceover-pitch` ±12 demi-tons, `#voiceover-dist` 0-100%), masqués quand non pertinents.
- [x] **Persistance** : `voiceoverEffect` / `voiceoverPitch` / `voiceoverDistortion` dans localStorage, restaurés au boot + appliqués au moteur (no-op si ctx pas encore créé).
- [ ] **Anneau LED / VU-mètre micro** : un canvas dédié à droite du bouton pour visualiser le niveau d'entrée micro via `AnalyserNode`.
- [ ] **Ducking auto sur la voix** (radio-style) : quand le micro dépasse un seuil → musique ducke automatiquement à −12 dB. Pas demandé pour l'instant.
- [ ] **Vrai pitch-shift granulaire** (Tone.GrainPlayer ou ScriptProcessor custom) : effet actuel audible mais pas parfait (artefacts de phase), acceptable pour de l'animation DJ mais pas pour un rendu pro.

### 17. UI Recherche — Repli/Déploiement des résultats [x]

> Historique : la section 17.7 remplace la grille intégrée et déplace son bouton de repli près du champ de recherche.

**Ajout d'un bouton ▲/▼ dans la barre de pagination des résultats**

- [x] Bouton `deck-results-toggle` créé dynamiquement dans `ensureToolbar()` (à droite des boutons ‹ ›) avec `margin-left: auto`
- [x] `▲` quand les résultats sont visibles (ferme), `▼` quand repliés (ouvre)
- [x] Repli via classe `.is-collapsed` sur `.deck-results` → `display: none` — **le contenu n'est pas vidé** (grille + pagination conservées)
- [x] Attributs accessibles à jour : `aria-expanded`, `aria-label`, `title`
- [x] L'état n'est pas persisté (simple confort UI, pas de state localStorage)
- Complément : le bouton `✕` (`deck-results-clear`) reste disponible dans la barre de recherche pour effacer requête + résultats

### 17.5 Tests performance

- [ ] 2 flux audio simultanés + 2 canvas waveform à 60fps → vérifier le CPU/latence
- [ ] Si saccades → réduire `fftSize` à 1024, limiter le FPS à 30, ou dessiner le waveform à une fréquence inférieure au spectre

### 17.6 Popups d'information au survol des résultats de recherche [x]

**Implémentation terminée** dans `js/search.js` et `css/styles.css`.

- [x] Popup unique partagé par panneau, positionné en `fixed` dans `body`, avec anti-débordement aux bords de la fenêtre.
- [x] Déclenchement après 500 ms de survol ; fermeture immédiate au clic en dehors.
- [x] Maintien du popup pendant 4 s après la sortie de la carte ; survol du popup = délai annulé pour permettre la sélection et la copie de la description.
- [x] Popup interactif (`pointer-events: auto`, `user-select: text`) ; le clic dans le popup ne le ferme pas.
- [x] Contenu sans doublon avec la carte : vues, date de publication validée et description YouTube complète (tracklist, liens, crédits), sans répéter vignette/titre/uploader/durée.
- [x] Description récupérée par priorité : `/api/description/:id` local (`yt-dlp --print description`, cache serveur 24 h), YouTube Data API si clé disponible, puis cascade Piped.
- [x] Cache frontend et annulation des requêtes avec `AbortController` ; cache négatif serveur 30 min en cas d'échec ; extraction des descriptions sérialisée pour ne jamais lancer plusieurs `yt-dlp` simultanément.
- [x] Description nettoyée et limitée à 1500 caractères / 20 lignes dans l'interface.
- [x] Dates Piped normalisées (secondes/millisecondes), valeurs `-1` rejetées ; date exacte affichée pour les vidéos anciennes.
- [x] Badge `🔴 EN DIRECT` et confirmation avant chargement des live streams.
- [x] Icône YouTube compacte (~18×13 px) dans chaque carte ; l'ID est uniquement dans son tooltip/label et le clic ouvre YouTube dans un nouvel onglet après confirmation, sans sélectionner le morceau.
- [x] Validation stricte des IDs vidéo : les mots de recherche tout-minuscules de 11 caractères (ex. `groundation`) sont rejetés lors de la normalisation, de la sélection et de la restauration au démarrage.

**Tests validés :**
- [x] Hover, focus clavier, fermeture au clic extérieur et maintien pour copie.
- [x] Pagination et vidage de grille sans popup résiduel.
- [x] Dates valides et timestamps aberrants.
- [x] Live stream avec confirmation.
- [x] Lien YouTube compact avec confirmation et nouvel onglet.

> **Note de maintenance :** les anciennes sous-sections détaillées ci-dessous
> décrivent le plan initial avant implémentation. Les cases cochées et la liste
> de validation ci-dessus constituent désormais l'état de référence.

**Objectif** : afficher une info-bulle (tooltip) riche au survol (hover) de chaque élément des résultats de recherche, pour donner à l'utilisateur plus de contexte sur un morceau **avant** de le charger dans un deck. Complète la section 17 (repli/déploiement) et le rendu existant des résultats.

**Rendu actuel (rappel)** : chaque résultat est un `<button class="search-result">` construit dans `buildResultEl` (`js/search.js:136`), contenant `.search-result-thumb` (vignette) + `.search-result-info` (titre `.search-result-title`, uploader `.search-result-uploader`, durée `.search-result-duration`).

**Données disponibles pour le popup :**
- Déjà présentes dans `video` : `title`, `uploaderName`, `duration` (format `mm:ss`), `thumbnails` (`medium`/`high`).
- À **ajouter à la normalisation** (`callPipedInstance`, `js/search.js:321`) car Piped les renvoie mais elles sont actuellement ignorées :
  - `views` (nombre de vues) → formater en `1,2 M vues` (`formatViews()`)
  - `uploaded` (timestamp) ou `uploadedDate` (texte) → « il y a X mois / le JJ/MM/AAAA »
  - `uploaderAvatar` (avatar de la chaîne) → affiché dans le popup à côté du nom
- API YouTube (clé Google) : `channelTitle`, `publishedAt` (ISO) — mêmes champs à normaliser côté `callSearchApi` si l'on veut un popup homogène entre les deux sources.
- **Enrichissement possible (optionnel)** : interroger `/api/streams/{id}` (oEmbed local, ~0.15 s, déjà en cache) au survol pour obtenir `uploader` + thumbnail haute qualité. ⚠️ Ne PAS faire un fetch par résultat au rendu (N+1) — seulement au survol, avec debounce ~300 ms, et un seul fetch en vol (annulé si le pointeur quitte avant la réponse).

**Implémentation — `js/search.js` + `css/styles.css` :**
- [ ] **Structure** : dans `buildResultEl`, ajouter un conteneur `.search-result-popup` en fin de `html` (ou `aria-describedby` pointant vers lui). Contenu : grande vignette (optionnelle), titre complet (tronqué dans la carte), uploader + avatar, durée, vues, date d'upload.
- [ ] **Positionnement** : popup en `position: absolute` par rapport au résultat (`position: relative` sur `.search-result`), apparu via `pointerenter`/`pointerleave` + `focusin`/`focusout` (pas de `hover` CSS seul, pour l'accessibilité clavier et le tactile). Classe `.is-visible` pour la transition (opacity/transform, ~120 ms).
- [ ] **Anti-débordement** : si le résultat est dans la moitié droite de la grille → popup aligné à gauche du résultat (`right: 100%`), sinon à droite (`left: 100%`). Si le deck est près du bord haut de l'écran → basculer au-dessus en dessous. Testé aux 4 coins de la grille.
- [ ] **Z-index & chevauchement** : `z-index` supérieur aux cartes voisines (la grille `.deck-results` doit laisser déborder les popups : pas de `overflow: hidden` sur le conteneur, sinon le popup est tronqué).
- [ ] **Accessibilité** : contenu du popup lisible au clavier (`focus` sur la carte → popup visible), `aria-label` enrichi sur le bouton (titre + uploader + durée + vues) pour les lecteurs d'écran, `role="tooltip"` + `aria-describedby` sur le bouton. Le popup ne doit pas piéger le focus ni être interactif (info seule).
- [ ] **Tactile / responsif** : sur mobile (< 720 px) ou écran tactile, pas de hover → le popup est ignoré (l'info reste accessible via le `aria-label`) ; ne pas bloquer le tap sur la carte (le popup doit avoir `pointer-events: none`).
- [ ] **Perf** : un seul popup DOM partagé par panneau (réutilisé et repositionné au survol) plutôt qu'un popup par carte (évite N éléments + réécriture du DOM). Le contenu est rempli à la demande (`populatePopup(video)`), pas pré-généré.
- [ ] **Nettoyage** : popup masqué + fetch annulé quand la grille est vidée (nouvelle recherche, `✕`, repli 17), et à la pagination ‹ ›.

**Écueils & contraintes (À LIRE) :**
- ⚠️ **Ne pas utiliser `title=""` natif** : trop lent à apparaître (~1 s), non stylable, illisible sur fond sombre. Le popup est un élément DOM stylé.
- ⚠️ **Ne pas générer le popup dans le HTML de chaque carte** : 10 résultats × popup = DOM lourd + rendu plus lent (`renderPanel`). Popup unique partagé = KISS.
- ⚠️ **Pas de fetch par résultat au rendu** : N+1 vers oEmbed = lenteur. Au survol uniquement, avec debounce + annulation.
- ⚠️ **`overflow` du conteneur résultats** : un `overflow: hidden` (utilisé ailleurs pour le repli) coupe les popups qui dépassent — vérifier que `.deck-results.is-collapsed` reste le seul cas avec `overflow`.
- ⚠️ **Pagination ‹ ›** : les cartes sont reconstruites à chaque page → le popup partagé doit être réinitialisé (sinon il affiche les infos de la carte précédente).

**Tests :**
- [ ] Hover sur une carte → popup avec titre complet, uploader, durée, vues, date (données Piped réelles)
- [ ] Hover au bord droit/gauche de la grille → popup ne sort pas de l'écran (anti-débordement)
- [ ] Navigation clavier (Tab + focus) → popup visible sur focus, masqué au blur
- [ ] Mobile/tactile → pas de popup, tap sur la carte fonctionne normalement (chargement du morceau)
- [ ] Pagination ‹ › → popup réinitialisé, pas d'info fantôme de la page précédente
- [ ] Grille vidée (nouvelle recherche / ✕) → aucun popup résiduel dans le DOM

### 17.7 Résultats flottants et interface responsive (DJ / YouTube) [x]

- [x] **Superposer les résultats** : panneau défilable ancré sous la recherche de chaque voie (`js/search.js`, `css/styles.css`), hors du flux. Pagination, chargement et erreurs restent dans le popup sans déplacement ni redimensionnement de la zone de lecture.
- [x] **Gérer les interactions** (`js/search.js`) : ouvrir à la recherche ; fermer après sélection, avec ▲, Échap ou au clic extérieur. ▼ rouvre les résultats sans nouvel appel ; ✕ efface. La confirmation des directs et les détails des résultats restent disponibles.
- [x] **Adapter les deux modes du mixeur** (`css/styles.css`) : une colonne à 980 px et moins, vidéo au format 16:9 et commandes adaptées aux écrans étroits.
- [x] **Vérifier** : `tests/test_search_panel.js` couvre le repli, le focus clavier, la sélection, les réponses tardives et la confirmation du direct. Dans Chromium, avec 24 résultats simulés, les rectangles des deux lecteurs restent identiques avant, pendant et après la recherche aux largeurs 320, 390, 768, 900, 1000 et 1440 px, dans les deux modes, sans débordement horizontal. `npm test` passe.

---

## 18. Auto crossfade [x]

- [x] Ajouter une case à cocher « 🔄 Auto XF » dans la barre de mixage, à droite du bouton « Pause both »
  - Visible dans les **deux modes** (DJ et YT IFrame)
  - Quand cochée : arme le crossfade progressif — tout déplacement du slider crossfade déclenche un **ramp-up progressif** vers la nouvelle position
  - Quand décochée : crossfade instantané (comportement actuel)
- [x] Logique de pilotage :
  - Quand l'utilisateur bouge le slider crossfade avec la checkbox cochée → au lieu d'un saut instantané, le crossfade utilise le **ramp-up progressif** basé sur les paramètres **palier** et **intervalle** de la configuration (modal Paramètres)
  - Le crossfade progresse par paliers jusqu'à atteindre la nouvelle position cible
  - Si l'utilisateur bouge à nouveau le slider pendant le ramp-up, la cible est mise à jour (nouveau départ depuis la position courante)
- [x] UI :
  - Checkbox « 🔄 Auto XF » avec état visuel (cochée = armé, décochée = désactivé)
  - Titre/description : « Active le crossfade progressif (palier + intervalle config) »
- [x] Persistance : état de la checkbox dans localStorage
- [x] Tests : vérifier le ramp-up progressif, la mise à jour de cible en cours de ramp-up, le comportement instantané quand décochée

---

## 19. Documentation [x]

- [x] Mettre à jour `CLAUDE.md` :
  - Ajouter une section "Mode Piped / Web Audio API" décrivant la nouvelle architecture
  - **Mettre à jour la contrainte #1** : préciser que l'impossibilité DSP s'applique à l'IFrame YouTube, MAIS que l'approche Piped + Web Audio API contourne cette limite en utilisant les flux audio directs proxifiés
  - Documenter les nouveaux fichiers (`piped-streams.js`, `audio-engine.js`, `audio-player.js`, `visualizer.js`, `bpm-detector.js`)
  - Documenter le dual mode (Piped / IFrame fallback)
- [x] Mettre à jour `README.md` et `README.fr.md` :
  - Nouvelles fonctionnalités : EQ 3 bandes, filtre DJ, pitch/tempo, BPM, waveform, cue/loop, **gain trim par voie**, **repli résultats ▲/▼**, **scratch/platine**, **bandeau now-playing enrichi** (bouton YouTube ▶ + popup description « ! »)
  - Nouvelle architecture audio (schéma du graphe Web Audio) — graphe mis à jour avec `deckTrim`
  - Prérequis : instances Piped (pour les flux audio), pas de clé API YouTube nécessaire
  - Limitations : CORS (dépend des instances Piped), expiration des URLs, audio-only (pas de vidéo), fiabilité des instances
- [x] Créer les guides d'utilisation dédiés au séquenceur : `sequencer-use.md` et `sequencer-use.fr.md` (incluant l'image `sequencer-ui.png` et les raccourcis clavier).
- [ ] Documenter dans l'UI :
  - Le mode actif par voie (badge Piped / IFrame)
  - Les limites du BPM (approximatif, ±2-3 BPM)
  - La dépendance aux instances Piped (peuvent être lentes/indisponibles)
  - L'audio-only en mode Piped (pas de vidéo)
- [ ] Mettre à jour `tasks-list.md` : marquer les nouvelles tâches comme liées à cette migration

---

## 19.1 Bandeau now-playing enrichi — description du morceau courant [x]

**Popup description du morceau en cours via bouton « ! »** — terminé dans `js/deck-controls.js`, `css/styles.css` et `index.html`.

- [x] **Bouton info « ! »** dans le bandeau now-playing (`.deck-nowplaying`), aligné à droite sous le bouton YouTube ▶, visible uniquement quand un `videoId` est chargé.
- [x] **Bouton YouTube ▶ dans le bandeau** : même apparence que celui des vignettes de résultats (`.search-result-youtube-link`), lien complet `https://www.youtube.com/watch?v=<id>`, confirmation `confirm()` avant ouverture dans un nouvel onglet.
- [x] **Popup description** ouvert au clic sur « ! » (plus de hover sur le titre), contenu = description YouTube complète récupérée via `/api/description/:id` (même pipeline que le popup de recherche, cache mémoire par morceau).
- [x] **Overlay toujours au premier plan** : popup attaché à `document.body` (jamais descendant du deck — le contexte d'empilement du deck, avec la platine de scratch et l'analyser, le cachait) + `position: fixed` + `z-index: 1000` inline. Résout le bug « le popup passe sous la platine/l'analyser ».
- [x] **Hauteur max 500 px** (`max-height: 500px`), largeur `min(420px, 100vw - 16px)`, corps scrollable (`.np-desc-body`).
- [x] **Fermeture** : bouton **✕** en haut à droite (`.np-desc-close`, header `.np-desc-head`) ou **Échap** (handler global `closeAllDescPopups` sur les 2 voies).
- [x] **État actif du bouton « ! »** : bascule `.is-active` (bleu) quand le popup est ouvert, retiré à la fermeture.
- [x] **Reconstruction propre par morceau** : l'ancien popup est supprimé (`c.npDesc.remove()`), les boutons `#np-actions` vidés (`innerHTML=''`) si les informations affichées changent — aucun doublon entre voies A/B ni entre deux morceaux successifs.
- [x] **Positionnement** : popup placé près du bouton « ! » (bord droit, dessous ; bascule au-dessus si pas de place), clampé dans la fenêtre (8 px de marge).

**Pitfalls documentés :**
- ❌ Ne pas attacher le popup en descendant du deck (z-index local de la platine/analyser gagne).
- ❌ Ne pas toggler `el.style.display` pour mesurer la largeur avant l'affichage (écrase `.np-desc-visible`).

---

## 19.2 Métadonnées popup → cache disque + enrichissement MP3 (FIXÉ [x])

> 📌 **2026-08-25** — demande utilisateur : éviter les requêtes répétées upstream (chaque info récupérée UNE fois puis servie depuis le cache) et embarquer les infos du popup DANS le MP3 sauvé, dans la limite ~3 ko. Enquête d'abord : le cache disque MP3 existait déjà (`extractAudio` ne relance yt-dlp que si le fichier manque → pas de re-extraction "queue-leu-leu"), mais la description restait re-fetchée à chaque popup (cache mémoire serveur uniquement, perdu au redémarrage).

- [x] **`/api/meta/:id` (nouveau)** : métadonnées enrichies (titre, uploader, durée, vues, date ISO, description) avec **cache disque** `cache/meta/<id>.json` (TTL 24 h, négatif 30 min, sérialisation + dédup en vol). 1re génération : oEmbed (rapide, ~0,15 s) + `yt-dlp --skip-download` pour vues/date/description (pas de téléchargement audio). Ensuite : lecture disque directe, **ZÉRO requête upstream** (~30 ms vérifié).
- [x] **`/api/streams/:id` enrichi** : renvoie désormais `views`, `uploadDate`, `description` (best-effort, jamais bloquant) → le client n'a plus à refaire `/api/description/:id` quand l'entrée cache les contient.
- [x] **MP3 du cache enrichi** : commentaire ID3 (COMM) `YTWM:{"id","title","uploader","duration","uploadDate"}` — **sans le nombre de vues** (décision utilisateur : inutile dans un fichier audio), sans thumbnail (déjà en APIC). Réécriture **binaire** du tag ID3 (ré-encodage zéro, `parseId3v2`/`setCommentJson`) : la **pochette APIC est conservée telle quelle** (un passage ffmpeg `-map 0:a` l'aurait droppée). Garde-fou taille ≤ 3 ko.
- [x] **Enrichissement en tâche de fond** : au 1er `/api/audio/:id` d'un MP3 déjà en cache sans marqueur `YTWM:`, le serveur répond avec le fichier actuel puis l'enrichit en arrière-plan (idempotent via `hasMetaStamp`). mtime du cache inchangé → **aucune re-extraction**.
- [x] **Frontend** : `buildStreamEntry` (`js/piped-streams.js`) propage `views`/`uploadDate`/`uploadDateLabel` (formateur français `formatFrenchDate` exporté)/`description` ; `js/search.js` affiche vues/date/description du popup **depuis l'entrée cache** → **zéro requête réseau** au survol une fois le morceau chargé. `fetchDescription` consulte le cache PipedStreams avant tout fetch.
- [x] **Tests** : `/api/meta` — 2e appel ~30 ms, réponse identique (diff 0) ; MP3 enrichi sur un morceau déjà en cache — APIC 11 681 o conservée, COMM 149 o avec JSON valide, durée fichier inchangée (230,77 s), `ffprobe` lit `TAG:YTWM`. Serveur arrêté après validation.

---

## 19.3 Préchargement des descriptions de recherche [x]

- [x] `js/search.js` affiche les premiers résultats sans attendre le `POST /api/prefetch`. La requête authentifiée n’envoie que les IDs (20 maximum par lot), jamais la clé API YouTube.
- [x] `server/server.js` garde une file de fond de 40 IDs maximum, déduplique les demandes et réutilise les caches. Une seule tâche de préchargement à la fois, avec 5 démarrages par minute par défaut. `PREFETCH_MAX_PER_MIN` règle ce budget de tâches, pas le nombre de requêtes HTTP internes ; `PREFETCH_ENABLED=0` le désactive. Le worker n’entame pas de tâche si une extraction audio ou une récupération de métadonnées est en attente ou en cours ; en cas de limitation amont ou de rejet anti-bot, il vide le lot et attend cinq minutes avant de reprendre.
- [x] Seules les métadonnées sont préparées (`yt-dlp --skip-download`). Le survol reste utilisable à la demande et réutilise la description préchargée quand elle est prête. Régressions : `test_search_panel.js`, `test_description_prefetch.js`.

## 19.4 Bandeau et sauvegarde locale communs aux modes DJ et YouTube [x]

- [x] Le bandeau reçoit le titre du résultat dès la sélection. En IFrame, il ignore les métadonnées d’une vidéo précédente et peut se replier sur `GET /api/video-info/:id` (cache ou oEmbed, sans yt-dlp). Sans titre, il affiche « Titre indisponible », pas l’ID. Les statuts « Préparation… », progression et erreur de chargement audio s’affichent à part en DJ.
- [x] **Load local** est réservé au mode DJ ; **Save local** est visible dans les deux modes et actif uniquement pour un MP3 terminé en cache. `HEAD /api/download-ready/:id` contrôle sa présence, sans corps ni extraction : `200` si le MP3 est prêt, `204` s’il est absent ou en préparation, sans erreur fantôme dans la console. Le client ne relance plus ce contrôle une fois le MP3 confirmé ; `GET /api/download/:id` copie le fichier ou renvoie 404 si le cache ne le contient plus, sans interrompre la lecture ni lancer yt-dlp.
- [x] `js/mp3-filename.js` partage les mêmes règles de nommage entre navigateur et serveur : `<titre>-<artiste>.mp3`, `<titre>.mp3` sans artiste et `audio-<id>.mp3` sans titre. Le bouton réutilise les métadonnées du bandeau.
- [x] Un seul chemin de sauvegarde pour les deux modes : réponse locale authentifiée, Blob et lien `<a download>`. Le gestionnaire de téléchargements du navigateur écrit le fichier ; l’application n’utilise plus `showSaveFilePicker` ni `createWritable`. Le choix du dossier dépend des réglages du navigateur.
- [x] Régressions : `test_now_playing.js`, `test_local_save.js`. Mesure Chromium en dossier de test : 129 Mo copiés en 389 ms, SHA-256 identique au MP3 en cache. Le temps dépend du navigateur et du dossier de destination.

---

## 20. Plan d'implémentation (ordre suggéré)

| Phase | Section | Description | Risque | Statut |
|-------|---------|-------------|--------|--------|
| 1 | 0 | Recherche & validation CORS | 🔴 Critique — tout dépend de ça | ✅ |
| 2 | 1 | Client Piped Streams | 🟡 Modéré | ✅ |
| 3 | 2 | Moteur audio Web Audio | 🟡 Modéré | ✅ |
| 4 | 3 | Lecteur audio Piped | 🟡 Modéré | ✅ |
| 5 | 5 | Crossfader Web Audio | 🟢 Faible (modif mixer.js) | ✅ |
| 6 | 4 | Abstraction dual mode | 🟢 Faible | ✅ |
| 7 | 6 | EQ + filtre DJ | 🟡 UI + DSP | ✅ |
| 8 | 8 | Visualisation (spectre/waveform) | 🟢 Faible | ✅ |
| 9 | 9 | BPM & beatmatch | 🔴 Complexe (algo) | ✅ |
| 10 | 7 | Pitch / tempo | 🟢 Faible | ✅ |
| 11 | 10 | Cue & loop | 🟢 Faible | ✅ |
| 12 | 11 | Scratch / platine vinyle | 🔴 Complexe (buffer + mémoire + UI) | ✅ |
| 13 | 12 | Migration progressive & fallback | 🟡 Intégration | ✅ |
| 14 | 13 | UI/UX DJ | 🟡 CSS + HTML | ✅ |
| 15 | 14 | Gestion erreurs | 🟡 Robustesse | ✅ |
| 16 | 15 | Gain sliders + UI | 🟢 Faible (HTML/CSS) | ✅ |
| 17 | 16 | Config | 🟢 Faible | ✅ |
| 18 | 17 | Tests | 🟡 Validation | ~ |
| 19 | 18 | Auto crossfade | 🟢 Faible (config + UI checkbox) | ✅ |
| 20 | 19 | Documentation | 🟢 Faible | ✅ |
| 21 | 17 | Repli/déploiement résultats recherche | 🟢 Faible (JS) | ✅ |
| 22 | 17.6 | Popups info hover résultats recherche | 🟢 Faible (HTML/CSS/JS) | ✅ |
| 23 | 19.1 | Bandeau now-playing enrichi (bouton YouTube ▶ + popup description « ! ») | 🟢 Faible (deck-controls.js + CSS) | ✅ |
| 24 | 19.2 | Métadonnées popup → cache disque (/api/meta + /api/streams enrichi) + enrichissement MP3 (COMM YTWM ≤ 3 ko, APIC conservée) | 🟢 Faible (server.js + piped-streams.js + search.js) | ✅ |
| 25 | 21 | Voice-Over micro (capture `getUserMedia` + slider balance musique ↔ micro, header `Permissions-Policy microphone=(self)`, persistance localStorage) | 🟢 Faible (audio-engine.js + app.js + index.html + server.js) | ✅ |
| 26 | 19.3 | Préchargement borné des descriptions, hors du chemin d’affichage | 🟡 Réseau / quotas | ✅ |
| 27 | 19.4 | Bandeau fiable et téléchargement du MP3 en cache dans les deux modes | 🟡 Intégration | ✅ |
| 28 | 10.3 | Sauvegarde d’une boucle DJ en MP3 via « Save local » | 🟢 Découpe audio et métadonnées ID3 | ✅ |
| 29 | 17.7 | Résultats flottants et mixeur responsive dans les deux modes | 🟢 Interface | ✅ |
| 30 | 8.1 | Forme d’onde du séquenceur réutilisée dans le transport DJ | 🟢 Interface | ✅ |
| 31 | 23 | Séquenceur responsive, alignement de la grille et de la batterie | 🟡 Interface | ✅ |
| 32 | 24 | yt-dlp système rapide, commun à YouTube et SoundCloud | 🟡 Compatibilité d’extraction | ✅ |
| 33 | 25 | Mise en cache automatique du MP3 dans tous les modes + pourcentage dans « Save local » | 🟡 Extraction / file partagée | ✅ |
| 34 | 26 | Playlist persistante : popup, dépilement depuis les decks, ajout « + ajout » | 🟢 Interface + champ serveur optionnel | ✅ |
| 35 | 27 | Playlist : sauvegarde/chargement JSON (téléchargement navigateur) et cue de fin | 🟢 Interface + deux champs serveur | ✅ |
| 36 | 26.5 | Bouton « ♫ Playlist » dans l'en-tête : ouvrir la popup sans ajout préalable, badge du nombre d'entrées | 🟢 Interface | ✅ |
| 37 | 28.1 | Playlist : entrées locales (`src:'local'`) + champs `path`/`url`/`size` | 🟡 Un filtre de `load()` viderait la playlist | ✅ |
| 38 | 28.2 | Playlist : JSON v2, whitelist des champs, `items()` | 🟢 Faible | ✅ |
| 39 | 28.3 | `js/folder-library.js` : choix du dossier, scan audio, lecture JSON et résolution des fichiers | 🟡 File System Access | ✅ |
| 40 | 28.4 | Scanner dans le navigateur, puis synchroniser le remplacement avec la playlist serveur | 🟢 Interface | ✅ |
| 41 | 28.5 | `AudioEngine.rampCrossfade` + `Mixer.setCrossfade` | 🟡 Courbe audio programmée | ✅ |
| 42 | 28.6 | `js/playlist-mix.js` : alternance A/B, preload, garde-fous | 🔴 Machine à états + timing | ✅ |
| 43 | 28.7 | Boutons ▶/■, ligne d'état, entrée locale dans la popup | 🟢 Interface | ✅ |
| 44 | 28.8 | Durée de fade configurable + cas d'erreur | 🟢 Faible | ✅ |
| 45 | 28.9 | Tests unitaires (mix, dossier, store) + passe navigateur | 🟡 Validation réelle | ✅ |
| 46 | 29 | Internationalisation FR/EN : sélecteur, catalogues JSON, messages API et mini-skill d’ajout de langue — tâches détaillées dans `il8n-plan-fr-en.md` | 🟡 Transverse (interface/API) | [~] |
| 47 | 28.10 | Lecture manuelle d'une ligne ▶ : sans verrou, erreurs locales remontées, racine des MP3 résolue depuis la playlist, nom et chemin affichés, aucune invite de permission | 🟢 Interface | ✅ |
| 48 | 30 | Couverture des tests : outillage V8, attribution jsdom, orchestration `app.js`, moteur audio, serveur — détail et chiffres dans `improve-test-coveraga.md` | 🟡 Transverse (tests) | [~] |
| 49 | 28.11 | Morceau en cours surligné dans la playlist (▶ manuel compris), sans nouveau CSS | 🟢 Interface | ✅ |
| 50 | 31 | Recherche dans la playlist : filtre client (titre, nom de fichier, chemin, ID), compteur, Échap — détail dans `search-playlist-feature.md` | 🟢 Interface | ✅ |
| 51 | 32 | Vignettes des MP3 locaux : pochette ID3 (APIC) chargée à la demande pour les lignes visibles, note ♪ en repli — `ID3.pictureUrl` partagé | 🟢 Interface | ✅ |
| 52 | 33 | Fiche technique du fichier dans le popup d'identification : codec, débit, échantillonnage, canaux, durée, tags et pochette — `js/audio-info.js`, affichée quel que soit le résultat | 🟢 Interface | ✅ |
| 53 | 33.1 | Identification ouverte à tous les formats audio locaux (WAV, FLAC, Ogg, M4A…) : bouton 🔎, `/api/identify` et lecture bornée à 16 Mio ; écriture des tags toujours réservée aux MP3 | 🟢 Interface / 🖧 Back-end | ✅ |
| 54 | 34 | Fiche technique du flux dans le popup « ! » du bandeau titre : MP3 en cache décrit par `js/audio-info.js` (module dual) via `GET /api/audio-info/:id`, sous la description | 🟢 Interface / 🖧 Back-end | ✅ |
| 55 | 35 | Fixtures audio réelles versionnées dans `tests/samples/` (MP3 + WAV) et `test_identify_samples.js` : identification rejouable sans volume externe, WAV identifié de bout en bout, `SKIP` si fixture absente | 🟢 Tests | ✅ |
| 56 | 36 | Édition complète des métadonnées après identification : champs toujours éditables, tags réécrits, pochette remplaçable, nouveau nom + suppression de l'ancien fichier | 🟢 Interface / 🖧 ID3 | ✅ |
| 57 | 37 | Case d'inclusion par entrée de playlist (cochée par défaut) : entrée conservée mais ignorée par le mix et par la tête de playlist | 🟢 Interface + champ serveur | ✅ |
| 58 | 38 | Case globale d'inclusion : coche/décoche en lot uniquement les lignes visibles du filtre de playlist | 🟡 Interface + écriture atomique serveur | [ ] |
| 59 | 28.12 | Enchaînement sans trou : silence de tête mesuré (plafond 30 s), fin réelle détectée par le spectre avant le cue de fin, bascule anticipée, bornes réécrites dans l'entrée de playlist avec le drapeau `cueFit` | 🟡 Client (mesure audio + machine à états du mix) + deux champs serveur | [~] |
| 60 | 39 | Métadonnées du fichier d'une entrée de playlist : clic sur la vignette ou le titre, fiche technique rendue par le module partagé `js/audio-info.js` | 🟢 Interface | ✅ |
| 61 | 28.13 | Créer une playlist depuis un dossier : tous les sous-dossiers scannés (aucune limite de profondeur), résolution des chemins imbriqués (un seul parcours de répertoires) | 🟢 Interface (File System Access) | ✅ |
| 62 | 28.14 | Lecture forcée pendant le mix : `handoff`/`adopt`/`release`, morceau demandé en tête de liste, fondu vers lui, enchaînement qui reprend au suivant, mix jamais désarmé | 🟡 Machine à états du mix + câblage `app.js` | ✅ |
| 63 | 36.6 | Fenêtre d'identification : la correspondance trouvée est du texte sélectionnable (plus de menu déroulant), lignes cliquables seulement quand AcoustID en propose plusieurs | 🟢 Interface | ✅ |
| 64 | 40 | Identification : signature prise au cue / au premier son entendu (fenêtre de 12 s découpée par ffmpeg) et contre-vérification AcoustID systématique (confirmation ou piste supplémentaire) | 🟡 Client (mesure de niveau) + serveur (ffmpeg, AcoustID) | ✅ |
| 65 | 41 | Fiche info commune à tous les decks et lignes de playlist ; résultats Identify en dessous des métadonnées, lecture des commentaires ID3/Vorbis et export MP3 enrichi sans modifier le cache | 🟡 Interface + parseur ID3 + serveur export/identification | ✅ |
| 66 | 28.15 | Lancer le mix démarre sur le morceau déjà en lecture quand il appartient à la playlist (A ou B), sinon sur la première entrée cochée | 🟡 Machine à états du mix | ✅ |
| 67 | 28.16 | Aucune limite de durée pour un fichier local : le validateur `loadedmetadata` de 30 minutes est retiré, l'album de 48 minutes se charge | 🟢 Client (lecteur local) | ✅ |
| 68 | 28.17 | En-tête des fenêtres fixe pendant le défilement : titre et ✕ toujours visibles sur une longue fiche de métadonnées | 🟢 Interface | ✅ |
| 69 | 42.1 | Détection des points de montage mémorisée 30 s : `detectRoot()`/`rootForPaths()` ne relancent plus un scan de `/Volumes`, `/media`, `/run/media`, `/mnt` à chaque requête | 🟢 Back-end (cache mémoire) | ✅ |
| 70 | 42.2 | Helpers `lsGet`/`lsSet`/`lsRemove` + `byId()` mémorisé dans `js/app.js` : fin du motif try/catch localStorage dupliqué et des `querySelector` répétés des contrôles d'en-tête | 🟢 Interface (refactor) | ✅ |
| 71 | 42.3 | Règles de chemin (`server/paths.js`) et table MIME (`AUDIO_MIME` dans `server/media.js`) partagées par `library.js` et `queue-store.js` | 🟢 Back-end (refactor DRY) | ✅ |
| 72 | 42.4 | Écritures de `cache/queue.json` regroupées (50 ms) : une rafale de mutations produit une seule écriture atomique | 🟡 Back-end (persistance) | ✅ |
| 73 | 43.1 | Popup Playlist : la tête du mix est mise en évidence (barre bleue `is-mixing`) même hors des 120 lignes construites, et l'ouverture de la popup aligne le morceau en cours en tête de liste | 🟢 Interface (rendu par tranches) | ✅ |
| 74 | 43.2 | Champ de recherche verrouillé pendant le mix (champ et ✕ désactivés, infobulle, `setQuery` refuse) : `>>` et les bandeaux Playlist ne peuvent plus annoncer une suite hors du périmètre figé | 🟢 Interface + i18n | ✅ |
| 76 | 46 | Optimisation de la playlist, phases 0-3 : filet navigateur (6 invariants), structure demandée au serveur (`POST …/chapters/resolve`), enveloppe d'appel typée + avis d'échec avec reprise, une seule identité (`entryKey`) et trois espaces d'index nommés — plan et mesures dans `optimize-playlist.md` | 🟡 Transverse (popup + mix + transport) | [~] |
| 75 | 45 | Pistes de compilation dans la playlist : structure sur l'entrée (`CHAP`/`CTOC`, YouTube, description), lignes déployées, lecture au cue sans rechargement, piste en cours mise en avant, enchaînement automatique sur l'autre voie en fondu | 🟡 Lecteur (bornes, fondu, chaîne) + une entrée existante | ✅ |

---

## 23. Mise en page responsive du séquenceur [x]

- [x] **Grille et piste audio** (`sequencer.html`, `css/sequencer.css`) : chaque instrument reste aligné avec ses 16 pas. Sur écran large, la forme d’onde s’aligne sous les pas et les commandes restent à gauche. Sur téléphone, seuls les pas défilent horizontalement ; les instruments restent visibles.
- [x] **Batterie interactive** (`.drum-kit-stage`, `.drum-pad`) : l’image conserve ses proportions et les zones de frappe leurs positions et tailles relatives. La scène s’aligne sous les pas sur écran large et prend toute la largeur utile sur téléphone.
- [x] **Menu supérieur** (`#sequencer-header`, `.transport-controls`) : les commandes passent sur plusieurs lignes. Les menus de rythmes, de presets et de sons se repositionnent dans la fenêtre lors d’un redimensionnement.
- [x] **Validation** : Chromium à 320, 390, 768, 1024 et 1440 px avec contrôle de l’alignement, des débordements, des menus, des zones de frappe et de la forme d’onde avec MP3. `npm run check:syntax` et `npm test` passent. Aucun changement serveur.

---

## 24. Accélérer le yt-dlp système pour YouTube et SoundCloud [x]

Le mixer utilise déjà le `yt-dlp` du `PATH` pour les deux sources (`server/server.js:64`, `server/soundcloud.js`), sauf si `YTDLP_BIN` est défini. La nightly autonome avait été installée sur le Mac pour réparer YouTube (§1.1) ; elle n’est pas embarquée dans le mixer. Aujourd’hui, son démarrage coûte 8 à 10 s même pour `--version`, sans réseau. En comparaison, le paquet Python stable testé rend 20 résultats SoundCloud en ~2 s. Réduire la liste ou la paginer ne supprime pas ce démarrage.

- [x] `2026.11.23` via pipx, vérifié hors cache avec le serveur de test : 20 résultats SoundCloud en 2,1 s (2 ms en cache), métadonnées des deux sources, MP3 valides servis en HTTP `206` pour YouTube et SoundCloud.
- [x] Le serveur est seul à vérifier l’exécutable (`YTDLP_BIN`, sinon `PATH`). Les guides ne prescrivent plus la nightly autonome et `install.bat` ne remplace plus un yt-dlp présent.
- [x] `npm run check:syntax`, `npm test` (19/19) et lancement macOS vérifiés. Les scripts Windows ont été relus, pas exécutés sur ce Mac.

Au prochain lancement normal, `start.sh` et `start.bat` choisissent le yt-dlp local de pipx s’il est présent. Un `YTDLP_BIN` explicite reste prioritaire ; sinon, à défaut de pipx, le serveur utilise le `PATH`. Pour revenir au binaire du `PATH`, définir `YTDLP_BIN=yt-dlp`. Ni pagination, ni processus permanent, ni changement au séquenceur.

---

## 25. Mise en cache automatique du MP3 dans tous les modes + avancement dans « Save local » [x]

**Constat (état avant cette section).** Le MP3 n’est mis en cache que lorsque la voie passe par `/api/audio/:id`, c’est-à-dire en mode DJ. En mode YouTube (IFrame) et SoundCloud (widget), le son vient du lecteur distant : aucun appel à `/api/audio`, donc aucun MP3 en cache. `HEAD /api/download-ready/:id` répond alors `204` indéfiniment et « Save local » reste désactivé — impossible de sauver un morceau chargé dans ces deux modes. La progression d’extraction (`/api/progress/:id`) n’existe que pour YouTube et n’est interrogée que par le lecteur DJ.

**Comportement attendu.** Dès qu’un morceau distant (YouTube ou SoundCloud) est chargé dans une voie, quel que soit le mode, le serveur le met en cache en tâche de fond, une seule fois. Pendant ce téléchargement, le bouton « Save local » de la voie affiche une flèche vers le bas clignotante suivie du pourcentage (`⬇ 42 %`) et reste inactif ; à 100 % il redevient « 💾 Save local », actif.

- [x] **1 — Progression partagée YouTube + SoundCloud.** Extraire la `Map` de progression d’`extract.js` dans `server/progress.js` (`setProgress`, `getProgress`, `clearProgress`), clé = identifiant de cache (`<videoId>` pour YouTube, `sc.<id>` pour SoundCloud). `extract.js` garde son export `getExtractProgress` (alias) pour ne rien casser côté `server.js`.
- [x] **2 — Pourcentage réel côté SoundCloud.** `soundcloud.extract(id, file, onProgress)` reçoit un callback optionnel (no-op par défaut). L’extraction passe de `execFile` à `spawn` avec `--progress --newline` pour parser `[download] X%` comme le fait déjà YouTube (§1.2), plus deux jalons (`Analyse…` puis `Encodage MP3…`). Sans callback, comportement identique à aujourd’hui.
- [x] **3 — Route de préparation.** `POST /api/prepare/:id?src=yt|sc` : `200 {ready:true, percent:100}` si le MP3 est en cache, sinon démarre (ou rejoint) `extractRequestedAudio` sans servir le fichier et répond `202 {ready:false}`. Déduplication via `extracting`, erreurs loguées uniquement (le client suit la progression). `GET /api/progress/:id?src=yt|sc` accepte désormais un identifiant SoundCloud numérique et renvoie `ready`, ce qui évite un `HEAD` parallèle. Les deux routes vivent dans `server/routes/audio.js` (découpage du serveur du même jour) avec `server/progress.js` comme état partagé.
- [x] **4 — Déclenchement depuis le client, tous modes.** `js/local-save.js` : quand le `HEAD download-ready` répond `204` pour le morceau courant et que `updateNowPlaying` a fourni son `id`, appeler `POST /api/prepare` une seule fois par piste, puis interroger `/api/progress/:id?src=` toutes les 400 ms. Arrêt du polling dès que le fichier est prêt, après 10 réponses vides consécutives (~4 s : attente de file ou échec) ou au changement de piste. Côté serveur, l’entrée de progression est posée **avant** la file et la phase métadonnées (~10 s), sinon le client conclut à un échec alors que l’extraction est simplement en attente. Le morceau local (`sourceKind === 'local'`) et l’absence de serveur local restent hors périmètre.
- [x] **5 — Bouton « Save local ».**
  - Téléchargement : `⬇ 42 %` avec la flèche clignotante (`.save-dl-arrow`, `@keyframes` d’opacité) et bouton désactivé ; `⬇ …` tant que ni pourcentage ni phase ne sont connus.
  - Conversion MP3 : même emplacement, `⬇ MP3…` en teinte ambre (`.is-converting`), libellé serveur dans le `title` (`⏳ Encodage MP3…`). ffmpeg ne fournit pas de pourcentage fiable : la phase remplace le chiffre au lieu d’afficher un faux 99 %.
  - Prêt : `💾 Save local`, actif (comportement actuel inchangé).
  - Échec : retour à `💾 Save local` désactivé + `title` explicite ; le rafraîchissement périodique de 5 s retentera plus tard.
  - `Save loop` (§10.3) partage la même disponibilité et reste désactivé pendant le téléchargement.
- [x] **6 — Vérifier.** `npm run check:syntax`, `npm test` (dont `test_local_save.js` : un MP3 absent ne relance pas d’extraction au simple affichage du bandeau, et une préparation explicite fait passer le bouton en pourcentage puis en actif). En navigateur : charger un morceau YouTube puis SoundCloud en mode IFrame/widget, voir le pourcentage défiler dans le bouton, le MP3 apparaître dans `cache/audio/`, puis « Save local » produire le même fichier octet pour octet.

**Écueils.**
- ⚠️ Ne pas relancer `yt-dlp` à chaque tick de polling : le démarrage est dédupliqué côté serveur (`extracting`) et côté client (un seul `POST` par piste).
- ⚠️ Ne pas déclencher la préparation depuis le simple rafraîchissement périodique du bouton (sans `info`) : les tests et le démarrage à froid ne doivent pas lancer d’extraction sur un identifiant inconnu.
- ⚠️ Le téléchargement automatique consomme de la bande passante et du disque même si l’utilisateur ne sauvegarde pas : le cache reste borné par `cacheManager.prune`, comme en DJ.
- ⚠️ En mode SoundCloud, une piste *preview-only* est refusée par `extract` (§ source SoundCloud) : le bouton doit revenir à l’état désactivé, pas rester bloqué sur `⬇ …`.

**Vérification réelle (2026-12-04).** `npm run check:syntax` 84/84 et `npm test` 21/21 après le découpage du serveur (`server/routes/audio.js`). SoundCloud, extraction complète avec un `yt-dlp` factice : `POST /api/prepare` → `202`, puis `5 → 14 → 37 → 59 → 84 → 95 %` (téléchargement) et `97 %` (encodage), fichier servi identique au cache, second `prepare` → `200 {ready:true}`. YouTube avec le vrai `yt-dlp 2026.08.18` : `prepare` `202`, progression jusqu’à `ready`, MP3 de 4,5 Mo servi en `200` octet pour octet en 21 s, cache nettoyé ensuite. Chromium, chaîne réelle (serveur neuf + vrai `yt-dlp`) sur un morceau non caché : `⬇ …` pendant les métadonnées, puis `⬇ MP3…` avec la classe `is-converting`, puis `💾 Save local` actif ; avec une progression simulée, `⬇ 38 %` porte l’animation `save-dl-blink` et `aria-busy="true"`. Sur un morceau déjà en cache, le bouton s’active immédiatement sans extraction. Page chargée sans erreur console.

---

## 26. Playlist de la file d'attente (popup, dépilement, ajout)

**Constat.** `GET /api/queue` (commit `1679d1f`) renvoie déjà, pour chaque entrée, la position, l'identifiant, la source (`yt`/`sc`), le titre, l'uploader, la durée, la vignette, l'état de cache et la progression. Rien ne l'affichait côté client, et la seule gestion de liste visible était le bouton « Passer » de `.deck-msg-bar`, qui retirait la tête de la file de messages.

**Décision UI (état final).**

- Le bouton « Passer » est remplacé à droite de chaque barre de voie par un bouton **icône ☰ + badge** qui ouvre une **popup unique** partagée par A et B.
- Un libellé **PLAYLIST** précède la tête de liste, à gauche.
- La barre est alimentée par la **playlist persistée** (`GET /api/queue`), donc visible **au chargement de la page** même sans message en mémoire ; la tête des messages ne sert plus que de repli si la playlist est vide.
- Toute la fenêtre, **y compris celle qui a envoyé**, voit la tête et le badge se mettre à jour ; cliquer la tête charge la piste en pause au cue puis **la retire de la playlist** (dépilement).
- La popup liste vignette, titre, artiste, durée, cue, état de cache et poubelle. Aucun texte quand il n'y a rien à afficher (playlist vide ou serveur absent).
- Le bouton d'envoi des voies devient **« + ajout »** (sans icône) et alimente à la fois la file de messages et la playlist.

### 26.1 Serveur — `cueAt` optionnel sur la file

- [x] `server/queue-store.js` : `cueAt` (nombre fini ≥ 0, défaut `0`) accepté à `load()` et `add()`, conservé dans `entries`.
- [x] `server/routes/queue.js` : `normalizeItem` lit `raw.cueAt` (défaut `0`), `describe()` renvoie `cueAt`.
- [x] `tests/test_queue_playlist.js` : entrée ajoutée avec `cueAt: 37` relue après rechargement ; `0` par défaut sinon.

### 26.2 Client — popup, rendu et dépilement (`js/queue-panel.js`)

- [x] `index.html` : bouton `.deck-queue-btn` (icône ☰ + `.deck-queue-badge`) à la place de « Passer » dans les barres A et B ; libellé `.deck-msg-label` « Playlist » à gauche de `.deck-msg-btn` ; popup `#queue-modal` (`.modal` réutilisé, largeur 760 px, corps max 62 vh) ; script `js/queue-panel.js` avant `js/app.js`.
- [x] `window.QueuePanel = { init, open, close, refresh, add, top, take, isOpen, count }`.
  - `refresh()` : `GET /api/queue` ; rafraîchissements **coalescés** (`pendingRefresh`) pour qu'un DELETE déclenché pendant le polling ne soit jamais perdu.
  - `open()` : rendu des lignes, puis rafraîchissement toutes les 3 s tant que la popup est ouverte (progression de cache), arrêté à la fermeture.
  - `add(item)` : `POST /api/queue?duplicates=1` puis relecture immédiate.
  - `top()` / `take(index)` : tête de playlist et dépilement (DELETE + relecture ; les index se décalent).
  - Ligne : index, vignette 16:9 (repli `♪`), titre, artiste (`uploader`, repli `—`), durée, **cue**, état (`MP3` / `⬇ 42 %` / `—`), bouton **▶** sans texte (lance sur l'autre deck et fondu immédiat ; après fondu, reprend l'enchaînement au morceau choisi puis au suivant ; conserve l'entrée), poubelle. Rendu par `textContent`/`createElement`, jamais `innerHTML`.
  - Fermeture : ✕, backdrop, Échap. **Aucun texte d'erreur ni d'état vide** : corps vide et en-tête vide quand il n'y a rien.
- [x] `js/app.js` : `initQueuePanel()` câblé après `initDeckMessages()` ; `messageBarsRender` redessine les barres à chaque changement de compte ; la barre affiche la tête de playlist (titre, durée, cue) sinon la tête de message ; le clic dépile (chargement en pause au cue + `take`) et consomme le message miroir s'il existe.
- [x] `css/styles.css` : `.deck-msg-label`, `.deck-queue-btn`/`.deck-queue-icon`/`.deck-queue-badge`, popup `.queue-modal`, grille `.queue-row`, poubelle rouge au survol, empilement des métadonnées sous 720 px.
- [x] Aucune mention « file » dans l'UI : titre de popup « ♫ Playlist », libellés « Voir la playlist », « Ouvrir la playlist », « Retirer de la playlist ».

### 26.3 Envoi depuis les decks — « + ajout »

- [x] `index.html` : les boutons `.deck-msg-send` des voies A et B affichent **« + ajout »** (icône 📨 retirée), avec le survol « Ajouter la piste en cours à la playlist, au point de cue actuel ».
- [x] `js/app.js` : après `DM.send(...)`, construction de l'entrée (`queueItemFromMessage`, identifiant SoundCloud extrait de l'URL) puis `QueuePanel.add(...)` ; un échec playlist ne défait pas le message.
- [x] `DM.start({ onChange })` relit la file sur chaque événement SSE : le badge et la barre de la fenêtre émettrice suivent immédiatement.

### 26.4 Validation

- [x] `tests/test_queue_panel.js` (jsdom, `LocalAPI` factice) : rendu complet (vignette, titre, artiste, durée, cue, état), retrait + décalage d'index, `top()`/`take(0)`, ajout `add()` (POST `duplicates=1` puis relecture), popup vide sans texte, serveur absent sans erreur, Échap, badge. Enregistré dans `tests/run-all.js`.
- [x] `npm run check:syntax` (88/88) et `npm test` (23/23).
- [x] Navigateur (serveur de test `127.0.0.1:5432`, le 5400 tournait une build antérieure à la route) : rechargement de page avec playlist persistée → barre visible sans message, libellé « Playlist », « Salif Keita live at North Sea Jazz 2023… — 0:00 / 1:24:03 », badge à jour ; envoi depuis la voie A → tête et badge immédiats dans la même page ; popup 760 px à 800 px de large, 358 px à 390 px sans débordement ; serveur de test arrêté par PID.
- ⚠️ Le serveur 5400 doit être relancé pour exposer `GET /api/queue`.

### 26.5 Bouton d'en-tête — ouvrir la playlist sans ajout (2026-12-04)

**Constat.** La popup n'était atteignable que par `.deck-queue-btn`, bouton masqué tant qu'aucune piste n'était en file : charger un JSON dans une playlist vide était impossible sans ajouter d'abord un morceau.

- [x] `index.html` : bouton `#queue-open-btn` en tête de `.header-actions` (« ♫ Playlist »), avec badge `#queue-open-count`, `aria-haspopup="dialog"` et `aria-controls="queue-modal"`.
- [x] `js/queue-panel.js` : `els.openBtn` / `els.openCount` résolus dans `init()`, écoute du clic à côté de celle des `.deck-queue-btn` ; `notify()` met à jour le badge et le masque à zéro — même point de passage que `.deck-queue-badge`, donc le compteur suit aussi les ajouts faits pendant que la popup est fermée.
- [x] `css/styles.css` : `.header-btn-count` (pastille discrète alignée sur `.deck-msg-count`), avec `[hidden]` explicite.
- [x] Aucun changement serveur : la popup reste alimentée par `GET /api/queue`.
- [x] Vérifié sur le serveur déjà en écoute (5400, sans redémarrage) : clic → popup ouverte sur file vide (800 × 513), `Save` et `Load` actifs, `Load` déclenche bien `#queue-load-input` ; badge masqué à 0, « 3 » et bouton 84 → 110 px avec une file simulée de 3 entrées (`LocalAPI.fetch` substitué puis restauré, `cache/queue.json` intact) ; fermeture par ✕ et par Échap, réouverture par l'en-tête ; aucune erreur console.

### Hors v1

- Ajouter à la playlist depuis un résultat de recherche (hors « + ajout » du deck).
- Réordonner les entrées, sélection multiple + suppression groupée, « Vider la playlist ».
- Lancer une entrée de la popup dans un deck (le dépilement passe par le bouton de tête).

---

## 27. Playlist — sauvegarde/chargement JSON et cue de fin

**Constat.** La playlist ne quitte jamais le serveur (`cache/queue.json`) et une entrée ne porte qu'un point de départ (`cueAt`). Impossible d'archiver une setlist, de la rejouer sur une autre machine, ni de programmer un extrait borné.

**Décisions (KISS).**

- **Sauvegarde/chargement** : deux boutons dans l'en-tête de la popup playlist, `⬇ Save` et `⬆ Load` (le mot « JSON » n'apparaît que dans l'infobulle et l'`aria-label`, voir §27.5). Même méthode que « Save local » (§19.4) : le navigateur télécharge un fichier via un lien `<a download>` sur un Blob — pas de File System Access, pas de dossier géré par l'app. Le chargement passe par un `<input type="file">` caché et **ajoute** les entrées à la playlist existante (aucun effacement, doublons autorisés).
- **Cue de fin** : second slider dans la fenêtre d'ajout (`#msg-send-modal`), stocké sur l'entrée (`cueEndAt`, `0` = jusqu'à la fin du morceau) et affiché `début → fin` dans la popup et dans la barre de voie. Une piste chargée depuis la playlist avec un cue de fin **se met en pause** à cette position.

### 27.1 Serveur — `cueEndAt` optionnel

- [x] `server/queue-store.js` : `cueEndAt` (nombre fini ≥ 0, défaut `0`) accepté à `load()` et `add()`, conservé dans `entries`.
- [x] `server/routes/queue.js` : `normalizeItem` lit `raw.cueEndAt` (défaut `0`), `describe()` renvoie `cueEndAt`.

### 27.2 Fenêtre d'ajout — cue de fin

- [x] `index.html` : sous « Point de départ », un bloc « Point de fin » (`#msg-cue-end`, `#msg-cue-end-value`, boutons −5 s / +5 s / Fin, mention « fin du morceau » quand le curseur est au maximum).
- [x] `js/app.js` (`wireMessageSendButtons`) : le slider de fin suit la durée du morceau (même `max` que le départ), reste ≥ au départ (le départ remonte la fin si besoin, la fin ne descend pas sous le départ) ; `cueEndAt` est envoyé à `DM.send` et à `QueuePanel.add`. Au maximum, `cueEndAt = 0` (jusqu'à la fin).

### 27.3 Lecture — arrêt au cue de fin

- [x] `js/app.js` : `state.stopAt[deck]` posé au dépilement quand l'entrée a un `cueEndAt > cueAt`, remis à `null` au changement de morceau. Une seule boucle `requestAnimationFrame` (démarrée à la demande, arrêtée quand plus aucune voie n'a de borne) met la voie en pause dès que `currentTime` atteint la borne.

### 27.4 Popup playlist — boutons JSON

- [x] `index.html` : boutons `#queue-save-json` / `#queue-load-json` dans l'en-tête de `#queue-modal`, plus `<input id="queue-load-input" type="file" accept=".json,application/json" hidden>`.
- [x] `js/queue-panel.js` :
  - `serialize()` : `{ format: 'ytwm-playlist', version: 1, savedAt, items: [{ id, src, title, uploader, duration, thumbnailUrl, cueAt, cueEndAt }] }` — aucun champ d'état de cache ni index.
  - Sauvegarde : `Blob` + `URL.createObjectURL` + `<a download="playlist-AAAA-MM-JJ-HHMM.json">` puis révocation (même schéma que le MP3).
  - Chargement : `File.text()` → `JSON.parse` → tableau nu ou `{ items }` → entrées valides seulement (ID YouTube 11 caractères / SoundCloud numérique ≥ 6 chiffres) → `POST /api/queue?duplicates=1` en un lot → `refresh()`.
  - Aucun texte d'erreur dans la popup : un JSON illisible ou une entrée invalide est ignoré (`console.warn`), la playlist reste inchangée.
  - `serialize()` et `importJson(text)` exposés dans `window.QueuePanel` pour les tests.
- [x] `css/styles.css` : `.queue-file-btn` compact dans l'en-tête (aligné avant le compteur), `.queue-cue` élargi pour `début → fin`.

### 27.5 Validation

- [x] `tests/test_queue_panel.js` : colonne cue avec borne (`0:20 → 1:00`), `serialize()` (format, champs, absence d'index), `importJson()` (POST `duplicates=1`, relecture, lot invalide ignoré sans requête), sauvegarde (Blob + `<a download>` avec le bon nom), `cueEndAt` propagé de la barre.
- [x] `npm run check:syntax` puis `npm test`.
- [x] Navigateur : ajout d'une piste avec fin à 0:30, ligne `0:15 → 0:30`, dépilement → lecture en pause au cue, play, pause automatique à 0:30 ; `⬇ Save` télécharge le fichier, `⬆ Load` le recharge et la playlist double (doublons autorisés) ; aucune erreur console.

**Vérification réelle (2026-12-04).** `npm run check:syntax` 88/88 et `npm test` 23/23 (`test_queue_panel.js` : 57 assertions ; `test_queue_playlist.js` : 26). Navigateur, serveur de test `127.0.0.1:5432` (le 5400 tournait une build antérieure) : deux entrées `POST /api/queue` (YouTube `cueAt 42 / cueEndAt 150`, SoundCloud sans fin) → ligne `0:42 → 2:30` et `0:15`, boutons `⬇ JSON` / `⬆ JSON` visibles dans l'en-tête (758 px à 800 px, modale 358 px à 390 px sans débordement) ; `serialize()` renvoie `format: ytwm-playlist`, sans index ni état de cache ; `importJson(serialize())` → 4 → 8 entrées, JSON illisible ignoré sans requête ; curseur de fin ramené au départ (`60` → `120`) et mention « fin du morceau » au maximum. `cache/queue.json` restauré à son état d'origine, serveur de test arrêté.

**Renommage des boutons (2026-12-04).** `⬇ JSON` / `⬆ JSON` prêtaient à confusion : partout ailleurs la convention est verbe + objet (`📁 Load local`, `💾 Save local`, `⬇ Save loop`). Les libellés deviennent `⬇ Save` / `⬆ Load`, le mot « JSON » passant dans `title` et `aria-label` (ajouté au passage pour les lecteurs d'écran). Vérifié sur le serveur déjà en écoute (5400, sans redémarrage) : DOM servi `⬇ Save` / `⬆ Load`, 60 × 25 px dans un bandeau de 58 px, aucun débordement, handlers inchangés (`js/queue-panel.js` sélectionne par `id`, pas par le texte).

### Hors v1

- Remplacer la playlist au lieu d'ajouter lors d'un chargement (choix binaire dans l'UI).
- Import de playlists YouTube/SoundCloud natives (CSV, export de compte).

---

## 28. Mix autonome de la playlist (2 decks, crossfade continu, MP3 locaux)

**Constat.** La playlist est une liste de références distantes (`src: 'yt' | 'sc'` + `id`) rendue par
`js/queue-panel.js` ; elle ne joue que par dépilement manuel (`state.stopAt[deck]` bornant un extrait).
Aucun moteur ne l'enchaîne. Une entrée ne sait pas désigner un fichier sur disque, donc un dossier de
MP3 ne peut pas être une setlist. `Mixer` n'expose aucun setter de crossfade (`crossfade` /
`appliedCrossfade` sont des variables de closure) et `AudioEngine.applyCrossfade(p)` applique une
valeur immédiatement (`setTargetAtTime`, `RAMP_TC`) : rien ne sait ramper sur plusieurs secondes.

**Comportement visé.**

- `▶ Lancer le mix` dans l'en-tête de la popup playlist : joue, dans l'ordre, une **copie** de la
  playlist courante (rien n'est retiré : une setlist ne se consomme pas en la jouant), en alternant
  A → B → A …, avec un crossfade **equal-power de N secondes** (réglage, défaut 4 s, 1–15 s).
- Chaque entrée peut être un MP3 local (`src: 'local'`, `path` relatif au dossier de la playlist) ;
  au chargement, **priorité au fichier local** sur la référence distante.
- `📁 Depuis dossier` : réutilise le dossier déjà sélectionné (sinon le demande). Si un `playlist.json`
  existe à sa racine, il charge son contenu ; sinon le navigateur scanne tous les morceaux audio. Une fois
  construite localement, la liste remplace la playlist serveur ; aucun `playlist.json` n'est exporté sans
  l'action explicite **⬇ Save**.
- Le mix ne tourne que dans la fenêtre où il a été lancé, et **uniquement en mode DJ** (`piped`) :
  hors DJ, il bascule d'abord les deux voies (même chemin que `loadLocalFileOnDeck`) ou refuse.

**Décisions de cadrage (à ne pas rouvrir en cours de route).**

1. **Snapshot, pas de consommation.** `playlist-mix.js` fige la liste au démarrage (`{…}` copié depuis
   `QueuePanel.items()`). Supprimer une ligne dans la popup pendant le mix ne décale pas la lecture ;
   le compteur affiché est `i/n` du snapshot et cesse donc de correspondre à la popup.
2. **A est toujours la première voie.** Au démarrage le crossfader est ramené à `0` (A plein, B muet),
   sinon la première piste serait inaudible.
3. **Preload, pas de chargement à la volée.** Pendant que la piste N joue, la N+1 est déjà chargée en
   pause sur l'autre voie : l'extraction yt-dlp (10–15 s en cache miss) ne doit jamais tomber dans la
   fenêtre de transition.
4. **Fin de piste** = `cueEndAt` si `cueEndAt > cueAt`, sinon `getDuration()`. Le fade démarre à
   `fin − fadeSec`. `state.stopAt` reste inutilisé pendant le mix (c'est lui qui couperait la voie).
5. **Le mix n'ajoute rien d'autre au graphe audio.** Pas de nœud dédié : on écrit directement dans les
   `deckGain` existants via un nouveau `AudioEngine.rampCrossfade()`, et `Mixer` reste la seule source
   de vérité affichée du crossfader.

---

### 28.1 Entrées locales — `server/queue-store.js`, `server/routes/queue.js`

- [x] **`src: 'local'` accepté** : le filtre de `load()` (`queue-store.js:39`) passe de
      `(row.src === 'yt' || row.src === 'sc')` à `['yt', 'sc', 'local'].includes(row.src)`. Sans ça,
      un `cache/queue.json` contenant des MP3 locaux est **silencieusement vidé au redémarrage**.
- [x] **Champs d'entrée ajoutés**, normalisés à l'identique dans `load()`, `add()` et `normalizeItem()` :
      - `path` (chaîne, `''` par défaut) : chemin **relatif** au dossier de la playlist pour
        `src: 'local'` ; vide pour `yt`/`sc` (leur MP3 de cache est retrouvé par `id`, on n'écrit pas
        un chemin absolu serveur dans un fichier portable).
      - `url` (chaîne, `''` par défaut) : lien web d'origine quand la piste vient d'une URL directe ;
        conservé pour la provenance, utilisé en lecture seulement s'il passe le test de jouabilité (§28.8).
      - `size` (nombre, `0` par défaut) : taille du fichier local, pour refuser une réassociation de
        dossier qui ne correspond pas.
- [x] **`id` d'une entrée locale = `path`** : `find(id, src)` assure déjà la déduplication, et un chemin
      relatif est stable dans son dossier. Validation : `path` non vide, sans `..`, sans `/` initial.
- [x] **`describe()`** de `routes/queue.js` renvoie `path`, `url`, `size` (comme `cueAt`/`cueEndAt`),
      sinon la popup ne peut pas afficher ni exporter une entrée locale.
- [x] `MAX_ENTRIES` inchangé ; aucune route nouvelle.

### 28.2 JSON v2 — `js/queue-panel.js`

**Compatibilité obligatoire dans les deux sens** : une playlist `version: 1` (celle déjà produite par
`⬇ Save`) doit se charger **sans perte** puis se réenregistrer en **v2**. Aucun refus, aucune migration
manuelle, aucune demande de confirmation.

- [x] `serialize()` : `version: 2`, `folder: { name }` au niveau racine quand la playlist contient des
      entrées locales (sert à demander la réassociation au chargement), et par entrée
      `{ id, src, path, url, size, title, uploader, duration, thumbnailUrl, cueAt, cueEndAt }`.
      La whitelist reste explicite : jamais `index`, `cached`, `status`, `progress`. Champs absents
      (entrée héritée d'une v1) → `path: ''`, `url: ''`, `size: 0`, jamais `undefined`.
- [x] `normalizeImportRow()` : `src` accepte `'local'` (validation `path` ci-dessus, `id = path`).
      Le **format d'entrée v1 est un sous-ensemble strict** du v2 : une ligne
      `{ id, src, title, uploader, duration, thumbnailUrl, cueAt, cueEndAt }` est acceptée telle quelle,
      `path`/`url`/`size` prennent leur défaut. `cueAt`/`cueEndAt` continuent de venir des curseurs,
      pas d'un décalage.
- [x] `importJson()` : la **version n'est jamais un filtre**. Enveloppe `{ format, version, savedAt,
      items }`, tableau nu, `version: 1` ou `version: 2` → même chemin d'ajout
      (`POST /api/queue?duplicates=1`). Un fichier d'une version future (`version: 3`) est traité
      comme du v2 en ignorant les champs inconnus, pour ne pas bloquer une setlist récente.
- [x] **Re-sauvegarde après chargement v1** : `⬇ Save` relit `GET /api/queue` (donc l'état serveur, pas
      le fichier importé) et produit toujours du v2. Round-trip attendu : `v1 → import → Save` donne un
      fichier dont les `items` sont identiques champ pour champ, plus `version: 2`, `savedAt` et
      éventuellement `folder`.
- [x] `items()` exporté dans `window.QueuePanel` : copie superficielle des entrées pour le snapshot du
      mix (le module ne doit jamais écrire dans `state.items`).
- [x] Ligne de popup : une entrée locale affiche `♪ nom-do-fichier` + `Dossier` (au lieu du badge
      `MP3`/`⬇ %`), et son état « fichier trouvé / dossier non associé » (§28.3).

### 28.3 Dossier local — nouveau `js/folder-library.js`

Contrainte de départ : le navigateur ne lit pas un chemin arbitraire. Le parcours récursif utilise un
`FileSystemDirectoryHandle` obtenu par un geste utilisateur (`showDirectoryPicker`). Sans cette API,
`<input webkitdirectory>` donne les `File` lisibles en session ; aucun fichier n'est écrit dans le dossier.

- [x] `pick()` → `window.showDirectoryPicker({ mode: 'read' })` quand l'API existe ; sinon ouvre un
      `<input type="file" webkitdirectory multiple>` avec audio + JSON et adopte les fichiers via
      `webkitRelativePath`. Retourne `null` si l'utilisateur annule ou si le dossier ne contient ni audio
      ni `playlist.json`.
- [x] `scan(dirHandle)` → parcours récursif de `dirHandle.entries()`, extensions `.mp3 .m4a .wav .ogg
      .flac .aac .opus`, ignore `playlist.json`, borne à 2000 fichiers, tri naturel par chemin. Sur un
      handle, retourne `{ path, name, size: 0, file: null }` sans ouvrir les fichiers ; le fallback
      `webkitdirectory` garde les `File` déjà fournis par le navigateur.
- [x] `readPlaylist(dirHandle)` → lit `playlist.json` à la racine du dossier sélectionné, `null` s'il
      n'existe pas ; lit le `File` capturé par le repli `webkitdirectory` lorsque le handle n'existe pas.
- [x] `resolve(path)` → `dirHandle.getFile(path)` mémoïsé, `null` si le fichier a disparu. C'est cette
      fonction que la lecture appelle avant toute référence distante.
- [x] `associate(json)` → réassociation d'un dossier à une playlist importée : `pick()`, vérifie que
      les `path` des entrées s'y résolvent, retient le handle en mémoire pour la session.
- [x] `folderLabel()` → nom du dossier associé (affiché une fois dans l'en-tête, pas par ligne).
- [x] Handle conservé **en mémoire** ; persistance IndexedDB (`structuredClone` du handle) rendue
      optionnelle en fin de phase, avec repli explicite « Réassocier le dossier » si absente.

### 28.4 Création d'une playlist depuis un dossier

- [x] **Dossier** : réutiliser le dossier déjà sélectionné ; sinon ouvrir `pick()`.
- [x] **Priorité au JSON existant** : lire `playlist.json` à la racine ; s'il existe, charger son contenu
      dans la playlist locale en mémoire et l'indiquer. Ne pas scanner les MP3 dans ce cas.
- [x] **Sans `playlist.json`** : scanner tous les fichiers audio dans le navigateur, construire les entrées
      `{ src: 'local', id: path, path, size, title, uploader, duration: 0, cueAt: 0, cueEndAt: 0 }`.
- [x] **Remplacement** : construire et afficher toute la liste côté navigateur d'abord, puis remplacer la
      playlist persistée du serveur (`DELETE /api/queue`, suivis de POST en lots sous la limite JSON).
      Une playlist JSON vide valide vide le serveur ; JSON invalide ne le modifie pas.
- [x] **Pas d'export automatique** : ne pas créer/télécharger `playlist.json` dans le dossier. L'utilisateur
      choisit **⬇ Save** s'il veut aussi exporter un fichier JSON.
- [x] **Titre** : prendre le nom de fichier sans extension ; ne pas lire les contenus/ID3 pendant la
      construction. Avec 1 278 pistes USB, une lecture séquentielle de 512 Ko retarderait l'affichage ;
      `duration` reste `0` jusqu'au chargement dans un deck.
- [x] **Chemins locaux** : refuser les segments `.` / `..`, pas une sous-chaîne `..` dans le nom du
      morceau ; `MELKIOR...WEND.mp3` doit rester une entrée valide, tout en bloquant la traversée.
- [x] **Repli navigateur** : si `showDirectoryPicker` est absent, le même bouton ouvre le sélecteur
      `webkitdirectory`, collecte l'audio et un éventuel `playlist.json`, puis applique les mêmes règles.
      Le JSON existant et les MP3 sont lus en session ; annulation ou dossier sans audio/JSON ne change rien.
- [x] **Durée laissée à `0`** à la création : elle est renseignée à l'ouverture dans un deck
      (`getDuration()`), le mix ne s'appuie jamais sur `entry.duration`.
- [x] Résultat toujours visible : confirmation après remplacement par JSON ou scan, alerte si aucun audio
      ou si la lecture du dossier échoue. Un JSON invalide préserve la liste courante.

### 28.5 Crossfade programmable — `js/audio-engine.js` + `js/mixer.js`

- [x] **`AudioEngine.rampCrossfade(toP, seconds)`** : `cancelScheduledValues(now)` sur les deux
      `deckGain`, puis `setValueCurveAtTime()` avec 64 points equal-power (`cos`/`sin` de la progression
      linéaire en temps, mêmes formules que `deckGainFromP`). `seconds <= 0` → `applyCrossfade(toP)`.
      Met aussi `crossfadeP` à `toP` pour que les appels suivants restent cohérents.
- [x] **`Mixer.setCrossfade(p)`** (nouveau, exporté) : `stopStepping()`, `crossfade = appliedCrossfade
      = clamp(p)`, met à jour le slider `#crossfade`, `#xf-value-a` / `#xf-value-b`, puis
      `applyVolumes()`. Un seul point d'entrée programmatique, la souris garde son handler `input`.
- [x] Ne **pas** router le mix par `Mixer` pendant le ramp : les `setTargetAtTime` de `applyVolumes()`
      écraseraient la courbe. `Mixer.setCrossfade()` n'est appelé qu'au début et à la fin du fade.
- [x] `test_audio_engine.js` : la courbe est monotone, `t=0` → gains de départ, `t=seconds` → gains
      d'arrivée, somme des carrés ≈ 1.
- [x] **Recalage pendant la courbe** : `applyDeckGain` mémorise la fin de courbe (`chain.curveEndsAt`,
      posé par `rampCrossfade`) et, si un `setTargetAtTime` tombe encore dans la fenêtre, coupe la courbe
      sur place avec `cancelAndHoldAtTime` (repli `cancelScheduledValues`) avant de replanifier — plus de
      `NotSupportedError: setTargetAtTime(…) overlaps setValueCurveAtTime(…)` entre la fin du fondu et le
      `applyVolumes()` de `finishSwitch()`. Filet try/catch pour une courbe planifiée par un autre chemin.
      `tests/test_audio_engine_voice.js` : le mock `Param` refuse désormais le chevauchement comme le
      navigateur, et l'assertion « recalage en plein fondu » échoue sur le code d'avant.

### 28.6 Moteur de mix — nouveau `js/playlist-mix.js`

- [x] État : `{ running, order, idx, deck, fadeSec, timer, fading, expected: { A, B } }`.
- [x] `start()` : refuse une playlist vide ; force `piped` (`window.YTMixerApp.switchResolvedMode`,
      même chemin que `loadLocalFileOnDeck`) ; `Mixer.setCrossfade(0)` ; `load(0, 'A')` puis
      `playVideo()` ; `load(1, 'B')` **en pause** ; démarre un tick de 250 ms.
- [x] `load(index, deck)` : résolution dans cet ordre —
      1. `FolderLibrary.resolve(entry.path)` → `window.YTMixerApp.loadLocalFile(deck, file)`, puis
         `pauseVideo()` + `seekTo(cueAt)` (le fichier local démarre sinon tout seul) ;
      2. `entry.src === 'yt' | 'sc'` → nouveau `window.YTMixerApp.cueTrack(deck, {provider, id, url,
         title, duration}, cueAt)`, qui réutilise `onSearchSelect(deck, id, info, { cueAt })` (chemin
         cue-sans-lecture déjà en place, drapeau `pendingCue` one-shot) ;
      3. `entry.url` seul → tentative `loadVideoById` directe, marquée non jouable au premier échec.
      Ensuite : attendre `getDuration() > 0` (max 20 s) avant de considérer l'entrée prête.
- [x] `tick()` : pour la voie active seule, `fin = cueEndAt > cueAt ? cueEndAt : duration` ;
      `currentTime >= fin - fadeSec` et pas déjà en fade → `beginFade()`. Ignoré si la voie est en
      pause (un clic « Pause both » suspend le mix sans l'arrêter).
- [x] `beginFade()` : vérifie que la voie entrante est prête et chargée ; `playVideo()` sur la voie
      entrante **gain déjà à 0** ; attente ~150 ms (buffer + promesse `play()`) ; puis
      `AudioEngine.rampCrossfade(cible, fadeSec)` et `Mixer.setCrossfade(cible)` ; à `fadeSec`, la voie
      sortante est mise en pause, `state.stopAt[sortante] = null`, et la piste `idx + 2` est préchargée
      dessus.
- [x] **Bascule stricte** des valeurs : A→B ramène le crossfader à `100`, B→A à `0`. Jamais de valeur
      intermédiaire laissée en place.
- [x] `stop()` : annule la courbe (`rampCrossfade(current, 0)`), `pauseVideo()` sur la voie active,
      efface `expected`, arrête le tick, remet les boutons dans l'état initial.
- [x] **Garde-fous d'interruption** : arrêt propre si (a) l'utilisateur charge un autre morceau dans la
      voie active (`state.videoIds`/`localFiles` ≠ `expected`), (b) bascule de mode hors `piped`,
      (c) `AudioEngine.isScratchEngaged(deck)` vrai sur la voie active, (d) deux échecs consécutifs sur
      une entrée → entrée sautée, le mix continue avec la suivante.
- [x] Fin de playlist : la dernière entrée joue jusqu'à sa fin puis `stop()` (aucun fade vers le vide).
- [x] Exposer `window.PlaylistMix = { start, stop, isRunning, status, setFadeSec }` ; `status()` renvoie
      `{ index, total, deck, title, next }` pour la ligne d'état (aucun rendu dans ce module).

### 28.7 UI — `index.html`, `css/styles.css`, `js/app.js`

- [x] En-tête de `#queue-modal`, après `⬆ Load` : `▶ Lancer le mix` (`#queue-mix-start`) et
      `■ Arrêter le mix` (`#queue-mix-stop`, `hidden` au repos). Désactivé si playlist vide.
- [x] Une seule ligne d'état `#queue-mix-status` sous `#queue-totals` : `Mix 3/12 · A · titre — suite :
      autre titre`. Rien quand le mix est arrêté.
- [x] Lignes `is-mixing` / `is-next` (bordure de voie, teinte A/B) pilotées par `status()` ; classes
      retirées à l'arrêt. Aucun bouton supplémentaire par ligne.
- [x] `js/app.js` : `initQueuePanel()` appelle aussi `PlaylistMix.init({ onChange: renderRows })` ;
      `switchResolvedMode` et `onSearchSelect` appellent `PlaylistMix.stop()` si le mix tourne ;
      `YTMixerApp` expose `cueTrack`.
- [x] Entrée locale dans la popup : badge `Dossier` + état « introuvable » (grisé) quand aucun dossier
      n'est associé, avec `title` invitant à réassocier au lieu d'un texte d'erreur.

### 28.8 Réglage et erreurs

- [x] `js/config.js` : `STORAGE_KEYS.PLAYLIST_MIX_FADE_SEC = 'playlistMixFadeSec'`, `MIX_FADE_SEC_DEFAULT
      = 4`, `MIX_FADE_SEC_RANGE = [1, 15]`. Un seul champ numérique dans la modal Paramètres, section
      « Mix automatique » (pas de slider, pas de pourcentage).
- [x] Cas traités : entrée non jouable (extraction 502, SC *preview-only*, URL sans CORS) → sautée et
      comptée ; `getDuration()` jamais disponible → sautée après 20 s ; fichier local absent → repli sur
      la référence distante si elle existe, sinon saut ; voix déjà en lecture au démarrage → remplacée
      (action explicite de l'utilisateur, pas de confirmation) ; mode IFrame demandé pendant le mix →
      arrêt avant bascule.
- [x] Aucun nouveau message d'erreur permanent dans la popup : la ligne d'état porte le compteur
      `N ignorés`, comme le reste de l'UI playlist.

### 28.9 Validation

- [x] `tests/test_playlist_mix.js` (nouveau, `tests/run-all.js`) : `AudioEngine`/`Mixer` factices +
      horloge simulée + players factices exposant `playVideo/pauseVideo/getCurrentTime/getDuration/
      getPlayerState`. Couvre : alternance A→B→A, démarrage du fade à `fin − fadeSec`, `cueEndAt`
      prioritaire sur la durée, préchargement de la piste suivante, saut d'une entrée en échec,
      interruption par changement de piste, `stop()` qui annule la courbe, playlist d'une seule piste.
- [x] `tests/test_queue_playlist.js` étendu : entrée `src: 'local'` relue après redémarrage (avec
      `path`/`size`), refus d'un `path` contenant `..` ou absolu, round-trip `serialize()` v2 avec
      `folder`.
- [x] **Compatibilité v1** : fixture `tests/fixtures/playlist-v1.json` (fichier produit par la version
      actuelle de `⬇ Save`, deux entrées `yt`/`sc` avec `cueAt`/`cueEndAt`) → `importJson()` l'ajoute,
      puis `serialize()` renvoie `version: 2` avec des `items` **identiques champ pour champ** (plus
      `path: ''`, `url: ''`, `size: 0`), `savedAt` et sans `folder`. Variantes couvertes : tableau nu,
      `version` absente, `version: 3`, entrée v1 mêlée à une entrée locale.
- [x] `tests/test_folder_library.js` : scan audio récursif, résolution relative, lecture du `playlist.json`
      sous forme de handle et de FileList `webkitdirectory`, annulation et dossier vide sans perte de
      la sélection précédente.
- [x] `tests/test_queue_panel.js` : le bouton réutilise le dossier sélectionné ; scanne/construit en mémoire
      avant le DELETE, puis remplace le store serveur par le JSON ou les chemins audio scannés. Le test
      couvre les lots sous 256 KiB et confirme qu'un JSON invalide ne vide pas la playlist.
- [x] Navigateur avec arborescence réelle de `MUSIC_DIV3` (1 278 chemins), handle et API factices :
      `DELETE` n'arrive qu'après la construction complète ; deux POST synchronisent toutes les pistes,
      zéro `getFile()`/lecture ID3, liste visible en 0,11 s. Le serveur réel et son store restent intacts.
- [x] `npm run check:syntax` puis `npm test`.

**Vérification réelle (2026-12-05).** `npm run check:syntax` 92/92, `npm test` 25/25 (2 nouveaux
fichiers : `test_folder_library.js` 17 assertions, `test_playlist_mix.js` 27 assertions ; extensions
`test_queue_playlist.js` + `test_queue_panel.js` pour les entrées locales et le round-trip v1 → v2).
Ce qui n'est pas dans le doc initial et a été tranché à l'implémentation :

- **`start()` attend le préchargement** de la piste suivante avant de se résoudre. Sans ça, un fondu
  déclenché aussitôt (piste très courte) trouvait une voie entrante vide et arrêtait le mix.
- **`stop()` met en pause les deux voies engagées** (`expected` ou `ready` posé), pas seulement la
  voie active : au milieu d'un fondu, la voie entrante joue déjà, gain presque nul, et resterait
  audible après l'arrêt.
- **Un seul normaliseur de champs** dans `queue-store.js` (`pickFields`), partagé par `load()` et
  `add()`, pour qu'une entrée relue après redémarrage soit identique à celle écrite en session.
- **`Mixer.setCrossfade(p, {apply:false})`** : pendant la courbe, la valeur et le slider suivent mais
  les gains ne sont pas réécrits — un `applyVolumes()` écraserait `setValueCurveAtTime`. Son pendant
  existe côté moteur : si un recalage arrive malgré tout pendant la courbe (fin de fondu et
  `finishSwitch()` à quelques ms près), `applyDeckGain` interrompt la courbe en gardant la valeur
  atteinte (`cancelAndHoldAtTime`) au lieu de lever `NotSupportedError`.
- Le bouton d'en-tête reste `📁 Depuis dossier` ; il remplace la playlist par un `playlist.json` valide
  déjà présent, sinon par les morceaux audio scannés. Aucun fichier n'est écrit automatiquement ; export
  via `⬇ Save` uniquement.

Navigateur (serveur de test `127.0.0.1:5432`, arrêté par PID ; `cache/queue.json` intact, playlist
simulée via `LocalAPI.fetch` substitué) : 3 lignes rendues dont une entrée locale avec badge
`Dossier` et chemin en second ; `▶ Lancer le mix` → `■ Arrêter le mix`, ligne
`Mix 1/3 · A · Alpha — suite : Intro`, lignes `is-mixing` / `is-next` à 1 chacune, crossfader ramené à
`0` ; arrêt → ligne d'état vidée, classes retirées, bouton de lancement réaffiché. En-tête de popup
sans débordement (758 px de contenu pour 758 px disponibles). L'audibilité du fondu enchaîné reste à
vérifier à l'oreille dans un vrai navigateur : un Chromium headless ne décode pas le MP3.

**Correctifs (2026-12-05, après essai réel).** Le mix s'arrêtait « quand il voulait ». Causes
identifiées et corrigées dans `js/playlist-mix.js` :

- **Arrêt sur préchargement raté** : `beginFade()` appelait `stop()` dès que la voie entrante n'était
  pas prête (extraction lente, dossier non associé). Désormais `retryNext()` recharge la piste toutes
  les secondes et enchaîne dès qu'elle est prête ; le mix ne s'arrête plus.
- **Tick manqué** : quand l'onglet est throttlé ou qu'un seek saute le seuil, le morceau finissait tout
  seul et le tick ne voyait qu'une voie arrêtée. Le tick gère maintenant `getPlayerState() === 0`
  (fin de piste) et `currentTime >= fin`, et relance une voie restée à `CUED`/`UNSTARTED`.
- **Durée volatile** : `getDuration()` à 0 pendant un rebuffer bloquait l'enchaînement. La fin est
  mémorisée par voie au chargement (`state.fin`), plus relue à chaque tick.
- **Seek** : déplacer la position ne déclenche plus rien et n'arrête rien. Dépasser le cue de fin
  programmé (`cueEndAt`, `0` = fin du morceau) déclenche **l'enchaînement immédiat** sur l'autre voie,
  avec un micro-fondu de 0,35 s si la voie sortante joue encore (pas de clic).
- **Dernière entrée** : elle n'est jamais fondue vers le vide, l'arrêt n'a lieu qu'à sa fin réelle.
- **Bouton unique** `▶ Lancer le mix` / `■ Arrêter le mix` (`#queue-mix-toggle`, `aria-pressed`) : il ne
  change plus de place, l'état est visible par le libellé et la couleur.
- **Dossier manquant (corrigé)** : `start()` n'ouvre plus AUCUN sélecteur de fichiers. Le handle de
  dossier est mémorisé dans IndexedDB (`js/folder-library.js`, store `ytwm-folder/handles`) et restauré
  au démarrage ; `ensureAccess()` réutilise le handle si la permission est encore accordée, sinon la
  redemande dans le geste du clic. La playlist chargée au démarrage (persistée dans `cache/queue.json`)
  se joue donc directement avec ▶.
- **Association explicite** : quand des entrées locales ne sont pas résolubles, un bouton
  **📂 Associer le dossier** apparaît à côté de ▶ (`#queue-folder-link`). Il ne fait QUE retenir le
  dossier — aucun scan, aucune entrée ajoutée, aucune écriture — puis ▶ joue la liste existante.
  `📁 Depuis dossier` garde son rôle et remplace toute la playlist par le JSON présent ou, sans JSON,
  par les morceaux scannés ; l'identifiant de chaque entrée locale reste son chemin relatif.
- Sans dossier connu, `start()` affiche
  « MP3 locaux : associez une fois leur dossier (📂 Associer le dossier), puis ▶ joue la playlist telle
  quelle. » et abandonne après 5 échecs consécutifs plutôt que de parcourir 500 entrées locales.

Tests : `test_folder_library.js` couvre la mémorisation puis la restauration du handle au démarrage
(IndexedDB factice) et `ensureAccess()` sans dossier connu. Navigateur : handle factice → rechargement →
`ensureAccess()` retrouve le dossier sans sélecteur ; playlist réelle de 501 entrées locales → ▶ →
message + bouton d'association visible, clic → `pick()` une seule fois, dossier retenu, bouton masqué,
▶ → `Mix 1/501 · A · Morceau 1`.

Tests : `test_playlist_mix.js` couvre désormais le seek arrière neutre, le fondu à `cueEnd − fadeSec`,
l'enchaînement immédiat au-delà du cue, la fin de piste sans seuil vu et le préchargement lent non
bloquant.

- **MP3 du disque servis par le backend** (`server/library.js` + `routes/library.js` + `js/music-library.js`) :
  le navigateur ne peut pas lire `/Volumes/...` sans permission, le serveur local si. La playlist
  persistée se joue donc dès ▶, **sans sélecteur ni clé USB codée en dur**.
  - `GET /api/library` → `{ configured, name }` ; `GET /api/library/file?path=rel&t=<jeton>` →
    flux avec Range (l'élément `<audio>` ne peut pas porter d'en-tête, d'où `?t` comme pour le SSE).
  - Racine : `MUSIC_ROOT` / `limits.musicRoot` (POST `/api/config`) sinon le volume où se résolvent
    réellement les chemins locaux de la playlist persistée (`cache/queue.json`, relu au plus toutes
    les 10 s — c'est le seul indice fiable quand plusieurs disques contiennent de l'audio), sinon un
    seul volume contenant un `playlist.json`, sinon un seul volume avec de l'audio à sa racine ;
    **deux candidats = refus** (aucune supposition, aucun nom de volume codé en dur).
  - Sécurité : chemin relatif obligatoire (ni absolu ni `..`), extensions audio seules, `realpath` pour
    qu'un lien symbolique ne sorte pas de la racine. Tests : `tests/test_library.js` (20 assertions).
  - Le mix essaie le handle navigateur s'il existe, sinon l'URL du serveur. `folderMissing` n'est vrai
    que si aucune des deux sources n'est disponible.

Vérifié en vrai navigateur (serveur `PORT=5433 MUSIC_ROOT=/tmp/ytwm-music`, deux MP3 générés par ffmpeg) :
`▶` cliqué par un geste réel → `audio.src = /api/library/file`, `duration = 4 s`, `currentTime` avance,
lecture sans panneau de permission ; fondu de 1 s puis bascule sur la voie B (index 1) et arrêt en fin de
liste. `path=../etc/passwd` et `path=notes.txt` → 404, `01 - Intro.mp3` → 200 `audio/mpeg`,
`Accept-Ranges: bytes`.

### 28.10 Lecture manuelle d'une ligne ▶ [x]

- [x] Le triangle ▶ d'une ligne lit la piste sur la voie libre (fondu, puis reprise du mix) et **ne
      dépile pas** l'entrée. **Aucun verrou** : les ▶ restent cliquables pendant un chargement et un
      second clic remplace la piste en cours (l'application garde la dernière sélection). Le
      `waitForPlayerPlaying` de 20 s et le `rowPlayPending` global ont été retirés : une piste qui ne
      démarre pas s'affiche dans le bandeau de la voie (`onError`), elle ne gèle plus la popup.
- [x] Entrée locale : le chemin est vérifié (`HEAD /api/library/file`) avant chargement. Un 404 donne
      « Fichier absent de MUSIC_DIVx. Associez le dossier de la playlist. » et rend visible
      **📂 Associer le dossier** ; une erreur du lecteur (`onError`) s'affiche sur-le-champ.
- [x] Playlist construite depuis un dossier : la liste est relue après les POST et comparée avant
      d'annoncer la synchronisation ; sinon la liste locale reste affichée avec
      `playlist.folderServerFailed`.
- [x] **Affichage** : une piste locale montre le **nom du fichier** en titre et son **chemin relatif**
      dans la ligne de mode (`Fichier local · Album/01 - Titre.mp3`) au lieu du seul libellé
      « Fichier local ». Le chemin vient du paramètre `path` de l'URL servie ; un fichier choisi dans
      le navigateur n'affiche jamais un chemin périmé.
- [x] **Aucune invite de permission** : `FolderLibrary.ensureAccess({ allowPrompt: false })` est
      utilisé quand `MusicLibrary` sert déjà les fichiers (lecture d'une ligne et démarrage du mix),
      pour ne plus déclencher « Voir et modifier les fichiers » sur le dossier associé.
- [x] **Racine des MP3 résolue depuis la playlist** : `detectRoot()` interroge d'abord `rootForPaths()`,
      qui note chaque volume monté sur le nombre de chemins de `cache/queue.json` réellement résolus
      (`resolveFile`, donc `realpath` compris) et retient le meilleur. Quand deux disques contiennent de
      l'audio, le nom du volume ne dit plus rien : c'est la playlist qui désigne la racine. Aucun nom de
      volume codé en dur, refus inchangé si aucun chemin ne se résout.
- [x] Tests : `test_queue_row_play.js` (erreur locale remontée, association visible),
      `test_queue_panel.js` (aucun verrou : les ▶ restent cliquables et un second clic remplace la
      piste, readback en échec), `test_audio_player.js` (nom + chemin,
      pas de chemin périmé), `test_folder_library.js` (zéro `requestPermission` sans backend).
- [x] `npm run check:syntax` (100/100), `npm test` (29/29), `npm run i18n:check`.

### 28.11 Morceau en cours surligné dans la playlist [x]

- [x] `QueuePanel.setNowPlaying(deck, track)` : `app.js` l'appelle depuis `updateNowPlaying`, donc la
      ligne est surlignée aussi bien après un ▶ manuel qu'au démarrage du mix ou au chargement d'un deck.
      L'identité est le **chemin relatif** pour un MP3 local, l'`id` pour une référence `yt`/`sc` — jamais
      le titre, qui peut être dupliqué.
- [x] **Aucun CSS nouveau** : la ligne reprend la teinte existante `.queue-row.is-mixing` (bordure de
      voie) ; le badge `.queue-now` a été écarté. Pendant le mix, c'est toujours `renderMixUi()` qui
      commande `is-mixing`/`is-next` (le préchargement de la piste suivante ne doit pas être surligné).
- [x] Mise à jour sans re-rendu : `applyNowPlaying()` ne parcourt que les `.queue-row` déjà rendues
      (une playlist de 1 273 entrées n'est pas reconstruite à chaque morceau) et n'agit que si le mix
      est arrêté.
- [x] Tests : `test_queue_panel.js` — surlignage d'une ligne par voie, absence de surlignage des autres
      lignes, retrait quand la voie est vidée.
- [x] `npm run check:syntax` (100/100), `npm test` (29/29).

### 28.12 Enchaînement sans trou — son mesuré autour du cue de départ et de la fin [~]

**Constat.** Le mix enchaîne aujourd'hui sur des bornes **théoriques** : `endOf()` renvoie `cueEndAt` ou
la durée du fichier, et `tick()` lance le fondu à `fin − fadeSec` (`js/playlist-mix.js:398`). Aucune
mesure du signal n'intervient. Trois trous en résultent :

1. Une piste dont la musique s'arrête 6 s avant la fin du fichier (fade-out, silence, padding MP3) fait
   démarrer le fondu **dans le vide** : la sortante est déjà muette, le fondu ne s'entend pas et la
   suivante arrive à plein volume après un blanc.
2. Une piste dont le début (au cue ou non) est silencieux — intro parlée, respiration, silence de tête —
   consomme le fondu **en silence** : le trou perçu est égal à ce silence de tête.
3. Quand le lecteur signale la fin (`ps === 0`) ou quand le tick de 250 ms découvre `t >= fin`, la
   bascule part avec `leadMs` (150 ms) + un tick de retard : ~0,4 s de blanc incompressible, davantage
   si un préchargement a été retenté (`retryNext`).

**Comportement visé.** Mesurer la hauteur du son **là où les bornes comptent** — autour du cue de départ
de la piste entrante, et autour de la fin de la piste sortante — puis placer le départ de la suivante et
le fondu sur les zones réellement audibles. Dès que la sortante n'émet plus de son, l'enchaînement part
sans attendre un fondu dans le vide.

**Objectif et tolérance.** L'objectif est de **supprimer les blancs**, pas d'atteindre une précision
d'horloge : perdre jusqu'à ~1 s de musique par enchaînement est acceptable, couper un blanc de 6 s ne
l'est pas. Tous les réglages ci-dessous sont calibrés dans cet esprit — aucun n'a besoin d'être affiné
sous la seconde, et aucun test ne doit exiger mieux que ±1 s sur le comportement du mix.

**Décisions de cadrage (à ne pas rouvrir en cours de route).**

1. **Mesurer, pas deviner.** Deux mesures bornées par entrée :
   `headSilence` = durée, depuis le cue, avant le premier son **soutenu** (RMS) ;
   `audibleEnd` = dernière position **encore musicale** avant la fin, détectée sur le **spectre** et non
   sur le seul niveau (§28.12.4). Aucune extrapolation.
2. **Seuil et fenêtres** : trames de 64 ms (FFT 1024, hop 512, 8 kHz), seuil `MIX_SILENCE_DB`
   (−45 dBFS), un silence n'est retenu que s'il dure ≥ `MIX_SILENCE_MIN_SEC` (0,25 s) — en dessous c'est
   un creux musical, pas un trou. Le silence de tête sauté est plafonné à **30 s**
   (`MIX_SILENCE_HEAD_MAX_SEC`) : au-delà, l'intro est voulue et le cue demandé est respecté.
3. **Aucun décodage complet supplémentaire, aucune requête.** L'enveloppe grossière vient des pics déjà
   calculés pour le tracé d'onde (`AudioEngine.decodePeaksProgressive`, 600 barres) ; la précision vient
   de fenêtres de `MIX_SILENCE_MEASURE_SEC` (12 s, tête) et `MIX_TAIL_WINDOW_SEC` (45 s, fin) décodées en
   8 kHz via `Mp3Slice.sliceMp3Window`, exactement comme le tracé progressif. Zéro appel serveur, zéro
   second téléchargement.
4. **Le mix reste seul décideur du temps.** La mesure produit des **positions**, jamais des actions :
   `loadEntry()` et `tick()` de `js/playlist-mix.js` restent les deux seuls endroits qui décident.
5. **Dégradé, jamais bloquant.** Mesure impossible (buffer trop gros, format non sécable, décodage en
   échec, module absent) → comportement actuel à l'identique. Un mix ne s'arrête jamais à cause d'une
   mesure.
6. **Les bornes mesurées sont persistées.** `cueAt`/`cueEndAt` de l'entrée de playlist sont réécrits
   (`PATCH /api/queue/:index`) avec `cueFit: true` : une seule mesure par morceau, pour toutes les
   exécutions suivantes (§28.12.7). Un réglage manuel remet `cueFit: false`.

#### 28.12.1 Nouveau module `js/track-silence.js` [x]

- [x] API : `measure({ key, cueAt, endAt, duration, deck })` → `{ headSilence, audibleEnd,
      tailSilence, measured: 'exact' | 'peaks' | 'none' }` ; `get(id)`, `measureId(key, cueAt, endAt)`,
      `keepBuffer(voie, buffer, durée)`, `dropBuffer(voie)`, `setPeaks(voie, pics, durée)`, `clear(voie)`.
      Le buffer et les pics sont indexés par **voie** (la mesure suit le chargement de la piste sur cette
      voie) ; l'identité de piste + bornes reste dans l'id de mesure.
- [x] `analyseSamples(samples, rate, startSec)` → trames `{ t, db, centroid, highRatio }` : une seule
      analyse sert la tête (RMS par trame) et la fin (spectre). FFT radix-2 maison (1024 points), Hann,
      hop 512 — aucune dépendance.
- [x] `headSilence` : trames muettes consécutives depuis `cueAt`, borné à `MIX_SILENCE_HEAD_MAX_SEC`
      (**30 s**) ; s'arrête au premier son **soutenu** (`runFrames` = 0,25 s de trames) — un clic isolé ne
      compte pas comme un départ.
- [x] Mesure **exacte** quand le buffer de la piste est encore connu et ≤ `MIX_MEASURE_BUFFER_MAX_BYTES`
      (64 Mio) : `Mp3Slice.sliceMp3Window(buffer, duration, cue, …)` puis `OfflineAudioContext` 8 kHz
      (même construction que `decodePeaksProgressive`). Sinon **repli pics** : seuil dBFS converti en
      amplitude appliqué aux 600 barres (`decideFromPeaks`), `measured: 'peaks'` annoncé.
- [x] Refus explicites : piste entièrement muette (aucune trame musicale) → `measured: 'none'` et
      **aucun décalage** (on ne saute jamais un morceau entier) ; `duration <= 0` → `'none'`.
- [x] Cache borné (LRU 300 entrées, clé = piste + cue + fin arrondis à 0,1 s). Une mesure `'none'` n'est
      **pas** mémorisée : la source peut arriver après (buffer téléchargé, pics calculés). `clear(voie)`
      libère buffer + pics + sources au changement de morceau.

#### 28.12.2 Points d'accroche [x]

- [x] `js/audio-engine.js` : `setDeckPeaks(deckId, pics, durée)` / `getDeckPeaks(deckId)` gardent les
      600 pics par voie (2,4 Ko). Le graphe audio et les assertions de `test_audio_engine.js` ne bougent pas.
- [x] `js/audio-player.js` (`prepareWaveformDecode`) : `registerSilenceSource` alimente
      `AudioEngine.setDeckPeaks`, `TrackSilence.setPeaks` et `TrackSilence.keepBuffer` avec ce que le tracé
      d'onde vient de calculer. Aucun autre chemin : c'est le seul endroit où le fichier complet transite.
      `resetSource()` appelle `TrackSilence.clear(voie)` : la mesure ne survit pas à un changement de piste.
- [x] Si `TrackSilence` est absent (page sans le script), `prepareWaveformDecode` continue sans rien
      appeler — pas de dépendance dure.

#### 28.12.3 Départ de la piste entrante — `js/playlist-mix.js` [x]

- [x] Dans `loadEntry()` (ligne 187), une fois `waitDuration(deck)` satisfait, calculer
      `startAt = cueAt + headSilence` et **re-seeker** : `p.seekTo(startAt)`. C'est ce `seekTo` qui
      remplace le `seekTo(cueAt)` actuel des trois branches (fichier local, MP3 servi par le backend,
      `cueTrack` YouTube/SoundCloud) — un seul calcul, appliqué à la fin du chargement. Entrée déjà
      ajustée (`cueFit: true`) : `seekTo(cueAt)` inchangé, sans mesure (§28.12.7).
- [x] Bornes : `startAt` ne dépasse jamais `min(cueEnd, duration) − 2 s`, et `headSilence` est plafonné
      à `MIX_SILENCE_HEAD_MAX_SEC` (**30 s**). Cue absent (`0`) → la mesure part de 0, aucun décalage si
      la piste démarre franchement.
- [x] Conserver le cue demandé dans l'état (`state.start[deck] = { cueAt, startAt }`) pour que le seek
      utilisateur dans le morceau (`interrupted()` ne le traite déjà pas comme une interruption) ne soit
      pas écrasé par une reprise.
- [x] Le `leadMs` de 150 ms entre `playVideo()` et la rampe reste tel quel : avec le silence de tête
      retiré, il n'ajoute plus de blanc audible (la voie entrante joue à gain 0).

#### 28.12.4 Fin réelle détectée par le spectre [x]

Le niveau seul ne suffit pas : un fondu de sortie reste **audible** bien au-dessus de −45 dBFS, un
morceau qui finit sur un accord tenu ou une nappe n'a aucun silence, et à l'inverse un souffle de fond
n'est pas de la musique. La fin est donc établie sur le **contenu spectral**, dans la fenêtre qui précède
le cue de fin programmé.

- [x] Fenêtre analysée : les `MIX_TAIL_WINDOW_SEC` (45 s) qui précèdent `endOf(entry, deck)` — donc juste
      avant le cue de fin s'il est programmé —, découpées par `Mp3Slice.sliceMp3Window` et décodées en
      8 kHz comme la tête. Hors fenêtre connue (buffer évincé, format non sécable) → repli pics
      (§28.12.1), puis repli « aucune mesure ».
- [x] FFT radix-2 de 1024 points, trames de 512 échantillons (~64 ms à 8 kHz), fenêtre de Hann,
      implémentée dans `js/track-silence.js` (une soixantaine de lignes, aucune dépendance) → par trame :
      énergie totale, énergie par bande (basse < 200 Hz, médium 200 Hz–2 kHz, haute 2–8 kHz), centroïde
      spectral, flux spectral.
- [x] Profil de référence **relatif au morceau** : médiane d'énergie et médiane du taux de hautes
      fréquences des trames de la fenêtre. Aucun seuil absolu calé sur un style.
- [x] Une trame est **« encore musicale »** si les trois tiennent : énergie ≥ `MIX_SILENCE_DB` ; énergie ≥
      médiane − `MIX_END_MEDIAN_DROP_DB` (25 dB, ce qui élimine la queue d'un long fondu) ; part des
      hautes fréquences ≥ `MIX_END_HIGH_RATIO_MIN` (5 %) **ou** centroïde ≥ `MIX_END_CENTROID_MIN_HZ`
      (300 Hz) — un reste de ronflement ou de souffle n'est pas de la musique.
- [x] `audibleEnd` = horodatage de la **dernière** trame musicale, + `MIX_TAIL_GUARD_SEC` (0,3 s pour ne
      pas couper un son encore perceptible), borné par `endOf()` et par
      `endOf() − MIX_SILENCE_TAIL_MAX_SEC` (30 s) : jamais plus de 30 s retirées.
- [x] Deux garde-fous : une trame isolée « musicale » (clic, respiration, bruit) ne suffit pas, il faut
      `MIX_SILENCE_MIN_SEC` de contenu soutenu ; et si **aucune** trame n'est musicale dans la fenêtre
      (piste muette ou blanc complet) → `measured: 'none'`, `audibleEnd = endOf()`, comportement actuel.
- [x] Résultat exposé sous les deux formes : `audibleEnd` (position absolue) et
      `tailSilence = endOf() − audibleEnd` (durée). Sans buffer, `decideFromPeaks` applique le même seuil
      aux 600 pics du tracé d'onde ; sans source du tout, aucune mesure (`'none'`) et aucune décision.
- [x] Coût : 45 s à 8 kHz = 360 k échantillons, quelques dizaines de ms sur le thread principal — même
      ordre que le décodage des pics déjà en place. Une seule mesure par entrée (cache §28.12.1) et aucun
      recalcul tant que les bornes stockées sont valides (§28.12.7).

#### 28.12.5 Anticipation et bascule — `js/playlist-mix.js` [x]

- [x] `endOf(entry, deck)` garde son rôle (fin **théorique**) ; nouveau `audibleEnd(entry, deck)` =
      `endOf() − tailSilence`, jamais sous `startAt + 1 s`.
- [x] `tick()` : seuil de fondu sur `audibleEnd − fadeSec` au lieu de `fin − fadeSec` ; `fin` reste le
      garde-fou (fin réelle du fichier, `ps === 0`). Une piste dont la musique s'arrête 6 s avant la fin
      gagne donc ces 6 s, et le fondu recouvre deux passages réellement audibles.
- [x] **Anticipation par échéance** : quand `t` entre dans la fenêtre (`audibleEnd − fadeSec −
      MIX_LOOKAHEAD_SEC`), programmer la bascule une seule fois avec `later()` à
      `(audibleEnd − fadeSec − t) × 1000`, au lieu d'attendre que le tick suivant la découvre. Le tick
      reste le filet de sécurité (onglet throttlé, seek). Un booléen `state.scheduled` par voie évite le
      double déclenchement (`later()` est déjà annulé par `stop()` et par `state.gen`). Aucune finesse
      supplémentaire n'est recherchée — tick de 250 ms + ce rendez-vous suffisent, une seconde perdue est
      tolérée.
- [x] **Sortante déjà muette** : si `t >= audibleEnd` (seek au-delà, silence de fin en cours,
      `ps === 0`, ou niveau live sous le seuil), `advance(true)` ; `switchDuration()` renvoie déjà `0`
      quand la voie ne joue pas et `FORCED_FADE_SEC` (0,35 s) sinon — on ne fond jamais dans le vide.
- [x] **Dernière entrée** : elle s'arrête à `audibleEnd` mesuré, pas à la fin brute du fichier (pas de
      silence final offert à l'utilisateur).
- [x] Le réglage `fadeSec` est plafonné à `audibleEnd − startAt` : un extrait de 3 s avec un fondu de
      4 s ne produit pas une rampe plus longue que la musique.

#### 28.12.6 Niveau live — filet pour les pistes non mesurées [x]

- [x] Dans `tick()`, quand la voie active est en lecture et que `AudioEngine.getAnalyser(deck)` est
      disponible, lire le niveau pic (RMS sur `getByteTimeDomainData`) ; sous
      `MIX_SILENCE_MIN_SEC / MIX_SILENCE_DB` de façon continue → la sortante est muette →
      `advance(true)`.
- [x] Ce filet ne s'applique **que** si le crossfader est du côté de la voie (valeur du slider
      `#crossfade` ≤ 20 pour A, ≥ 80 pour B — l'analyser est placé **après** `deckGain`, un fader au
      centre rendrait toute mesure fausse) et si aucun scratch n'est engagé. Le niveau n'est lu que si la
      voie **joue** (`ps === 1`) : une pause manuelle n'est pas un silence. Ce filet reste un secours.
- [x] Aucune mesure live sur la voie **entrante** : elle joue à gain 0 avant et pendant le début du
      fondu, son niveau serait nul par construction. Son silence de tête est traité par `startAt`.

#### 28.12.7 Bornes réécrites dans l'entrée de playlist + drapeau `cueFit` [ ]

**Décision.** Ce que la mesure a trouvé devient la **borne de l'entrée** dans `cache/queue.json`, pas un
ajustement volatile : au prochain lancement du mix, `cueAt`/`cueEndAt` sont déjà justes, aucune mesure
n'est refaite, la popup et l'export JSON montrent la vérité, et la lecture manuelle d'une ligne profite
des mêmes bornes. Un drapeau `cueFit` dit si les bornes ont été **calculées** (vrai) ou **saisies par
l'utilisateur** (faux).

- [x] `server/queue-store.js` : champ `cueFit` (booléen, `false` par défaut) dans `pickFields()` — donc
      relu et écrit par `load()` et `add()` — plus `setCues(index, { cueAt, cueEndAt, cueFit })` : mêmes
      validations d'index que `setIncluded()`, bornes finies et ≥ 0, `cueEndAt === 0` ou `> cueAt`,
      écriture atomique, un seul `persist()`.
- [x] `server/routes/queue.js` : `PATCH /api/queue/:index` accepte désormais `included`, `cueAt`,
      `cueEndAt`, `cueFit` (au moins une clé connue, toutes optionnelles). `400` si aucune clé connue ou
      bornes incohérentes, `404` hors bornes, `403` sans `X-Local-Token`. `describe()` et
      `normalizeItem()` renvoient `cueFit`. La route reste **une seule** : pas de `/api/queue/cues`.
- [x] ⚠️ La route groupée de §38 (`PATCH /api/queue/included`) doit rester déclarée **avant**
      `/:index` ; ce chantier n'y touche pas mais ne doit pas la casser.
- [x] `js/queue-panel.js` : `QueuePanel.setCues(index, cues)` → PATCH puis mise à jour de `state.items`
      sans re-rendu complet (comme `paintIncluded()`) ; `signatureOf()` inclut `cueFit` pour qu'une autre
      fenêtre suive au polling de 3 s. `exportRow()` et `normalizeImportRow()` transportent `cueFit`
      (défaut `false`, une playlist v1 reste donc valide). La colonne cue garde son format
      `début → fin` ; une entrée ajustée porte un `title` localisé (« bornes ajustées automatiquement »)
      — **aucune colonne, aucun badge nouveau**.
- [x] `js/playlist-mix.js`, dans `loadEntry()` après la mesure : si `cueFit` est faux **et** que l'écart
      dépasse `MIX_CUE_WRITE_MIN_DELTA_SEC` (1 s), appeler
      `QueuePanel.setCues(position, { cueAt: startAt, cueEndAt: audibleEnd, cueFit: true })` — une seule
      fois par entrée et par exécution (garde `state.written[key]`). Un écart de 200 ms ne réécrit pas le
      fichier.
- [x] **Pas de double décalage** : quand `cueFit` est vrai, `startAt = cueAt` et `audibleEnd = cueEndAt`
      **sans mesure** — les bornes stockées contiennent déjà l'ajustement. Ne jamais réappliquer
      `headSilence` sur une borne déjà ajustée.
- [x] **Fin non significative** : si `audibleEnd` est à moins de 1 s de `endOf()`, écrire `cueEndAt: 0`
      (« jusqu'à la fin ») et non une valeur explicite — la sémantique `0` du produit est conservée.
- [x] **Réglage manuel prioritaire** : la fenêtre « + ajout » et le dépilement envoient `cueFit: false`
      dès que l'utilisateur pose lui-même les curseurs (`queueItemFromMessage`, `wireMessageSendButtons`
      dans `js/app.js`). Une entrée `cueFit: false` est remesurée au passage suivant.
- [x] **Fichier remplacé** : `cueFit: true` ne vaut que pour le fichier mesuré. `size` ou identifiant
      différents (JSON importé sur une autre machine, MP3 réencodé) → `cueFit` remis à `false` et la
      mesure repart, une seule fois.
- [x] Aucun impact sur `state.order` : l'écriture PATCH se fait par **position dans la playlist
      complète** (`state.positions[state.idx]`) et ne relit pas la liste pendant le mix ; le snapshot
      reste intact.

#### 28.12.8 Configuration — `js/config.js` [x]

- [x] Mesure : `MIX_SILENCE_DB: -45`, `MIX_SILENCE_MIN_SEC: 0.25`, `MIX_SILENCE_MEASURE_SEC: 12`,
      `MIX_SILENCE_HEAD_MAX_SEC: 30`, `MIX_SILENCE_TAIL_MAX_SEC: 30`, `MIX_TAIL_WINDOW_SEC: 45`,
      `MIX_TAIL_GUARD_SEC: 0.3`, `MIX_MEASURE_BUFFER_MAX_BYTES: 64 Mio`.
      (La fenêtre RMS de 20 ms prévue au plan initial a été remplacée par la trame d'analyse de 64 ms :
      une seule passe sert la tête et la fin, et la précision obtenue est très au-delà du besoin —
      on supprime des blancs de plusieurs secondes.)
- [x] Analyse spectrale de la fin : `MIX_SPECTRUM_FFT: 1024`, `MIX_SPECTRUM_HOP: 512`,
      `MIX_END_MEDIAN_DROP_DB: 25`, `MIX_END_HIGH_RATIO_MIN: 0.05`, `MIX_END_CENTROID_MIN_HZ: 300`.
- [x] Enchaînement : `MIX_LOOKAHEAD_SEC: 1.5` (rendez-vous de bascule), `MIX_CUE_WRITE_MIN_DELTA_SEC: 1`
      (seuil d'écriture des bornes mesurées).
- [x] Aucun `STORAGE_KEYS` nouveau, aucun réglage dans la modal Paramètres : le comportement est interne au
      mix et ne change pas le `fadeSec` que l'utilisateur règle.
- [x] `index.html` : `js/track-silence.js` chargé avant `js/audio-player.js` ; `tests/run-all.js` :
      `test_track_silence.js` enregistré.

#### 28.12.9 Écueils [x]

- ⚠️ **Les pics n'étaient pas conservés** : `DeckTransport.setWaveform` (`js/deck-controls.js:573`) les
  rend et les oublie. Le repli « pics » dépend donc de `AudioEngine.setDeckPeaks`, alimenté par
  `registerSilenceSource` — le supprimer rendrait la mesure dépendante du seul buffer complet.
- ⚠️ **L'analyser de voie est post-`deckGain`** : pendant un fondu, le niveau de l'entrante est nul par
  construction. Le filet live ne lit donc que la voie active, crossfader de son côté (slider ≤ 20 / ≥ 80)
  et lecteur en lecture — sinon un fader au centre ferait sauter des morceaux sans raison.
- ⚠️ **Ne jamais sauter un morceau entier** : une piste d'ambiance très douce peut être sous le seuil sur
  toute sa durée. Plafonds `HEAD_MAX`/`TAIL_MAX`, et `measured: 'none'` → aucun décalage.
- ⚠️ **Un silence de tête *voulu*** (décompte, respiration, intro parlée à −50 dB) est sauté : c'est le
  comportement demandé, mais le plafond de 20 s et le seuil −45 dBFS sont les deux garde-fous à ne pas
  relâcher sans mesure à l'appui.
- ⚠️ **Padding MP3 / pré-roll d'encodeur** (~50 ms) : ne pas descendre `MIX_SILENCE_MIN_SEC` sous
  `2 × MIX_SILENCE_WIN_SEC`, sinon chaque fichier est déclaré « silencieux au départ ».
- ⚠️ **`cueEndAt` reste une borne dure** : `audibleEnd` ne fait que *retirer* du silence avant elle, il
  ne la dépasse jamais. Un extrait programmé de 30 s ne devient pas 40 s.
- ⚠️ **Mesure pendant un scratch** : le buffer scratch peut être une tranche (`scratchBufferSliceOffset`).
  Ne mesurer que depuis le buffer complet (`keepBuffer`), jamais depuis `chain.scratchBuffer`.
- ⚠️ **Mémoire** : garder le buffer complet d'une piste de 2 h (115 Mo) tuerait le renderer Android →
  plafond `MIX_MEASURE_BUFFER_MAX_BYTES` et repli pics, qui ne coûte que 2,4 Ko.
- ⚠️ **Mode IFrame** : hors périmètre — le mix force `piped` avant de démarrer (`start()`), aucune mesure
  n'existe sans Web Audio.
- ⚠️ **Pas de promesse de gapless** : le fondu reste un fondu equal-power de `fadeSec` ; ce chantier
  supprime les blancs, il ne promet pas un enchaînement sample-accurate (voir §Notes).
- ⚠️ **Une borne ajustée n'est jamais réajustée** : `cueFit: true` ⇒ `startAt = cueAt` tel quel. Réappliquer
  `headSilence` sur une borne déjà ajustée donnerait 2,4 s + 2,4 s de saut.
- ⚠️ **L'écriture ne va que dans le sens utile** : `cueAt` plus loin, `cueEndAt` plus tôt, jamais l'inverse.
  Corriger à la main dans « + ajout » remet `cueFit: false` et l'entrée sera re-mesurée au mix suivant —
  comportement assumé (pas d'état « figé » tant que le besoin n'est pas exprimé, cf. YAGNI).
- ⚠️ **Écrire en dehors de la fenêtre de fondu** : le PATCH part au préchargement, jamais depuis
  `transition()`. Une latence réseau au milieu d'une rampe = micro-coupure ; échec du PATCH ignoré
  (`console.warn`), la mesure reste valable en mémoire pour l'exécution en cours.
- ⚠️ **Pas de `refresh()` complet après le PATCH** : reconstruire 1 270 lignes pendant le mix détruirait
  les pochettes déjà chargées et volerait le focus de la recherche. Mise à jour ciblée de `state.items`
  plus `signatureOf()`.
- ⚠️ **Seuil spectral trop permissif ou trop dur** : `MIX_END_MEDIAN_DROP_DB` trop grand coupe la fin
  d'une nappe, trop petit ne détecte rien. Les garde-fous sont `MIX_TAIL_GUARD_SEC` (0,3 s rendus) et le
  plafond de 30 s retirés, jamais plus.

#### 28.12.10 Tests et validation [ ]

- [x] `tests/test_track_silence.js` (nouveau, `tests/run-all.js`) — tête : buffers synthétiques silence +
      sinus → `headSilence` à ±1 fenêtre (20 ms) ; creux de 100 ms ignoré ; piste entièrement muette →
      `measured: 'none'` et zéro décalage ; clic isolé non pris pour un départ ; plafond de 30 s
      respecté ; repli pics sur un buffer absent (résolution annoncée) ; cache LRU et `clear(deck)`.
- [x] Même fichier — fin par le spectre : sinus 440 Hz + 3 kHz qui s'éteint progressivement sur 8 s →
      `audibleEnd` 8 s avant la fin **à ±1 s** (la tolérance visée est celle du blanc, pas celle de
      l'échantillon) ; accord tenu jusqu'à la dernière trame → `audibleEnd ≈ endOf()` ; souffle à
      −20 dBFS seul après 20 s de musique → détecté comme fin (le niveau seul ne l'aurait pas vu) ; nappe
      grave seule sous 200 Hz → jugée non musicale par le centroïde ; silence total dans la fenêtre →
      `'none'`.
- [x] `tests/test_playlist_mix.js` étendu (`TrackSilence` factice : `{ headSilence: 2.4, audibleEnd: 205 }`)
      : seek à `cueAt + 2.4` après préchargement ; fondu lancé à `audibleEnd − fadeSec` ; bascule
      immédiate (`dur = 0`) quand `audibleEnd` est dépassé ; dernière entrée arrêtée à `audibleEnd` ;
      programmation par `later()` non doublée par le tick ; comportement identique à aujourd'hui quand
      `TrackSilence` est absent ou renvoie `'none'` ; `cueEndAt` jamais dépassé ; fondu plafonné à la
      durée de l'extrait.
- [x] Même fichier — écriture des bornes : un seul `setCues()` par entrée (`{ cueAt: 122.4, cueEndAt: 205,
      cueFit: true }`) ; aucun appel si `cueFit` est déjà vrai (et `startAt = cueAt` sans mesure) ; aucun
      appel si l'écart < 1 s ; `cueEndAt: 0` quand la fin mesurée est à moins d'1 s de `endOf()` ; PATCH
      adressé à la **position complète** même quand des entrées décochées précèdent.
- [x] `tests/test_queue_playlist.js` : `setCues()` persiste `cueAt`/`cueEndAt`/`cueFit`, refus des bornes
      incohérentes (`cueEndAt` ≤ `cueAt` et ≠ 0) sans mutation, `cueFit` absent relu `false`, autres
      champs et positions intacts.
- [x] `tests/test_queue_routes.js` : `PATCH /api/queue/3` avec `{ cueAt, cueEndAt, cueFit }` → `200` puis
      relecture ; `{}` ou clé inconnue → `400` ; bornes inversées → `400` ; `403` sans jeton ;
      `{ included: false }` fonctionne toujours (non-régression §37).
- [x] `tests/test_queue_panel.js` : `setCues()` → un PATCH, mise à jour de `state.items` sans re-rendu,
      `title` sur la cellule cue, `signatureOf()` réagit à `cueFit`, export JSON puis import conservant
      `cueFit` (et `false` par défaut sur une playlist v1).
- [x] Non-vacuité : saboter deux assertions (décalage attendu 2,4 → 0 ; `cueFit` attendu `true` → `false`)
      et vérifier que les tests rougissent.
- [x] `npm run check:syntax` (128/128), `npm test`, `npm run i18n:check` (nouveau `title` de la cellule cue).
- [ ] Navigateur, vrai MP3 : un morceau avec 6 s de silence final et une suivante avec 3 s de silence de
      tête → zéro blanc perçu à l'oreille ; `currentTime` de la sortante au moment de la bascule
      (`≈ audibleEnd − fadeSec`) et position de départ de l'entrante (`≈ cueAt + headSilence`) ; puis
      relire `cache/queue.json` : les deux entrées portent les bornes ajustées et `cueFit: true`, et un
      **second** passage ne remesure pas (aucun nouveau décalage, aucune requête de plus). Rejouer avec
      `MIX_SILENCE_DB` à −60 dB (mesure neutralisée) pour confirmer le retour au comportement actuel.
      Les valeurs relevées n'ont besoin de coller qu'à ±1 s : on valide la disparition des blancs, pas la
      précision de l'horloge.
      `cache/queue.json` sauvegardé puis restauré, serveur de test arrêté par PID.

**Vérification réelle (2026-12-17).** `npm run check:syntax` 128/128, `npm run i18n:check` OK,
`npm test` **50/51 fichiers**. Le seul échec (`test_audio_player.js`, « le PCM déjà décodé est transmis au
transport B », puis `resolveOldDecode is not a function`) est **antérieur** à ce chantier : il se reproduit
à l'identique en remettant la version `HEAD` de `js/audio-player.js`. Suites touchées : `test_track_silence.js`
34 vérifications (tête, arrêt net, fondu de sortie, accord tenu, piste muette, plafond de 30 s, repli pics,
cache, plafond mémoire) ; `test_playlist_mix.js` 71 assertions dont 12 nouvelles (départ décalé du silence,
fondu sur la fin audible, bascule immédiate quand la sortante est muette, dernière entrée arrêtée à sa fin,
écriture unique des bornes, `cueFit` sans double décalage) ; `test_queue_playlist.js` 56 et
`test_queue_panel.js` 189 vérifications. Non-vacuité prouvée deux fois : `near(headSilence, 0)` fait rougir
le test (`obtenu 1.92`) et `write.cueFit === false` fait rougir le mix — restaurés, verts.

Ce qui reste non vérifié : l'audibilité réelle dans un navigateur (un Chromium headless ici ne décode pas le
MP3, cf. la règle du projet). Les valeurs sont donc à contrôler à l'oreille sur une vraie piste, d'où la
dernière case de §28.12.10 laissée ouverte.

**Hors v1.** Détection de *tempo*/beat-align pour poser le fondu sur une mesure ; suppression du silence
au milieu d'un morceau ; mesure des pistes SoundCloud *preview-only* ; réglage utilisateur du seuil dans
la modal Paramètres ; mesure d'un morceau avant son chargement (pré-analyse de playlist entière) ;
troisième valeur « borne figée » pour `cueFit` (figer une borne saisie) ; réinitialisation en masse des
bornes ajustées.

### Hors v1

- [x] **Bouton `🗑 Clear`** dans l'en-tête de la popup, juste à droite de `⬆ Load` : `DELETE /api/queue`
  (route et `store.clear()` déjà présents), puis relecture — la liste, l'en-tête et le badge tombent à zéro
  en un clic. Le mix en cours est arrêté d'abord (sinon l'enchaînement continuerait sur une liste vide).
  Survol rouge, cohérent avec la poubelle des lignes.
- `tests/test_queue_panel.js` : présence, libellé, position après `Load`, un seul `DELETE /api/queue`,
  liste et badge remis à zéro. Navigateur (serveur 5432, playlist réelle de 504 entrées laissée intacte,
  `LocalAPI.fetch` substitué le temps du clic) : `DELETE /api/queue` puis `GET /api/queue`, 0 ligne,
  en-tête vide, liste relue après restauration.
- Aucun changement serveur : `DELETE /api/queue` et `queueStore.clear()` existaient déjà.

### 28.13 Créer une playlist depuis un dossier : tous les sous-dossiers, aucune limite de profondeur [x]

**Demande initiale.** « Le create playlist ne lit pas les sous-répertoires du dossier cible : ajouter tous les
fichiers audio de tous les sous-répertoires, explorer jusqu'à 4 niveaux pas plus. »

**Constat.** Deux défauts, pas un. (1) `FolderLibrary.scan()` descendait sans aucune borne. (2) Surtout,
`FolderLibrary.resolve()` appelait `handle.getFileHandle('Album/CD/01.mp3')` : l'API File System Access
n'accepte **qu'un nom par appel**, donc un fichier en sous-dossier était listé mais jamais résolu — la
ligne restait sur ♪ et le ▶ échouait. Le mock de `tests/test_folder_library.js` acceptait les `/` et
masquait le bug.

- [x] `js/folder-library.js` : `MAX_DEPTH = 4` **a été retiré** — la borne était une erreur de lecture de
      la demande (« jusqu'à 4 niveaux » décrivait un défaut à corriger, pas la profondeur voulue). Le
      parcours du dossier choisi est désormais exhaustif, à n'importe quelle profondeur, et le repli
      `<input webkitdirectory>` conserve les chemins complets.
- [x] `directoryFor(parts)` extrait le parcours segment par segment déjà présent dans
      `getWritableHandle()` / `resolveParentDirectory()` ; `resolve()` s'en sert, sans borne de profondeur.
      Un seul parcours pour les trois usages.
- [x] `tests/test_folder_library.js` : mock fidèle à l'API réelle (`getFileHandle` refuse un nom
      contenant `/`, `getDirectoryHandle` ajouté), arborescence à 7 niveaux dont un fichier au 6e dossier,
      résolution d'un fichier profond, même vérification sur le repli `webkitdirectory`.
- [x] `npm run check:syntax` 128/128, `node tests/test_folder_library.js` vert.
- Hors sujet : le serveur ne scanne toujours rien (invariant conservé).

**Suite (scan robuste + affichage).** Vérifié dans un vrai Chromium avec de vrais `FileSystemDirectoryHandle`
(OPFS, 8 niveaux) : `scan()` incluait déjà tous les niveaux. Deux causes possibles de « sous-dossiers
manquants » restaient, toutes deux corrigées :

- [x] `scan()` : chaque dossier est lu indépendamment (try/catch) — un sous-dossier illisible (droits,
      support retiré) est ignoré au lieu de faire échouer **tout** le scan et donc toute la playlist ;
      lecture bornée à 8 dossiers en vol (`SCAN_PARALLEL`) pour ne pas ouvrir mille itérateurs sur une
      grosse bibliothèque ; `values()` accepté quand `entries()` manque.
- [x] `js/queue-panel.js` : une ligne locale affiche le **nom du fichier** (`CD1/01.mp3` → `01.mp3`), plus
      jamais le chemin relatif ; le chemin complet reste dans la fenêtre information
      (`infoIdentity()` → « Fichier local · CD1/01.mp3 »). Le titre d'une entrée sans titre retombe sur le
      nom du fichier au lieu de « Titre indisponible ».
- [x] Tests : sous-dossier illisible → les autres pistes restent ; 40 sous-dossiers frères → 40 pistes ;
      ligne locale = nom seul ; fiche = chemin complet.

---

### 28.14 Lecture forcée pendant le mix : nouveau morceau en tête, mix jamais désarmé [x]

**Demande.** « Le mode mix est désarmé si on force la lecture d'un autre morceau, il ne faut pas, et il
faudrait même faire un auto-fading sur le morceau demandé, ajuster la tête de liste à ce nouveau morceau,
et continuer le mix en suivant à partir de ce nouveau morceau. En gros changer un morceau dans la
playlist en mode mix démarré change le morceau en tête de liste au suivant de celui sélectionné. »

**Constat.** Trois comportements cassaient l'enchaînement.

1. Le ▶ d'une ligne appelait `PlaylistMix.takeover()`, qui mettait `running = false` : le mix était
   réellement **arrêté** pendant tout le chargement et le fondu (popup sans ligne d'état, lignes plus
   surlignées), puis `resumeFrom()` le reconstruisait depuis `QueuePanel.items()`. Un échec de
   chargement entre les deux laissait le mix coupé.
2. Un morceau chargé **à la main dans la voie qui joue** (résultat de recherche, fichier local) faisait
   basculer `interrupted()` à vrai au tick suivant → `stop()`. C'est le « mode mix désarmé » constaté.
3. Un chargement manuel sur la voie **libre** écrasait le préchargement de l'entrée suivante ; le fondu
   partait alors vers un morceau étranger, sans que rien ne le signale.

**Comportement visé.** Le mix ne s'arrête plus pour une lecture forcée : le morceau demandé devient la
**tête de liste**, la voie qui jouait est fondue vers lui, l'entrée suivante est préchargée sur l'autre
voie, et l'enchaînement reprend au morceau d'après. Un morceau **hors playlist** arrête toujours le mix :
il n'a pas de suite à suivre.

#### 28.14.1 Cycle de vie — `js/playlist-mix.js`

- [x] `takeover()` remplacé par **`handoff()`** : même rôle (renvoyer la voie à charger, `from`/`to`,
      `fadeSec`, fondu en cours), mais `running` reste vrai. Il pose `state.manual = true` (le tick est
      suspendu : aucun enchaînement ne part pendant le chargement), annule les rendez-vous en attente et
      incrémente `gen` pour invalider un `loadEntry` en vol. Champs retournés : `keepMix: true` (plus de
      `resumeAutoMix`).
- [x] **`adopt(entry, deck, { index })`** : re-ancre le mix **en cours** sur le morceau qui vient d'être
      chargé. Refuse (`null`) si le mix ne tourne pas ou si l'entrée n'est pas dans le snapshot. Sinon :
      `idx` = position de l'entrée, `deck` = voie qui la joue, `expected`/`ready` reposés sur elle,
      bornes et mesure de la voie (`fin`, `start`, `measure`) réinitialisées pour la nouvelle piste,
      `scheduled`/`silentSince` remis à zéro, tick relancé, puis `loadEntry(idx + 1, autre voie)` en
      préchargement. **Aucun fondu n'est créé ici** : celui de `app.js` est déjà fait, et pour un
      chargement manuel la voie est déjà en avant.
- [x] **`release()`** : rend la main au mix après un échec de chargement manuel (`manual = false`), sans
      l'arrêter — il reprend sur la tête qu'il suivait.
- [x] `stop()`, `start()` et `resumeFrom()` remettent `manual = false` : aucune prise de main ne survit à
      un arrêt ou à un démarrage.
- [x] `interrupted()` scindé : `deckHas(deck, entry)` identifie le morceau réellement porté par une voie
      (chemin relatif pour un MP3, `id` pour YouTube, URL pour SoundCloud — même identité que
      `QueuePanel.setNowPlaying`), `entryOnDeck(deck)` retrouve l'entrée de la liste (autre que la tête
      courante) que cette voie porte, `locateEntry(entry)` la replace dans le snapshot en préférant
      `entry.index` (deux entrées identiques désignent la ligne cliquée).
- [x] `tick()` : sur `interrupted()`, il **adopte** si la voie porte une autre entrée de la liste ; sinon
      (morceau étranger, fichier disparu) il arrête, comme avant. Il oublie aussi un préchargement écrasé :
      `ready`/`expected` de la voie libre retombent si elle ne porte plus l'entrée `idx + 1`.
- [x] Le scratch engagé reste une interruption : c'est un geste de jeu, pas un changement de morceau.

#### 28.14.2 Câblage — `js/app.js`

- [x] `chooseQueuePlayHandoff()` appelle `PlaylistMix.handoff()` : plus aucun `stop()`. Sans mix, la
      détection « voie qui joue / crossfader » est inchangée.
- [x] Après le fondu de `playQueueItem()`, `PlaylistMix.adopt(item, deck)` garde le mix armé ; le repli
      `resumeFrom()` ne sert plus qu'au cas où l'entrée a quitté le snapshot (playlist remplacée).
- [x] Le `catch` de `playQueueItem()` appelle `PlaylistMix.release()` : un chargement raté ne laisse pas
      le tick suspendu sur une prise de main qui n'aboutira jamais (le mix reprend sur sa tête).

#### 28.14.3 Tests

- [x] `tests/test_playlist_mix.js` : `handoff()` conserve `fadeSec` et laisse `running` vrai ; `adopt()`
      déplace la tête sur l'entrée choisie et précharge la suivante ; un autre morceau de la liste chargé
      dans la voie active est adopté **sans arrêt** ; un morceau hors playlist arrête le mix ; le
      préchargement écrasé sur la voie libre est reprogrammé et la tête ne bouge pas ; prise de main
      pendant un fondu (la voie entrante est la cible) ; `release()` rend la main.
- [x] `tests/test_queue_row_play.js` : le mix factice expose `handoff`/`adopt`/`release` ; après le fondu,
      `adopt` est appelé **sans** `resumeFrom`, et un chargement raté appelle `release` une seule fois
      sans rien adopter.
- [x] Non-vacuité : `adopt` neutralisé → 4 assertions rouges ; branche d'adoption du tick retirée → 1 ;
      appel `adopt` de `app.js` retiré → 1. Restaurés, verts.
- [x] `npm run check:syntax` (128/128), `npm test` **51/51**.

#### 28.14.4 Écueils

- ⚠️ **Ne pas ré-appliquer un fondu dans `adopt()`** : `app.js` a déjà rampé vers la voie demandée. Un
  second `rampCrossfade` relancerait la courbe au milieu du morceau.
- ⚠️ **`gen` doit être incrémenté** dans `handoff()` et `adopt()` : sans ça, le `loadEntry` préchargé
  avant la prise de main peut se terminer après elle et reposer `ready`/`expected` sur l'ancienne piste.
- ⚠️ **`manual` est le seul verrou du tick** : si un chemin oublie `adopt()` ou `release()`, le mix reste
  armé mais figé (plus d'enchaînement). Tout appel de `handoff()` doit avoir un `adopt` **ou** un
  `release` derrière.
- ⚠️ **Un morceau de la liste adopté depuis la voie active garde son cue** : `adopt` ne seek pas. Le
  chargement manuel a déjà positionné la lecture ; re-seeker au `cueAt` casserait un lancement direct.
- ⚠️ **`resumeFrom()` reste le chemin froid** (mix arrêté, ou snapshot obsolète) : il reconstruit `order`
  depuis `QueuePanel.items()`, `adopt()` ne le fait jamais (le snapshot du mix ne doit pas changer en
  cours de route).

**Hors v1.** Fondu vers un morceau étranger à la liste (adoption impossible aujourd'hui) ;
mémorisation de la nouvelle tête après rechargement de page ; adoption sur les entrées décochées via ▶
(déjà assurée par `resumeFrom`) ; réordonnancement de la liste pendant le mix.

### 28.15 Démarrer le mix sur le morceau déjà en lecture [x]

**Demande.** « Lancer le mix doit partir du morceau en cours, pas repartir du premier rang. »

**Constat.** `start()` appelait `loadFirst(0)` : la première entrée cochée devenait toujours la tête,
même quand une voie jouait déjà un morceau de la playlist plus bas dans la liste — le mix rejouait donc
depuis le début au lieu de continuer l'écoute en cours.

- [x] `js/playlist-mix.js` : `startIndex(order)` renvoie l'index de l'entrée qu'une voie **joue**
      (`getPlayerState() === 1` et identité de piste `deckHas`, la même que `adopt()`/`interrupted()`),
      testée sur A puis B ; `start()` l'utilise (`loadFirst(startIndex(order))`). Voie en pause, morceau
      absent de la playlist ou aucune lecture → premier rang, comportement inchangé.
- [x] `tests/test_playlist_mix.js` : lecture sur A → tête = entrée jouée (index 2), suivante préchargée
      sur B ; lecture sur B → tête chargée sur A ; morceau chargé mais en pause → premier rang ; morceau
      étranger à la liste en lecture → premier rang.
- [x] `README.md` / `README.fr.md` : la description du mix dit que l'enchaînement démarre sur la première
      entrée cochée **ou** sur le morceau déjà en lecture quand il appartient à la playlist.
- [x] `npm run check:syntax` 130/130, `npm test` **52/52**.

### 28.16 Aucune limite de durée sur un fichier local [x]

**Demande.** « Enlève cette contrainte à la con de maxi 30 minutes pour un élément de la playlist » —
un album complet (`48:44`) était refusé en mode DJ.

**Constat.** `js/audio-player.js` validait `audio.duration` sur `loadedmetadata` contre
`YT_CONFIG.MAX_TRACK_DURATION_SEC` (30 min, `js/config.js`), puis déchargeait la piste et émettait
« Cette piste dépasse la limite de 30 minutes ». La limite n'était nécessaire à rien : le fichier est lu
par URL objet (aucune copie en mémoire) et le tracé d'onde est déjà borné par `traceMaxBytes()`
(décodage par fenêtres de 2 min via `Mp3Slice`).

- [x] `js/audio-player.js` : validateur supprimé. `js/config.js` : `MAX_TRACK_DURATION_SEC` supprimé
      (plus aucun appelant).
- [x] Ce qui borne encore la mémoire : `withBytes` (octets complets seulement sous le budget, sinon le
      tracé est sauté et la lecture continue) et `SCRATCH_MAX_DURATION_SEC` (10 min, scratch PCM).
      La limite du backend (4 h, réglable dans Paramètres → Serveur) ne concerne que l'extraction
      **distante**.
- [x] `tests/test_audio_player.js` : un MP3 local de 46 minutes se charge, conserve sa source et
      n'émet aucune erreur de durée.
- [x] `README.md`, `README.fr.md`, `CLAUDE.md` : « plus de limite de durée pour un fichier local ».
- [x] `npm run check:syntax` 130/130, `npm test` **52/52**.

### 28.17 En-tête des fenêtres fixe pendant le défilement [x]

**Demande.** « Le titre et le bouton de fermeture de l'en-tête de la fenêtre Metadata doivent rester
visibles et ne pas être scrollables avec le contenu. »

**Constat.** `.modal-content` porte `overflow-y: auto` : la description d'une entrée de playlist (neuf
lignes et plus) emportait le titre et le ✕ hors de l'écran, laissant la fenêtre sans bouton de fermeture
visible.

- [x] `css/styles.css` : `.modal-header` en `position: sticky; top: 0; z-index: 2` avec le fond opaque de
      la fenêtre et `flex: 0 0 auto`. Vaut pour toutes les fenêtres (playlist, paramètres, identification),
      sans changer la structure HTML.
- [x] Vérifié dans Chromium : contenu défilé de 492 px, en-tête à la même position (à 1 px du bord haut),
      ✕ visible.
- [x] Android : `mobile/scripts/sync-web-assets.sh` resynchronise `assets/web`, release resignée et
      vérifiée (`apksigner`), motif `position: sticky` contrôlé **dans l'APK** et dans le CSS servi par le
      serveur embarqué de l'app installée sur un émulateur API 34. Le débogage WebView étant désactivé en
      release, le défilement lui-même n'a pas été mesuré dans la WebView ; il l'a été dans Chromium, même
      moteur.

---

## 31. Recherche dans la playlist

Le découpage exécutable, les décisions et les validations sont centralisés dans
[`search-playlist-feature.md`](search-playlist-feature.md). Ce fichier est la référence de ce chantier ;
ne pas dupliquer ici ses phases ni ses checklists.

- [x] Champ de recherche dans la popup `#queue-modal` (sous l'en-tête, avant `#queue-mix-status`) :
      filtre les entrées affichées par titre, uploader, nom de fichier, chemin relatif et identifiant
      (ID YouTube / numérique SoundCloud), insensible à la casse et aux accents, termes en ET.
- [x] Filtrage **client pur** dans `js/queue-panel.js` (aucune route, aucun champ serveur) : le filtre
      n'agit que sur l'affichage (`hidden` sur les `.queue-row`), `state.items`, le compteur, l'export
      JSON et le mix restent sur la playlist complète. `data-index` conserve l'index réel pour ▶ et 🗑.
- [x] Compteur `shown / total` à droite du champ (`#queue-search-count`, `12 / 1274`), en-tête toujours
      total + durée, aucun texte quand zéro résultat, requête effacée
      par ✕ ou Échap (sans fermer la popup) et à la fermeture de la popup. Le filtre survit au
      rafraîchissement périodique de 3 s sans perdre la saisie ni le focus.
- [x] Libellés FR/EN dans `locales/web/fr.json` et `en.json` (`playlist.searchPlaceholder`,
      `playlist.searchAria`, `tooltips.playlist.searchClear` (le compteur réutilise le libellé « morceaux » existant)).
- [x] Tests : `tests/test_queue_panel.js` (filtre par titre/nom de fichier/chemin/id, ET entre termes,
      accents, compteur, ▶ et 🗑 sur ligne filtrée, survie au re-polling, playlist locale éphémère) ;
      `npm run check:syntax`, `npm test`, `npm run i18n:check` ; passe navigateur à 390 px et 800 px.
- Hors v1 : recherche par tags ID3 des MP3 locaux (lecture disque évitée en §28.4), surlignage des
  termes, tri par pertinence, filtre par source.

---

## 32. Vignettes des MP3 locaux dans la playlist

**Constat.** Les 1 274 entrées de la playlist sont des MP3 locaux (`src: 'local'`) : aucune n'a de
`thumbnailUrl`, donc chaque ligne affichait la note ♪. La pochette est pourtant dans le fichier
(frame APIC du tag ID3) pour 307 d'entre eux.

**Comportement.** La vignette d'une ligne locale est la pochette ID3 du fichier ; la note ♪ ne reste
que lorsque le fichier n'en contient pas (839 tags sans APIC, 127 fichiers sans tag).

- [x] **Réutilisation, pas de troisième implémentation.** `js/id3.js` expose `pictureUrl(buffer)`
      (Blob + object URL, MIME de l'APIC) et `tagLength(buffer)` (longueur du tag, pour les lectures
      bornées). `extractCoverImage` (`js/local-load.js`, déjà utilisé par le lecteur DJ) délègue à
      `ID3.pictureUrl` au lieu de reconstruire le Blob ; `js/playlist-covers.js` s'appuie dessus.
- [x] **Nouveau `js/playlist-covers.js`** : `PlaylistCovers.get(path)` → object URL ou `null`.
      Dossier associé d'abord (`FolderLibrary.resolve`, lecture disque), sinon dossier servi par le
      backend (`/api/library/file`, HTTP `Range` de 256 Kio, seconde requête bornée à `tagLength` si
      le tag dépasse le bloc). Une seule lecture par chemin, résultat négatif mis en cache, 3 lectures
      simultanées au plus, cache LRU de 300 object URLs révoquées à l'éviction.
- [x] **Chargement paresseux (`js/queue-panel.js`)** : les lignes locales portent
      `data-cover-path` et sont observées par un unique `IntersectionObserver` (racine `#queue-body`,
      marge 300 px) ; la pochette n'est lue que pour les lignes visibles. Sans `IntersectionObserver`,
      les 30 premières lignes seulement. `applyCover` remplace la note par `<img class="queue-thumb">`,
      l'échec de chargement remet la note.
- [x] **Plus de reconstruction inutile** : `apply()` compare une signature des entrées (`index:id:src:status:progress:ready:cue…`)
      et ne rend la liste que si elle change. Le rafraîchissement de 3 s ne détruit plus 1 274 lignes
      ni les pochettes déjà affichées (et n'accumule plus d'observations).
- [x] **Aucun CSS nouveau**, aucun changement serveur, aucune clé i18n : `.queue-thumb` existait déjà
      (96 × 54, `object-fit: cover`).
- [x] **Tests** : `tests/test_playlist_covers.js` (21 assertions : dossier vs HTTP Range, borne
      256 Kio, seconde requête sur tag long, absence d'APIC et fichier absent → `null` mis en cache,
      parallélisme ≤ 3, déduplication, `clear()` révoque les URLs) ; `tests/test_id3.js`
      (`pictureUrl`, `tagLength`) ; `tests/test_local_load.js` (délégation) ;
      `tests/test_queue_panel.js` (pochette à la place de ♪, ♪ conservée sans APIC, vignette distante
      intacte, une demande par piste). `npm test` 45/45, `npm run check:syntax` 119/119.
- [x] **Vérifié en navigateur** (serveur 5400, playlist réelle) : 18 pochettes affichées après
      défilement, aucune image cassée, vignettes stables sur plusieurs cycles de 3 s, filtre de
      recherche conservant la vignette de la ligne trouvée. Couverture réelle des fichiers :
      307 APIC / 839 tag sans APIC / 127 sans tag.
- [x] **Second recours : miniature YouTube.** Quand le fichier n'a pas de pochette et que son nom porte un ID
      entre crochets (cas yt-dlp `Titre [0ygGlPLpraM].mp3`), la vignette est
      `i.ytimg.com/vi/<id>/mqdefault.jpg` — même format que le bandeau des decks. Aucune requête
      fichier supplémentaire ; `clear()` ne révoque que les URL `blob:`.
      `PlaylistCovers.youtubeThumb(path)` est exporté pour les tests. Sur la playlist actuelle ce
      recours n'ajoute aucune vignette : les 255 fichiers à ID entre crochets ont **tous** une
      pochette intégrée (52 sans ID ont une pochette, 966 n'ont ni ID ni pochette).
- [x] **Tests du recours YouTube** : `tests/test_playlist_covers.js` (miniature construite depuis le nom,
      ID trop court ignoré, APIC prioritaire, `clear()` sans révocation d'une URL http).
- [x] **Vérifié en navigateur** : `youtubeThumb('[0ygGlPLpraM]')` →
      `https://i.ytimg.com/vi/0ygGlPLpraM/mqdefault.jpg`, image chargée (320 px), pochette APIC toujours
      prioritaire, 1 vignette affichée à la même position qu'avant.
- Hors v1 : extraction serveur avec cache, pochette des MP3 distants, recherche de l'ID YouTube hors
  crochets (suffixe `- YouTube.mp3`, ID nu).

---

## 33. Fiche technique du fichier dans le popup d'identification

**Demande.** « Afficher les informations techniques d'un morceau MP3 ou autre format, quel que soit le
résultat de la recherche, dans le popup Identification process. »

**Comportement.** Le popup ouvre une section repliée « Fiche technique du fichier », dont le résumé
tient en une ligne (`MP3 · 128 kbps · 44,1 kHz · stéréo`) et dont le détail donne : format et codec,
débit et mode CBR/VBR, échantillonnage, canaux, résolution, durée, taille, version et taille du tag,
titre/artiste/album/année/genre/piste intégrés, pochette (MIME et taille) ou son absence. La fiche est
remplie **dès l'ouverture**, avant et indépendamment de la recherche : un échec, une clé AcoustID
absente, « aucune correspondance » ou un format non MP3 ne la masquent pas.

- [x] **Nouveau `js/audio-info.js`** (~440 lignes, aucune dépendance) : `AudioInfo.parse(bytes, size, name)`
      et `AudioInfo.inspect(source)` pour MP3 (en-tête MPEG, table de débits MPEG-1/2/2.5, en-tête
      Xing/Info pour le VBR), FLAC (bloc STREAMINFO + commentaires Vorbis), WAV (chunks `fmt `/`data`),
      Ogg (en-têtes Vorbis et Opus), MP4/M4A (`ftyp`, `mdhd`, entrée `stsd`), et détection seule pour
      AIFF, WMA (ASF), WebM, AAC ADTS. Un conteneur inconnu n'affiche que sa taille et son extension.
- [x] **Réutilisation** : tags et pochette via `ID3` (`parseTag`, `metadata`, `picture`, `tagLength`),
      aucune duplication du parseur. Lecture du fichier selon les deux sources du deck local
      (`FolderLibrary.resolve` puis `/api/library/file` en HTTP Range de 256 Kio, `content-range` pour
      la taille), avec une seconde lecture bornée au tag quand l'ID3 dépasse 256 Kio.
- [x] **Popup (`index.html`, `js/identify-song.js`)** : `<details id="identify-audio-info">` +
      `dl` remplie en JS ; `renderInfo`/`infoRows`/`briefOf` ; génération d'appels pour ignorer une
      réponse périmée ; la fiche est vidée à la fermeture.
- [x] **CSS** : `.identify-audio-info*` (replié : 33 px, résumé sur une ligne, valeurs en grille
      `max-content 1fr`, aucune valeur tronquée à 718 px de large).
- [x] **i18n** : 20 clés `identify.*` (fr/en) — libellés de la fiche, unités (Ko/Mo/kHz), canaux,
      statut `identify.tagsMp3Only` (voir §33.1).
- [x] **Tests** : `tests/test_audio_info.js` (53 vérifications : chaque conteneur reconstruit octet par
      octet depuis sa spécification, MP3 CBR/VBR/mono, tag long relu en deux fois, sources fichier et
      backend, échecs silencieux) ; `tests/test_identify_song.js` étendu (fiche affichée avec le
      résultat, contenu des lignes, puis comportement hors MP3 en §33.1). `npm test` 46/46,
      `npm run check:syntax` 121/121, `npm run i18n:check` OK.
- [x] **Vérifié sur fichiers réels** (serveur 5400) : MP3 `03 PATIENCE DABANY-10-Piste 10.mp3` →
  128 kbps CBR, 44,1 kHz, stéréo, 5:08, ID3v2.3, tags repris — identique à `ffprobe`
  (`128000`, `44100`, `307.8088 s`) ; WAV `faso/mix faso pap.wav` → PCM 16 bits, 44,1 kHz, stéréo,
  1411 kbps, 51:43 — identique à `ffprobe` (`3103.5443 s`). Aucune valeur inventée quand le champ
  manque (WAV sans tag : « Tags : aucun », « Pochette : aucune »).
- Hors v1 : débit exact des Ogg (page granule), recherche de l'ID YouTube, écriture des tags non MP3,
  affichage de la fiche pour une piste distante (YouTube/SoundCloud).

### 33.1 Identification ouverte à tous les formats audio locaux

**Constat.** Le bouton 🔎 n'apparaissait que pour un `.mp3` (`js/deck-controls.js`, `js/queue-panel.js`)
et `/api/identify` refusait tout autre format (`unsupported-audio`), alors que la fiche technique savait
déjà décrire un WAV, un FLAC, un Ogg ou un M4A.

- [x] **Liste unique** : `AUDIO_EXTENSIONS` (mp3, flac, wav, wave, ogg, oga, opus, m4a, mp4, aac, wma,
      aif, aiff, webm) dans `js/audio-info.js`, exposée par `AudioInfo.isAudioFile(name)` ; le bouton
      du deck et celui des lignes de playlist l'utilisent (repli MP3 si le module manque).
- [x] **Back-end** : `resolveLibraryFile(path, allowed)` remplace `resolveMp3` — `/api/identify` accepte
      tout `AUDIO_EXTENSIONS`, `/api/identify/save` et `/api/identify/tagged-file` restent MP3 (ID3).
      L'envoi d'un fichier sniffe son en-tête (`sniffAudioExtension`) et écrit `sample.<ext>` : plus de
      faux `.mp3` temporaire. `express.raw` accepte `audio/*`.
- [x] **Gros fichiers** : un chemin local n'est plus refusé à la taille d'un envoi
      (`MAX_LOCAL_AUDIO_BYTES = 4 Gio`) et la reconnaissance ne lit que les 16 Mio d'en-tête
      (`MAX_SAMPLE_BYTES` dans `server/music-recognition.js`) — Shazam n'exploite que les premières
      secondes. Un fichier choisi sur le disque est découpé à 16 Mio côté client avant envoi, avec son
      type MIME réel.
- [x] **Écriture des tags** : réservée aux MP3. Pour un autre format, les métadonnées trouvées
      s'affichent en lecture seule, le champ « Nom final » est masqué, « Appliquer » reste désactivé et
      le statut `identify.tagsMp3Only` explique pourquoi (la fiche technique reste visible).
- [x] **Tests** : `tests/test_identify_routes.js` (WAV par chemin et par envoi, extension FLAC déduite,
      contenu non audio refusé, `save` d'un WAV refusé, fichier local plus gros que la limite d'envoi
      identifié) ; `tests/test_identify_song.js` (FLAC : ouverture, envoi avec `audio/flac`, champs en
      lecture seule, pas de renommage ni d'enregistrement). `npm test` 46/46, `check:syntax` 121/121.
- [x] **Vérifié sur le vrai fichier** (`faso/mix faso pap.wav`, 547 Mo, 51:43) : bouton 🔎 présent,
      fiche technique `WAV · 1411 kbps · 44,1 kHz · stéréo`, identification Shazam réussie en quelques
      secondes (« Les traces de mon histoire — Floby », pochette trouvée), champs en lecture seule,
      « Appliquer » désactivé, statut expliquant la limite ID3.

---

---

## 34. Fiche technique du flux dans le popup « ! » du bandeau titre

**Demande.** « Afficher ces informations pour une vidéo dans l'interface de lecture YouTube, et afficher
les informations techniques du stream dans la fenêtre d'informations accédée avec le bouton (!) du
bandeau titre, après les infos glanées. »

**Comportement.** Le popup « ! » du bandeau now-playing garde la description YouTube puis, **en dessous**,
une section « Informations techniques du flux » : format et codec, débit et mode CBR/VBR, échantillonnage,
canaux, durée et taille du **MP3 mis en cache** pour ce morceau — mêmes champs que la fiche du popup
d'identification, sans les tags ni la pochette. Sans fichier en cache, la section explique qu'aucun
audio local n'existe et que le MP3 se met en cache au chargement. Rien n'est inventé : sans fichier, pas
de valeurs. Un morceau local n'affiche pas cette section (la fiche du popup d'identification la porte).

- [x] **Parseur partagé, pas de doublon.** `js/audio-info.js` devient un module dual
      (`module.exports` en Node, `window.AudioInfo` au navigateur) : `AudioInfo.parse` sert au
      navigateur **et** au serveur. Les accès à l'hôte (`ID3`, `LocalAPI`, `FolderLibrary`) passent par
      un `host()` qui renvoie `null` hors navigateur.
- [x] **Mise en forme partagée.** `AudioInfo.format(info, t, { tags })` remplace les fonctions
      `formatBytes/formatRate/formatDuration/channelLabel/infoRows/briefOf` du popup d'identification :
      mêmes libellés (`identify.info*`, `identify.channel*`, unités Ko/Mo/kHz) et même résumé pour les
      deux surfaces. `js/identify-song.js` délègue à `AudioInfo.format`.
- [x] **Nouvelle route `GET /api/audio-info/:id?src=yt|sc`** (`server/routes/audio.js`) : lit les
      256 premiers Kio du MP3 en cache avec le parseur partagé. Elle **ne lance jamais d'extraction** :
      `{ cached: false, source }` si le fichier est absent, `{ cached: true, fileName, info }` sinon.
      400 sur identifiant invalide, 500 si l'en-tête est illisible.
- [x] **Bandeau (`js/deck-controls.js`)** : la section est créée avec le popup et remplie à la première
      ouverture (une requête par morceau, `_npTechId`), sous `identify.*` pour les libellés ;
      `tr()` substitue `{{…}}`.
- [x] **CSS** : `.np-desc-tech*` (bloc fixe sous le corps défilant, séparateur, valeurs en grille
      `max-content 1fr`, `[hidden]` explicite) — le popup reste sous 500 px de haut.
- [x] **i18n** : 5 clés `deck.*` (titre, fichier du cache, chargement, absence de cache, indisponible).
- [x] **Tests** : `tests/test_audio_info.js` +9 vérifications (résumé, libellés, unités, `{tags:false}`,
      module dual requis par le serveur) ; `tests/test_now_playing.js` étendu (section affichée sous la
      description, fichier du cache nommé, champs techniques, pas de tags, cas « pas en cache »,
      aucune section pour un fichier local). `npm test` 46/46, `check:syntax` 121/121, `i18n:check` OK.
- [x] **Vérifié avec un vrai MP3 du cache** (serveur de test 5410, arrêté ensuite ;
      `K_H3lvSCVz8`) : route `cached: true, fileName K_H3lvSCVz8.mp3` ; popup « ! » →
      `Format MP3 · MPEG-1 Layer III (VBR)`, `Débit 137 kbps`, `Échantillonnage 48 kHz`,
      `Canaux stéréo`, `Durée 2:06:19`, `Taille 123,9 Mo` — identiques à `ffprobe`
      (`48000`, `2`, `129879510` octets, `7578.668 s`, `137100` b/s). Popup 420 × 300 px, bloc technique
      contenu, corps non défilant. Identifiant inconnu → `cached: false`, note explicative, 0 ligne.
- Hors v1 : fiche du flux distant réel (quand l'audio vient de Piped sans cache local), débit par
  segment, choix de la piste YouTube (audio-only vs muxée).

### Hors v1

- Durée de fade par entrée, réordonnancement, mix depuis une sélection partielle de la playlist.
- Fusionner `playlist.json` avec un scan du dossier : le JSON racine a priorité et remplace la liste ; le scan ne s'exécute qu'en son absence.
- Lecture d'un `path` hors dossier choisi : aucune route serveur n'expose le disque, et ça n'entre pas
  dans le périmètre du backend.

*(Ordre d'implémentation et risque : lignes 37 à 45 du tableau §20.)*

---

## 35. Fixtures audio réelles des tests d'identification

**Constat.** Vérifier l'identification (Shazam puis AcoustID) reposait sur des MP3 du volume externe
`MUSIC_DIV3`, donc sur une machine et un disque particuliers. Aucun test ne pouvait rejouer une
identification réelle, et le cas d'un fichier `.wav` n'était couvert par rien alors que la route et le
bouton 🔎 l'acceptent depuis §33.1.

- [x] **`tests/samples/` versionné** : `08-piste-8.mp3`, `09-piste-9.mp3`, `10-piste-10.mp3` (noms
      neutres, cas réel), `awilo-longomba-coupe-bibamba.mp3` (identité connue), `awilo-coupe-bibamba-30s.wav`
      (30 premières secondes du même titre converties avec ffmpeg) et `papi.wav` (WAV réel conservé comme
      exemple pour les fonctions à venir). Environ 19 Mo, documentés par `tests/samples/README.md`.
- [x] **Aucun test ne dépend plus du volume** : la fixture est copiée dans un dossier musique temporaire
      (`fs.mkdtempSync`) quand il en faut un, et une fixture absente produit un `SKIP:` avec succès au
      lieu d'un échec. Vérifié : plus aucune occurrence de `MUSIC_DIV3` ou `/Volumes/` dans `tests/`.
- [x] **Nouveau `tests/test_identify_samples.js`** (enregistré dans `tests/run-all.js`), sans réseau :
      `AudioInfo.isAudioFile` accepte chaque format, `/api/identify` accepte les fixtures par chemin,
      un WAV reste identifiable mais refuse l'écriture de tags (`unsupported-audio`, fichier intact),
      `shazamio-core` extrait une signature réelle (7997 ms) de chaque MP3 **et** de chaque WAV, et
      `fpcalc` en calcule l'empreinte (ignoré si le binaire manque).
- [x] **Identification en ligne facultative** (`YTWM_ONLINE_TESTS=1`) : les fixtures à identité connue
      doivent correspondre. Mesuré : `awilo-longomba-coupe-bibamba.mp3` **et**
      `awilo-coupe-bibamba-30s.wav` → Shazam « Awilo Longomba — Coupé Bibamba » ; les trois `piste N`
      et `papi.wav` ne correspondent pas, toléré et journalisé. Un WAV est donc bien identifiable de
      bout en bout, seul le retagage reste réservé aux MP3.
- [x] **Documentation** : `tests/README.md` décrit les fixtures et la variable d'activation ; la règle
      « une fixture absente = SKIP, jamais un échec » y est inscrite.
- [x] **Vérifié** : `npm test` 47/47 fichiers, `npm run check:syntax` 122/122, `npm run i18n:check` OK.

- Hors v1 : fixtures de WAV multicanal ou haute fréquence, échantillon SoundCloud, identification
  rejouée en CI (réseau et clés requis).

---

## 29. Internationalisation FR / EN

Le découpage exécutable, les décisions, les validations et le mini-skill d’ajout d’une langue sont centralisés dans [`il8n-plan-fr-en.md`](il8n-plan-fr-en.md). Ce fichier est la référence des tâches de ce chantier; ne pas dupliquer ici ses phases ni ses checklists.

- [~] En cours : tooltips FR/EN, modal Paramètres et alerte de repli terminés; decks/recherche et boutons de la fenêtre Playlist (dont démarrer/arrêter le mix et tooltips) sont localisés/testés. Voir `il8n-plan-fr-en.md` pour le détail.
- [ ] Reste : libellés/tooltips UI fixes non traduits, messages d’erreur applicatifs et messages API en anglais, mini-skill/validateur d’ajout de langue et régression manuelle FR/EN. Exclure les résultats, métadonnées et textes construits à partir de données dynamiques avant de passer la phase 46 à [x].

---

## 30. Couverture des tests

L'état mesuré, les zones non couvertes nommées et les phases de travail sont centralisés dans
[`improve-test-coveraga.md`](improve-test-coveraga.md). Ce fichier est la référence de ce chantier ;
ne pas dupliquer ici ses chiffres ni ses checklists.

- [x] Phase 1 terminée : `tests/coverage.js` + `npm run cov` (`.cov/` ignoré). Mesure de référence
      **72,4 %** sur 60 fichiers (11 889/16 424 lignes), reproductible ; `npm test` 29/29 et
      `npm run check:syntax` 100/100.
- [ ] À faire : combler les 5 modules jamais chargés (1 002 lignes, dont `js/bpm-detector.js` 520),
      puis `js/scratch.js` 25,7 %, `server/extract.js` 26,7 %, `js/local-load.js` 26,7 %,
      `js/audio-engine.js` 66,7 % (voix-off, `rampCrossfade`, scratch) et le reste de `js/app.js`
      66,6 % (`renderBar`, statuts, `setBeatLoop`). Voir `improve-test-coveraga.md`.
- [ ] Reste : helper `tests/lib/load-script.js` (facultatif : l'attribution par longueur suffit déjà),
      tri des 11 fichiers de `tests/` qui ne sont pas dans `tests/run-all.js`, seuil anti-régression.
      Ne pas promettre de couverture pour ce qui se vérifie seulement en navigateur (audio réel,
      décodage MP3, permissions de dossier).

---

## 36. Édition complète des métadonnées après identification

**Demande.** « Pouvoir éditer n'importe quel champ des résultats de l'identification, y compris le nom de
fichier, changer le titre, l'artiste et l'album avant de resauver le MP3 avec les nouvelles métadonnées
et le nouveau nom, sans oublier de supprimer celui avec l'ancien nom. » Puis : pouvoir le faire aussi
quand l'identification échoue, en renseignant un lien ou en important une image de pochette.

**Comportement.** Le popup d'identification n'impose plus rien : les six champs (titre, artiste, album,
année, genre, piste) et le nom final restent modifiables en toutes circonstances. « Appliquer » ne
réécrit que les tags dont la valeur change, remplace la pochette uniquement si l'utilisateur en fournit
une, écrit le MP3 sous le nouveau nom puis supprime l'ancien, et met la playlist à jour.

### 36.1 Interface (`index.html`, `js/identify-song.js`, `locales/web/*.json`)

- [x] Champs sans verrou : plus de `readOnly` sur une valeur déjà présente ; le formulaire est aussi
      rempli (vide, éditable) quand aucune correspondance n'est trouvée (`identify.manualEntry`).
- [x] Nom final reconstruit depuis titre + artiste tant qu'il n'est pas édité à la main ; les deux
      parties sont normalisées sur 200 caractères, côté navigateur et serveur.
- [x] Pochette manuelle : `#identify-artwork-upload` (JPEG, PNG, WebP) ou `#identify-artwork-url`
      (HTTPS). Une image choisie remplace la pochette existante ; celle trouvée par l'identification ne
      l'écrase jamais.
- [x] `saveTags()` scindé en `saveLibraryTrack()` (dossier servi par le backend) et `saveBrowserTrack()`
      (fichier choisi dans le navigateur) ; code mort supprimé (`reloadServerLocalPath`, variables
      inutilisées).

### 36.2 Écriture ID3 (`server/media.js`, `server/routes/identify.js`)

- [x] `rewriteMissingId3Tags()` ne remplace plus seulement les tags absents mais tout tag dont la valeur
      diffère ; le bloc ID3v1 de 128 octets est synchronisé quand il existe. L'audio reste identique
      octet pour octet (écriture atomique tmp + `rename`).
- [x] `addId3Artwork(input, artwork, replace)` : l'option `replace` remplace l'`APIC` existant au lieu
      de laisser le premier arrivé gagner.
- [x] Renommage : nouveau fichier écrit, `queueStore.renameLocalPath()`, puis `unlink` de l'ancien ;
      `unlink` du nouveau si la mise à jour de la playlist échoue.
- [x] Un nom fourni suffit à nommer le fichier ; titre et artiste ne sont exigés que pour en proposer un
      quand le client n'en envoie pas.

### 36.3 Contrôles revus (plafonds inutiles)

- [x] **Plafond de pochette unique** : `MAX_ARTWORK_BYTES` dans `server/media.js` (16 Mio), exporté et
      importé par la route. Trois valeurs divergeaient (client 8 Mio, route 8 Mio, `validateArtwork`
      5 Mio) — le plus petit gagnait.
- [x] **Le client ne vérifie plus la taille** de l'image, seulement son format ; le serveur reste seul
      arbitre. Message d'erreur sans chiffre arbitraire.
- [x] **Métadonnées ID3** : total 16 Ko → 64 Ko (le plafond de 4 Ko par champ reste, un titre n'a pas
      besoin de plus).
- [x] **Sauvegarde sans changement** : 409 `tags-already-present` supprimé. Une sauvegarde qui ne change
      rien répond `200 {saved: true, written: []}` sans toucher au fichier. Code HTTP et branche client
      retirés.
- [x] **`getRecording()` facultatif** : un fournisseur de correspondance indisponible n'empêche plus
      d'écrire les tags ni de renommer (`optionalRecording()`), l'enrichissement (pochette) est
      optionnel. L'identifiant reste validé (`recognition-invalid-id`).
- [x] **`rejectSymlinkPath()` supprimée** : `resolveFile()` résout déjà `realpath` et borne la racine,
      donc le fichier retourné et son dossier sont sûrs. La vérification refusait en plus les liens
      symboliques internes légitimes.

### 36.4 Écueils

- ⚠️ **`express.json({ limit: '8kb' })` + pochette base64 = HTTP 413.** Toute image de plus de ~6 Ko
  faisait échouer `/api/identify/save`. La limite suit désormais le plafond de pochette (24 Mo pour
  16 Mio en base64). Le message d'erreur du navigateur ne dit pas « JSON trop gros ».
- ⚠️ **Un en-tête HTTP est plafonné à ~16 Ko par Node.** Transporter une image dans
  `X-Manual-Artwork` marchait en test avec 5 octets et échouait en pratique. D'où le corps encadré
  `application/x-ytwm-tagged` (`uint32 BE` + JSON + audio) sur `/api/identify/tagged-file` ; l'ancien
  format en en-têtes reste accepté quand il n'y a pas d'image.
- ⚠️ **Un plafond recopié dans trois fichiers diverge silencieusement.** Une constante, un export, un
  import.
- ⚠️ **Un échec d'enrichissement n'est pas un échec de sauvegarde.** Ne jamais laisser un appel réseau
  facultatif conditionner une écriture disque.

### 36.5 Validation

- [x] `tests/test_identify_routes.js` : sauvegarde avec titre/artiste/album édités et nouveau nom →
      ancien fichier supprimé, les trois tags écrits ; fichier sans artiste renommé (200) ; rejeu
      identique → `written: []` ; `getRecording` en panne → tags écrits quand même ; lien symbolique
      interne → tags posés sur la cible ; pochette de 24 Ko par JSON (jamais 413) ; corps encadré
      (tags + pochette + audio identiques) et corps tronqué (400).
- [x] `tests/test_identify_song.js` : champs éditables, envoi encadré (tags et image dans le corps,
      zéro en-tête `X-ID3-Tags`), relecture de la charge utile et du MP3 qui la suit.
- [x] `tests/test_id3_write.js` : remplacement d'`APIC` existant, préservation des autres frames.
- [x] `npm test` 47/47, `npm run check:syntax` 122/122, `npm run i18n:check` OK.
- [x] Non-vacuité vérifiée : sabotage volontaire d'une assertion du cas symlink (`'Jazz'` → `'Rock!'`),
      test rouge puis restauré — la branche s'exécute vraiment et compare le tag réellement écrit.

### 36.6 Fenêtre d'identification : la correspondance est du texte, pas un menu

**Demande.** « Je voudrais que le texte *Identified match* soit sélectionnable comme le reste ; je ne
vois pas à quoi sert le menu déroulant, il ne sert à rien. »

**Constat.** `#identify-song-candidate` était un `<select>` rempli avec les correspondances retournées
par `/api/identify`. Or la voie Shazam en renvoie **toujours exactement une** (`music-recognition.js` :
`return [{…payload.track…}]`), donc le menu n'avait jamais qu'une option, et son texte n'était ni
sélectionnable ni copiable. Seul le repli **AcoustID** (quand Shazam ne trouve rien *et* qu'une clé
`ACOUSTID_APP_KEY` est configurée) peut renvoyer jusqu'à 8 correspondances triées par score — cas rare,
mais qui justifiait de garder un choix.

**Comportement.** La correspondance s'affiche en **texte** sélectionnable. Quand AcoustID en propose
plusieurs, chaque proposition devient une **ligne cliquable** (texte, pas de menu) qui recharge la fiche
du candidat ; la ligne retenue est marquée (`aria-pressed`).

- [x] `index.html` : `<label for>` + `<select>` remplacés par un libellé `identify.candidate` (`<p>`) et
      un conteneur `#identify-song-candidate` (`.identify-candidates`), même identifiant DOM.
- [x] `js/identify-song.js` : `fillCandidates()` peint `<p class="identify-candidate-value">` pour une
      correspondance unique et des `<button class="identify-candidate-choice">` au-delà (délégation de
      clic, `markCandidate()` pour `aria-pressed`) ; `loadCandidate(recordingId)` prend l'identifiant en
      argument au lieu de lire `select.value` ; `setBusy()` ne désactive plus de contrôle.
- [x] **`init()` rendue idempotente** (`wired`) : le module s'initialise seul *et* est appelé
      explicitement au démarrage ; deux câblages posaient deux écouteurs, donc deux chargements de la
      correspondance cliquée (les deux requêtes identiques dans le test). Le `<select>`/`change`
      masquait ce défaut.
- [x] `css/styles.css` : `.identify-candidate-value` et `.identify-candidate-choice` en `user-select:
      text` (donc copiables), ligne retenue bordée en bleu ; `.identify-dialog-form select` retiré du
      sélecteur de champ (plus de `<select>` dans cette fenêtre).
- [x] Aucune clé i18n nouvelle, aucun changement serveur : `identify.candidate` reste le libellé.
- [x] Tests (`tests/test_identify_song.js`) : plus aucun `<select>` dans la fenêtre ; une correspondance
      donne un seul `.identify-candidate-value` avec `titre — artiste — fournisseur`, sans ligne
      cliquable ; deux correspondances donnent deux lignes, la meilleure `aria-pressed="true"`, le clic
      sur la seconde recharge `/api/identify/recording` **une seule fois** avec son identifiant et
      inverse le marquage. Non-vacuité : `multiple` figé à `false` → rouge ; garde d'`init()` retirée →
      rouge.
- [x] `npm run check:syntax` (128/128), `npm test` (51/51), `npm run i18n:check`.

---

## 40. Identification : signature au bon endroit et contre-vérification AcoustID

**Demande.** « Il y a des cas où la détection peut renvoyer plusieurs résultats selon l'endroit dans
l'audio : il serait bien de faire un essai d'identification avec une signature probante, car les morceaux
ne démarrent pas forcément au début, mais plusieurs secondes après. Il faudrait utiliser la détection de
hauteur du son pour trouver un moment plus probant, avec une signature prise au cue quand on demande
l'identification d'un audio en cours de lecture dans un deck, et essayer systématiquement AcoustID pour
contre-vérifier, en ajoutant le résultat. »

**Constat.** Deux angles morts. (1) La signature partait **toujours de l'octet zéro** :
`recognizeBytes(new Uint8Array(bytes), 0, 8)` sur la tête du fichier. Un morceau précédé de 20 s
d'introduction muette ou d'un décompte n'était jamais reconnu, et l'identification d'un deck en lecture
analysait le début du fichier au lieu du passage qu'on écoute. (2) AcoustID ne servait que de **repli**
(`if (shazamMatches.length) return shazamMatches`) : aucune contre-vérification, aucun moyen de voir si
un second fournisseur confirme ou contredit Shazam.

**Comportement.** Le client choisit **où** prendre la signature, le serveur y découpe la fenêtre et
consulte **les deux fournisseurs**.

### 40.1 Position de la signature — `js/identify-song.js`

- [x] `deckCuePosition(deck)` : position de lecture du deck (`player.getCurrentTime()`), à défaut le cue
      mémorisé (`state.cue[deck]`), à défaut 0. Une identification depuis la playlist part de 0.
- [x] `probeStartSec(deck, cueAt)` : réutilise **`TrackSilence.measure()`** (§28.12, même analyse de
      niveau RMS par trame de 64 ms) pour obtenir `headSilence` et démarrer à `cueAt + headSilence`
      — donc au premier son soutenu, pas avant. Plafond : `durée − 12 s` pour garder de la matière, et
      repli sur `cueAt` si la mesure est indisponible (aucun nouveau décodeur écrit).
- [x] La position retenue est **annoncée dans le journal** (`identify.signatureWindow`, « Signature prise
      à 0:49 : début du son réellement entendu »).
- [x] `startSec` accompagne la requête (`{ path, startSec }`). Pour un fichier choisi dans le navigateur
      (pas de chemin côté serveur), `sampleBody()` découpe la tranche MP3 côté client avec
      `Mp3Slice.sliceMp3Window` (le module du scratch et de la mesure) ; toute erreur renvoie le fichier
      tel quel.

### 40.2 Fenêtre côté serveur — `server/music-recognition.js`, `server/routes/identify.js`

- [x] `signatureSample(filePath, startSec)` : si `startSec ≥ 0,5 s`, `media.cutAudioSegment` (ffmpeg,
      `-c copy`) écrit une fenêtre de `SIGNATURE_WINDOW_SEC` (12 s) dans un fichier temporaire, lu puis
      supprimé ; sinon la tête du fichier (`readSample`, borne 16 Mio inchangée).
- [x] Découpe impossible (ffmpeg absent, format non sécable) → **repli silencieux sur la tête** :
      l'identification n'échoue jamais à cause de la fenêtre, et `startSec` revient à 0 dans la réponse.
- [x] `cutSegment` injectable (`options.cutSegment`) : les tests ne lancent pas ffmpeg.

### 40.3 AcoustID systématique — `server/music-recognition.js`

- [x] Nouvelle méthode `identify(filePath, appKey, userKey, { startSec })` → `{ matches, acoustid,
      startSec }`. `identifyFile()` reste l'enveloppe qui renvoie `matches` (compatibilité des appels et
      des tests existants).
- [x] Après un match Shazam — et pas seulement en cas d'échec — l'empreinte Chromaprint est calculée et
      AcoustID interrogé dès qu'une clé d'application est disponible.
- [x] `mergeAcoustIdMatches()` : la **même piste** (clé `titre|artiste` sans accents ni ponctuation,
      `recordingKey`) ne crée pas de doublon — la correspondance Shazam reçoit `confirmedBy: 'AcoustID'`
      et `confirmScore` ; une piste **différente** est ajoutée à la suite (maximum 3), avec son
      `provider: 'AcoustID'`.
- [x] Toute erreur AcoustID (fpcalc absent, quota, réseau, MusicBrainz 503) est ignorée : `acoustid`
      revient `{ checked: false }` et le résultat Shazam est renvoyé tel quel.
- [x] La réponse `/api/identify` expose `startSec` et `acoustid: { checked, confirmed, added }`.

### 40.4 Interface

- [x] `optionLabel()` ajoute « · confirmé par AcoustID » (`identify.confirmedBy`) sur une correspondance
      recoupée ; les pistes supplémentaires apparaissent comme des lignes cliquables (§36.6).
- [x] Journal du processus : `signatureWindow`, `acoustidConfirmed` / `acoustidChecked`, `acoustidAdded`
      ({{count}}). Clés FR/EN ajoutées, registres `file://` régénérés.

### 40.5 Validation

- [x] `tests/test_music_recognition.js` : AcoustID confirmant Shazam → **une** correspondance avec
      `confirmedBy: 'AcoustID'` et `confirmScore` ; piste différente → 2 correspondances, `added: 1` ;
      fpcalc absent → Shazam seul, `checked: false` ; `startSec: 49.5` → `cutSegment` appelé avec
      `(49.5, 61.5)`, signature prise sur les octets de la fenêtre, `startSec` renvoyé ; découpe en échec
      → repli tête, `startSec: 0`, identification réussie, **aucun fichier temporaire** restant.
- [x] `tests/test_identify_routes.js` : `{ path, startSec: 49.5 }` → le moteur reçoit 49.5 et la réponse
      renvoie `startSec` + `acoustid` + `confirmedBy`.
- [x] `tests/test_identify_song.js` : signature prise à `49.5` (lecture 47 s + 2,5 s de silence de tête)
      avec la ligne de journal ; deck arrêté mais cue à 30 s → `startSec: 30` ; playlist → `startSec: 0`.
- [x] Non-vacuité : AcoustID remis en simple repli → rouge ; `startSec` ignoré → rouge ; `confirmedBy`
      retiré → rouge.
- [x] `npm run check:syntax` 128/128, `npm test` **51/51**, `npm run i18n:check` OK.

### 40.6 Écueils

- ⚠️ **Un fichier temporaire par identification décalée** : `ytwm-signature-<uuid>.mp3` dans `os.tmpdir()`,
  supprimé dans le `finally`. Il ne doit jamais grossir : la fenêtre est de 12 s, jamais le fichier.
- ⚠️ **La fenêtre doit rester ≥ la signature** (`SIGNATURE_SECONDS` 8 s, fenêtre 12 s). Une fenêtre plus
  courte que 8 s produirait une signature tronquée que Shazam refuse.
- ⚠️ **Ne pas confondre confirmation et doublon** : la clé de comparaison est normalisée
  (accents, ponctuation, casse, articles conservés). Deux interprétations différentes du même titre
  restent deux lignes — c'est voulu, l'utilisateur choisit.
- ⚠️ **MusicBrainz est limité à ~1 requête/s** : `lookupAcoustId` ne fait que l'appel AcoustID, les
  métadonnées de la piste choisie arrivent avec `/api/identify/recording`. Ne pas précharger les
  MusicBrainz des correspondances non choisies.
- ⚠️ **AcoustID reste facultatif** : sans clé d'application, `acoustid.checked` est faux et l'interface
  garde le message existant (`noMatchNeedsAcoustidKey`). Aucun échec bloquant.
- ⚠️ **Le cue d'un deck n'est pas toujours la position courante** : en lecture, c'est `currentTime` qui
  fait foi (le morceau a avancé) ; le cue mémorisé ne sert que si la voie est à l'arrêt.
- ⚠️ **Ne pas mesurer le silence pour un fichier choisi dans le navigateur** : `TrackSilence` est indexé
  par voie et alimenté par le tracé d'onde du lecteur DJ. Pour un fichier hors deck, `probeStartSec` part
  de 0 (comportement antérieur) et la tranche MP3 n'est pas découpée.

**Vérification réelle (2026-12-18, clé AcoustID enregistrée dans le navigateur, serveur 5400).**
`tests/samples/awilo-longomba-coupe-bibamba.mp3` (264 s), `fpcalc` présent :

| signature lue à | AcoustID | lignes affichées |
|---|---|---|
| 0 s | `{checked:true, confirmed:true, added:3}` | 4 |
| 30 s | identique | 4 |
| 45 s | identique | 4 |

Lignes obtenues : 1) `Coupé bibamba — Awilo Longomba [Shazam · confirmé AcoustID]`, 2) `Coupé Bibamba —
Awilo Longomba, Jocelyne Béroard [AcoustID 98 %]`, 3) `Coupé Bibamba — Awilo Longomba, Jocelyne
Berouard [AcoustID 98 %]`, 4) `Oupe Bibamba — Awilo Longomba [AcoustID 95 %]`. Les entrées 2 et 3 sont
deux orthographes réelles du même crédit : elles restent **deux lignes** (l'ambiguïté est réelle, ce
n'est pas un doublon). Un fichier sans correspondance (`10-piste-10.mp3`) renvoie `checked:true`,
`confirmed:false`, `added:0`, zéro ligne. Aucun fichier `ytwm-signature-*` ne reste dans `os.tmpdir()`.

**Dédoublonnage.** Deux entrées AcoustID **strictement identiques** après normalisation (même titre,
mêmes crédits, deux MBID) ne produisent qu'une ligne, la mieux notée ; c'est le seul cas fusionné, et
c'est testé (`deduped.matches` → Shazam + un seul `mb-…`).

**Clé requise.** La contre-vérification n'a lieu que si une clé d'application AcoustID est disponible :
en-tête `Acoustid-App-Key` envoyé par le client depuis `localStorage` (Paramètres → Repli AcoustID), ou
`ACOUSTID_APP_KEY` dans l'environnement du serveur. Sans clé : `acoustid.checked` reste faux et le
résultat Shazam est renvoyé seul, sans message d'erreur.

**Hors v1.** Plusieurs essais successifs (signature à 0, puis à T, puis à 2T) jusqu'à obtention d'un
match ; pondération des fournisseurs ; fusion des orthographes voisines d'un crédit (Levenshtein) ;
détection de tonalité/beat au lieu du niveau pour choisir la fenêtre ; identification d'un flux distant
non mis en cache ; AcoustID sur les fichiers non MP3 sans Chromaprint.

---

## 41. Fiche d’information unique, métadonnées complètes et identification intégrée

**Demande.** « Il doit toujours y avoir un bouton `! info` au lieu de la loupe Identify, qui affiche les infos connues sur le morceau ouvert, quelle que soit la source. Le bouton Identify se trouve dans la fenêtre d’information, deck ou playlist ; ses résultats s’affichent sous les informations connues, sans masquer commentaires et autres métadonnées sauvegardées ou récupérées. »

**Comportement livré.** Les deux decks et toutes les lignes de playlist ont désormais le même bouton `!`. Il ouvre la fiche partagée `#queue-info-modal`, qui réunit informations de catalogue, données audio locales/en cache, commentaires et métadonnées récupérées. Le bouton **Identifier** n’apparaît qu’à l’intérieur de cette fiche ; le panneau de correspondances s’ouvre sous les données déjà présentes. YouTube/SoundCloud sont identifiés à partir de leur MP3 **déjà en cache** : ouvrir la fiche ou demander l’identification ne lance pas d’extraction. Une piste distante non prête affiche une erreur explicite et peut être réessayée après préparation. Les candidats distants sont consultables en lecture seule ; l’écriture ID3 demeure limitée aux fichiers locaux MP3.

### 41.1 Fiche commune (`js/deck-controls.js`, `js/queue-panel.js`, `index.html`)

- [x] Bouton `!` présent sur chaque source de deck et chaque ligne de playlist ; suppression des actions séparées `🔎 Identify` dans ces vues. Les anciens popups descriptif/technique du deck sont retirés.
- [x] Le deck ouvre la même fiche que la playlist ; la vignette, le titre et le bouton `!` de chaque ligne ouvrent aussi cette fiche.
- [x] Identification déplacée dans `#queue-info-modal`; le panneau de résultats et d’édition est intégré sous la liste des informations connues. Annuler replie seulement le panneau, fermer la fiche ferme les deux.
- [x] Description complète, titre, artiste/uploader, source/URL/ID, date, vues, durée/cue et infos de fichier rendus en texte sûr. YouTube utilise `/api/meta/:id`, SoundCloud `/api/sc/resolve`; une réponse plus récente remplace les champs vides/obsolètes de la playlist.
- [x] Le deck transmet son `File` ou chemin local à la fiche afin de pouvoir lire l’en-tête même pour un fichier importé du navigateur.

### 41.2 Commentaires et métadonnées (`js/id3.js`, `js/audio-info.js`, `server/media.js`, `server/routes/audio.js`)

- [x] Le parseur ID3 récupère `COMM`, `TXXX` et le JSON du commentaire `YTWM`; le rendu montre le contenu complet des commentaires et champs utilisateur, plus ID YouTube, vues et date du stamp.
- [x] Les commentaires Vorbis/Opus non image sont aussi rendus ; la grosse valeur `METADATA_BLOCK_PICTURE` n’est pas convertie en texte.
- [x] `/api/audio-info/:id` joint les tags texte, `COMM`, `TXXX` et stamp YTWM au parse technique côté serveur (le navigateur ne perd donc pas les métadonnées des MP3 en cache).
- [x] `yt-dlp --embed-metadata` est explicitement activé pour les MP3 SoundCloud ; les frames standard, dont la description, restent accessibles localement.
- [x] Le stamp YouTube YTWM est versionné et inclut désormais le compteur de vues. Lors d’un export complet, le serveur enrichit une **copie temporaire téléchargée**, attend la fin du tag, conserve les frames ID3 standard et l’audio, puis supprime la copie. Le cache de lecture n’est pas modifié.

### 41.3 Identification de toutes les sources (`js/identify-song.js`, `server/routes/identify.js`)

- [x] Le même moteur accepte un chemin/fichier local ou `{ id, src, startSec }` pour un MP3 distant déjà en cache (`src=yt|sc`). Le cue/point de lecture reste transmis pour la fenêtre de signature.
- [x] Cache absent → HTTP 404 `audio-not-cached` avec message explicite ; aucune extraction implicite. Cache présent → reconnaissance sur le fichier de cache, sans option d’écriture des tags.
- [x] La fiche et les résultats restent dans un seul panneau. Une identification distante ne rend pas modifiable ni enregistrable le MP3 partagé du cache ; l’enregistrement demeure possible sur le MP3 local, comme avant.

### 41.4 Validation

- [x] `tests/test_now_playing.js` : bouton `!` sur local, YouTube et SoundCloud ; aucune loupe séparée ; description, vues et date conservées lors du passage à la fiche.
- [x] `tests/test_queue_panel.js` : `!` sur chaque ligne, ouverture fiche, appel Identify depuis la fiche, infos de vues, description YouTube complète, tags/commentaires ID3 et source locale.
- [x] `tests/test_identify_song.js` : panneau inline sous les infos, flux local MP3/FLAC conservé, écriture locale existante, identification distante `{ id, src, startSec }` en lecture seule.
- [x] `tests/test_identify_routes.js` : source distante sans cache → 404 `audio-not-cached`; fichier présent dans le cache → route reconnaît ce chemin avec `startSec` demandé.
- [x] `tests/test_id3.js` : stamp YTWM, commentaire `COMM` complet et champ `TXXX` vérifiés.
- [x] `tests/test_loop_export.js` : export YouTube reçu avec stamp v2 et vues; audio après les tags inchangé; cache de lecture intact; découpe de boucle et stamp 512 octets préservés.

---

## 37. Inclusion d'une entrée dans la lecture de la playlist

**Demande.** « Pour chaque élément de la playlist dans la fenêtre dédiée, je voudrais une case à cocher, à
gauche, initialement cochée, pour indiquer l'inclusion dans la playlist ; l'utilisateur peut
décocher/cocher la case du morceau, pour ne pas le prendre en compte dans la lecture de la playlist. »

**Comportement.** Chaque ligne de la popup `♫ Playlist` commence par une case à cocher, cochée par
défaut. Décochée, l'entrée **reste dans la playlist** (ordre, index, export JSON et compteur inchangés)
mais n'est plus lue : `▶ Lancer le mix` l'ignore, et la tête de playlist des decks passe à l'entrée cochée
suivante. Le choix est enregistré côté serveur, donc il survit au rechargement et se retrouve dans le
JSON exporté.

### 37.1 Serveur (`server/queue-store.js`, `server/routes/queue.js`)

- [x] Champ `included` (booléen) sur chaque entrée, **cochée par défaut** : `pickFields()` fait
      `row.included !== false`, donc les fichiers `cache/queue.json` écrits avant ce champ restent
      entièrement inclus (aucune migration).
- [x] `setIncluded(index, included)` dans le store : même validation d'index que `removeAt()` (404
      `no-such-index`), écriture atomique sérialisée, aucun décalage d'index.
- [x] `PATCH /api/queue/:index` avec `{ included: boolean }` → `200 {index, included, count}` ;
      `400` si l'index est invalide ou si `included` n'est pas un booléen, `404` hors bornes,
      `403` sans `X-Local-Token`. La route est déclarée après `PATCH /api/queue/local-path` pour que
      ce dernier continue de gagner.
- [x] `describe()` renvoie `included`, et `normalizeItem()` l'accepte à l'ajout : une playlist importée
      conserve ses cases décochées.
- [x] Aucune route nouvelle au-delà de ce PATCH : le champ suit la ligne, la ligne ne bouge pas.

### 37.2 Interface (`js/queue-panel.js`, `css/styles.css`, locales)

- [x] `buildRow()` insère `<input type="checkbox" class="queue-include">` **en première colonne**,
      `checked` selon `item.included`, avec `title`/`aria-label` localisés (`tooltips.playlist.includeEntry`,
      `includeEntryAria`).
- [x] Bascule sur l'événement `change` (délégation sur `#queue-body`) : état local immédiat, puis
      `PATCH`. Un échec remet la case et la ligne dans leur état précédent (jamais de playlist
      silencieusement différente de l'affichage).
- [x] Aucun re-rendu complet au clic : `paintIncluded()` ne touche que la ligne concernée
      (classe `is-excluded`, textes à 45 % d'opacité). Une playlist de 1 270 entrées n'est pas reconstruite.
- [x] `signatureOf()` inclut `included` : un changement fait dans une autre fenêtre rafraîchit la liste
      au polling de 3 s.
- [x] `top()` saute les entrées décochées ; le bouton `▶ Lancer le mix` est désactivé quand plus aucune
      entrée n'est cochée.
- [x] JSON : `included` ajouté à `exportRow()` / `normalizeImportRow()` (défaut `true`), donc le
      round-trip `⬇ Save` → `⬆ Load` conserve les cases. `version` reste 2 (champ optionnel).
- [x] CSS : une colonne de 18 px en tête de grille (mobile comprise, les colonnes suivantes décalées),
      `.queue-include` (accent-color bleu) et `.queue-row.is-excluded` (titres, vignette, durée et cue
      atténués).

### 37.3 Mix (`js/playlist-mix.js`)

- [x] `start()` ne garde que les entrées cochées et mémorise leur **position dans la playlist complète**
      (`state.positions`), sinon le surlignage des lignes désignerait la mauvaise piste.
- [x] `status()` expose `position` et `nextPosition` (positions complètes) en plus de `index` (rang dans
      les entrées cochées, qui reste la base du compteur `Mix i/n`).
- [x] Tout décoché : `start()` ne démarre pas et publie un message d'aide
      (« Tous les morceaux sont décochés… »).
- [x] `resumeFrom()` (▶ manuel sur une ligne) joue l'entrée cliquée **même décochée**, puis reprend
      l'enchaînement sur les entrées cochées qui la suivent.

### 37.4 Écueils

- ⚠️ **Le décochage n'est pas une suppression** : ne jamais retirer la ligne (sinon l'ordre de la setlist
  et les index de suppression changent sous le curseur de l'utilisateur).
- ⚠️ **Deux index différents** : `index` = rang dans la liste affichée (utilisé par ▶ et 🗑), position =
  rang dans les entrées cochées du mix. Confondre les deux décale le surlignage dès la première entrée
  décochée.
- ⚠️ **`row.included !== false` partout**, jamais `row.included === true` : un champ absent doit valoir
  « cochée » (fichiers de playlist et JSON antérieurs).

### 37.5 Validation

- [x] `tests/test_queue_playlist.js` : cochée par défaut, `setIncluded()` ne retire ni ne décale la
      ligne, index hors bornes → `no-such-index`, décochage relu après redémarrage, les autres entrées
      restent cochées.
- [x] `tests/test_queue_panel.js` : une case par ligne, cochée par défaut, libellés i18n, décoche →
      `PATCH /api/queue/1 {included:false}` + ligne atténuée + entrée toujours présente, recoche,
      `top()` saute une tête décochée, `▶ Lancer le mix` désactivé quand tout est décoché puis réactivé.
- [x] `tests/test_playlist_mix.js` : entrée décochée jamais préchargée, `total` = nombre d'entrées
      cochées, `position`/`nextPosition` corrects, enchaînement qui saute la décochée, refus explicite
      quand tout est décoché.
- [x] `npm run check:syntax` 122/122, `npm test` 47/47, `npm run i18n:check` OK.
- [x] Vérifié sur un serveur de test (port 5410, `cache/queue.json` sauvegardé puis restauré, serveur
      arrêté ensuite) : `PATCH /api/queue/1270 {included:false}` → `200 {included:false}`, relecture
      `included:false` à l'index 1270, champ écrit dans `cache/queue.json`, `404` hors bornes, `400`
      sans `included`, `403` sans jeton.

---

## 38. Inclusion globale des lignes filtrées de la playlist [ ]

**Demande.** Ajouter dans la fenêtre `♫ Playlist` une case globale qui coche ou décoche les morceaux
**affichés par le filtre en cours**, afin de choisir rapidement les morceaux pris en compte par
`▶ Lancer le mix` et la tête de playlist.

**Décisions.** Le filtre reste strictement visuel : `state.items`, l'export JSON, les index de lignes et
la playlist persistée entière ne sont jamais filtrés. La case globale porte donc uniquement sur les
`.queue-row` actuellement visibles (`hidden === false`) : un filtre vide vise toute la playlist, un
filtre sans résultat désactive la case sans écrire. Son état est tri-état natif : cochée si toutes les
lignes visibles sont incluses, décochée si toutes sont exclues, `indeterminate` si elles sont mélangées.
Un clic coche tout sauf quand toutes sont déjà cochées, cas où il décoche tout. Les lignes masquées ne
changent jamais.

### 38.1 Écriture groupée et atomique (`server/queue-store.js`, `server/routes/queue.js`)

- [ ] Ajouter `setIncludedMany(indices, included)` à côté de `setIncluded()`
      (`server/queue-store.js:151`) : dédupliquer les indices, valider **tous** les entiers et bornes
      avant toute mutation, appliquer la même valeur `included !== false`, puis appeler `persist()` une
      seule fois. Une liste vide est valide, ne modifie rien et répond sans écriture ; un indice invalide
      ne modifie aucune entrée.
- [ ] Ajouter `PATCH /api/queue/included` **avant** la route paramétrée
      `PATCH /api/queue/:index` (`server/routes/queue.js:190`) afin que `included` ne soit pas analysé
      comme un index. Contrat : `{ indices: number[], included: boolean }` →
      `200 { ok: true, indices, included, count }`; `400` pour corps, type, doublon non normalisable ou
      indice invalide; token local obligatoire. Une limite de corps JSON explicite et bornée protège une
      liste entière sans accepter d'autre champ.
- [ ] Conserver `PATCH /api/queue/:index` pour une ligne seule : la bascule globale ne l'appelle pas N
      fois. La persistance est ainsi atomique et le polling d'une autre fenêtre ne peut jamais voir une
      sélection à moitié écrite.

### 38.2 Contrôle global (`index.html`, `js/queue-panel.js`, CSS et i18n)

- [ ] Dans `#queue-search` (`index.html:106`), ajouter un libellé compact avec
      `#queue-include-visible` et son texte localisé. Il reste près du filtre et du compteur
      `#queue-search-count`, pas dans l'en-tête d'actions : son périmètre est la liste affichée, pas la
      playlist entière.
- [ ] `QueuePanel.init()` résout et câble le contrôle. Extraire un seul helper qui retourne les lignes
      visibles et leurs `data-index`; `applyFilter()` (`js/queue-panel.js:102`) et `render()` le
      rappellent pour synchroniser `checked`, `indeterminate`, `disabled` et le libellé après chaque
      recherche, effacement, polling ou rendu.
- [ ] Au changement, figer les indices visibles et la valeur cible, désactiver le contrôle pendant le
      `PATCH /api/queue/included`, mettre les cases et les styles `is-excluded` à jour localement par
      `paintIncluded()` (`js/queue-panel.js:593`), puis relire la playlist. En erreur, restaurer les
      états précédents des seules lignes touchées et réactiver le contrôle ; aucune ligne masquée ne doit
      être affectée.
- [ ] Ajouter les clés FR/EN de libellé, `title` et `aria-label`; le texte doit préciser « morceaux
      affichés ». La case reste accessible au clavier et annonce son état tri-état au lecteur d'écran.
- [ ] Ajouter seulement les règles nécessaires à l'alignement du contrôle dans `.queue-search`
      (`css/styles.css:2362`), sans modifier la grille des lignes ni dupliquer `.queue-include`.

### 38.3 Tests et verrou de sortie

- [ ] `tests/test_queue_playlist.js` : `setIncludedMany()` change plusieurs indices, persiste une seule
      fois, rejette une entrée hors bornes sans mutation et conserve les autres champs/positions.
- [ ] `tests/test_queue_routes.js` : route groupée avant `/:index`, corps invalide et jeton absent,
      réponse groupée, puis relecture des valeurs persistées.
- [ ] `tests/test_queue_panel.js` : filtre actif sur un sous-ensemble, clic global → un seul PATCH
      groupé avec les seuls indices visibles; filtre vide → toutes les lignes; état mixte →
      `indeterminate`; aucun résultat → contrôle inactif et aucune requête; échec → rollback visuel;
      le bouton `▶ Lancer le mix` suit le résultat.
- [ ] Passes : `npm run check:syntax`, `npm test`, `npm run i18n:check`, puis navigateur sur une playlist
      de test avec filtre actif. Vérifier que la liste filtrée seule change, que le re-polling 3 s garde
      la recherche et l'état global, et restaurer `cache/queue.json` après la passe serveur.

### 38.4 Hors périmètre

- Ne pas ajouter de sélection multiple pour supprimer, exporter, déplacer ou jouer les lignes : ce
  contrôle ne pilote que `included`.
- Ne pas changer la définition du filtre ni inclure des lignes masquées « parce qu'elles existent dans
  `state.items` » : cela contredirait le geste annoncé et rendrait une recherche dangereuse.

---

## 39. Métadonnées du fichier d'une entrée de playlist

**Demande.** « Afficher les méta info du fichier de l'élément dans la playlist, par clic sur la vignette
ou le titre. »

**Comportement.** Dans la popup `♫ Playlist`, cliquer la vignette ou le titre d'une ligne ouvre
`#queue-info-modal` : titre, artiste et extrait programmé de l'entrée (ce que la playlist sait déjà,
sans lire de fichier), puis la fiche technique du fichier — format et codec, débit et mode CBR/VBR,
échantillonnage, canaux, résolution, durée, taille, version et taille du tag, titre/artiste/album/date/
genre/piste intégrés, pochette. Une seule ligne « Durée » : celle du fichier remplace la durée annoncée
dès que l'en-tête est lisible. Aucune extraction n'est déclenchée : un flux dont le MP3 n'est pas encore
en cache affiche la raison, avec la durée annoncée.

- [x] **Réutilisation, pas de nouveau moteur.** `AudioInfo.format()` produit les lignes,
      `AudioInfo.renderRows()` (nouveau, une quinzaine de lignes) les peint : `js/identify-song.js` et
      `js/deck-controls.js` construisaient chacun leur copie de la boucle `dt`/`dd`, supprimées. Libellés
      techniques toujours empruntés à `identify.*` ; traduction et interpolation par
      `I18n.t(key, params)`, aucun helper de substitution locale.
- [x] **Popup = mécanisme existant.** `#queue-info-modal` est un `.modal` (`modal-backdrop`,
      `modal-content`, `modal-header`, `modal-close`) comme la playlist et les réglages : fermeture par
      croix, fond et Échap — Échap ferme la fiche avant la playlist, et fermer la playlist ferme la fiche.
      CSS ajouté : largeur du corps, remplissage, curseur et survol de la vignette et du titre.
- [x] **Trois sources de lecture, une seule route nouvelle : aucune.** MP3 local (`FolderLibrary.resolve`
      puis `/api/library/file`), MP3 en cache d'un flux (`GET /api/audio-info/:id?src=`) et, quand cette
      route n'existe pas (serveur embarqué de l'application Android), en-tête lu par plage sur
      `/api/audio/:id` via la source `{ kind: 'url', url }` d'`AudioInfo.inspect` — `readUrl` est
      partagé avec `readServer`, donc un seul lecteur Range.
- [x] **Clés i18n** : `playlist.infoTitle`, `playlist.infoFile`, `playlist.infoCue`,
      `playlist.infoSourceLocal`, `tooltips.playlist.showInfo` et `…showInfoAria`, dans les deux
      catalogues et les registres `file://` régénérés.
- [x] **Tests** : `tests/test_queue_panel.js` (clic titre et vignette, fiche du MP3 en cache, flux sans
      MP3, repli par plage quand la route manque, MP3 local, une seule ligne « Durée », croix/fond/Échap) ;
      `tests/test_audio_info.js` (source `url` : une requête, plage `bytes=0-262143`, taille lue dans
      `Content-Range`) ; `npm run check:syntax` 128/128, `npm run i18n:check`, `npm test` 49/50 (seul
      `test_audio_player.js` échoue, sur du travail en cours d'une autre session dans
      `js/audio-player.js`, sans lien avec ce chantier), `cd mobile && npm test` 14/14.
- [x] **Vérifié dans l'app réelle** (serveur 5400 déjà lancé, `GET /api/queue` intercepté côté navigateur
      pour injecter une entrée distante en cache — la playlist courante ne contient que des MP3 locaux —
      et un fichier présent à la racine résolue) : MP3 local `PENNY 10.mp3` →
      `MP3 · MPEG-1 Layer III (CBR)`, 128 kbps, 44,1 kHz, mono, 5:16, 4,8 Mo, ID3v2.3, Genre = Blues ;
      MP3 en cache `0SXAuwG9O00` → `/api/audio-info` répond `cached:true`,
      `MP3 · MPEG-1 Layer III (VBR)`, 134 kbps, 48 kHz, stéréo, 2:59, 2,9 Mo, `0SXAuwG9O00.mp3`.
      Une seule ligne « Durée » après correction du doublon.
- [x] **Android** : aucun changement Kotlin. La popup est le même fichier web
      (`mobile/scripts/sync-web-assets.sh`, assets synchronisés et vérifiés dans `assets/web`), et la
      fiche d'un MP3 en cache passe par le repli par plage puisque `LocalServer.kt` n'a pas
      `/api/audio-info`. La playlist de l'application reste vide tant que `/api/queue` n'est pas
      persisté côté natif : la popup n'a donc pas encore de ligne à ouvrir sur le téléphone.

---

## 42. Revue web / serveur — factorisation et optimisations (2026-12-21)

**Origine.** Revue complète de `js/` et `server/` demandée sur trois axes : duplication réalisable,
optimisations à faible risque, bugs ou motifs risqués. Quatre chantiers en sont sortis, classés par
rapport bénéfice/risque ; tous livrés, les points écartés sont listés en §42.6.

### 42.1 Points de montage mémorisés — `server/library.js` [x]

**Constat.** `detectRoot()` et `rootForPaths()` appellent `mountRoots()`, qui scanne `/Volumes`,
`/media`, `/run/media` et `/mnt` avec `fs.readdirSync` + `fs.statSync`. Chaque requête `/api/library`
ou `/api/library/file` (donc chaque lecture d'un MP3 local de la playlist, chaque pochette ID3, chaque
fiche technique) repayait ces scans sur le thread principal — coût visible si un partage réseau monté
répond lentement.

- [x] `mountRoots()` mémorise son résultat **30 s** (`mountRootsCache`), `computeMountRoots()` porte le
      parcours. Un disque branché ou retiré est vu au plus tard 30 s après, ce qui suffit pour un usage
      domestique ; aucun nom de volume n'est codé en dur.
- [x] Mesure : `GET /api/library` **28 ms** au premier appel, **17 ms** aux suivants (playlist réelle de
      1 308 entrées, racine `MUSIC_DIV3`).
- [x] `node -e` de contrôle : `mountRoots()` renvoie 4 racines, `mimeFor('a.mp3')` → `audio/mpeg`,
      `safeRelative('../x.mp3')` → `null`.

### 42.2 Helpers de persistance et de DOM — `js/app.js` [x]

**Constat.** Deux motifs se répétaient : l'accès `localStorage` sous `try/catch` (une dizaine de
fonctions de chargement/sauvegarde : `persistVideoId`, `getPersistedVideoId`, `loadPlayerMode`,
`persistPlayerMode`, `load/persistEq`, `load/persistDjFilter`, `load/persistPitch`, `load/persistGain`,
`load/persistCuePoint`, `load/persistLoopMarker`) et le `document.getElementById(...)` refait à chaque
rafraîchissement d'UI sur des nœuds qui ne sont jamais recréés.

- [x] `lsGet(key, fallback)` (retourne `null` si la clé est absente), `lsSet(key, value)` (convertit en
      chaîne), `lsRemove(key)` : le `try/catch` n'existe plus qu'une fois.
- [x] `byId(id)` mémorise les éléments à identifiant stable dans une `Map`. **Un `null` n'est jamais
      mémorisé** (DOM pas encore prêt au premier appel) — piège à ne pas rouvrir.
- [x] `byId` utilisé par `updateModeButton`, `syncSettingsModeSelect`, `showPipedFallbackAlert`,
      `hidePipedFallbackAlert` : les quatre fonctions que le rafraîchissement d'état rappelle.
- [x] Les ~40 autres accès `localStorage` (réglages ponctuels : clés AcoustID, crossfade, voice-over) et
      les autres `querySelector` restent tels quels : les convertir n'apportait rien de mesurable, et un
      refactor plus large appartient au découpage d'`app.js` (§42.6).
- [x] Vérifié en navigateur (http://127.0.0.1:5410) : page chargée, 2 decks, bouton `DJ ▾`, 0 erreur JS.
      Fader EQ de la voie A à −3 → clé `eqLowA` écrite ; rechargement → fader restauré à −3 (chemin
      `loadEqValue` → `lsGet`). Clic sur mute A → libellé « Son activé » (chemin `updateMuteButtonUI`).
      Clés de test supprimées après la passe.
- **Comportement inchangé et non corrigé** : au boot, le libellé dB d'une bande EQ affiche `+0.0 dB`
  alors que le fader est restauré à −3. Le libellé n'est rafraîchi que par `applyEq()` (donc à l'`input`
  ou via `restoreAudioSettings()` quand le moteur audio est prêt), pas par la restauration initiale du
  fader. C'est le comportement d'avant ce refactor, pas une régression.

### 42.3 Règles de chemin et table MIME partagées — `server/paths.js`, `server/media.js` [x]

**Constat.** Deux validations de chemin quasi identiques (`safeRelative` dans `library.js:135`,
`normalizePath` dans `queue-store.js:31`) et deux tables MIME (`.mp3/.m4a/…` dans `library.js`,
`mimeForExt` dans `media.js`). Une règle de sécurité dupliquée est une règle qui divergera.

- [x] **`server/paths.js`** (nouveau) : `normalizeRelative(raw)` — jamais absolu, jamais remontant,
      pas de lecteur `C:`, pas de séparateur Windows, pas de caractère de contrôle, 500 caractères max.
      Retourne `''` si le chemin est douteux. **Aucune normalisation silencieuse** : un chemin douteux
      est refusé, jamais « réparé ».
- [x] `queue-store.js` : `normalizePath` devient l'alias de `normalizeRelative` (aucun changement de
      comportement, `''` = ligne rejetée).
- [x] `library.js` : `safeRelative` = `normalizeRelative` **plus** l'exigence d'une extension audio ;
      elle continue de renvoyer `null` (contrat attendu par `routes/identify.js` et `tests/test_library.js`).
- [x] `server/media.js` : table `AUDIO_MIME` unique. `mimeForExt(ext)` garde son défaut `audio/mpeg`
      (c'est ce que produit le cache) ; **`mimeForFile(file)`** (nouveau) sert la bibliothèque avec un
      défaut `application/octet-stream`. `.opus` → `audio/ogg` (fichier Ogg Opus), `webm` → `audio/webm`.
- [x] `library.js` : `mimeFor` devient l'alias de `mimeForFile` ; `server/library.js` importe désormais
      `./media` (module feuille, aucune boucle de dépendance).
- [x] Vérifié : `mimeFor('a.mp3')` → `audio/mpeg`, `mimeFor('a.FLAC')` → `audio/flac`,
      `mimeFor('a.bin')` → `application/octet-stream`, `mimeForFile('a.opus')` → `audio/ogg` ;
      `safeRelative('Sub/02.flac')` accepté, `'Sub/../x.mp3'` et `'/etc/passwd'` → `null`.

### 42.4 Écritures de la playlist regroupées — `server/queue-store.js` [x]

**Constat.** Chaque mutation (`add`, `setIncluded`, `setIncludedMany`, `setCues`, `removeAt`,
`renameLocalPath`, `clear`) réécrivait **tout** `cache/queue.json` : `JSON.stringify` de la liste
complète + fichier temporaire + `rename`. Le mix automatique en produit une par ligne ajustée (§28.12.7),
soit plusieurs centaines de réécritures d'un fichier de plusieurs centaines de Ko pendant une mesure.

- [x] La mutation marque l'état **sale** ; une seule écriture part **50 ms** après la dernière
      (`FLUSH_DELAY_MS`), avec un timer `unref()` qui ne retient pas le processus.
- [x] Le JSON est sérialisé **au moment de l'écriture**, pas de l'appel : une rafale écrit donc le
      dernier état, jamais un état intermédiaire.
- [x] L'écriture reste **atomique** (tmp + `rename`) et **sérialisée** (`writeChain`) : deux POST
      simultanés ne peuvent pas s'entrelacer, un échec disque ne laisse pas le `.tmp` derrière lui.
- [x] `flush()` (asynchrone) et `flushSync()` (synchrone) sont exposés sur le store. Un hook
      `process.on('exit')` **unique** vide les stores sales en synchrone : un `SIGTERM` ne perd pas la
      dernière mutation. Le hook est installé une seule fois, pas un par store (les tests en créent
      plusieurs).
- [x] Aucun changement de contrat : les routes répondent sur l'état en mémoire, comme avant ; le fichier
      est à jour au plus tard 50 ms après la réponse.
- [x] **Nouveau `tests/test_queue_batching.js`** (enregistré dans `tests/run-all.js`) : 200 `setCues`
      d'affilée → **une seule** écriture (compteur sur `fs.promises.writeFile`), fichier relu = dernier
      état, `flush()` écrit sans attendre le délai, une mutation postée juste après un flush n'est pas
      perdue. 5 assertions.
- [x] Live sur le serveur (port 5410, playlist réelle de 1 308 entrées) : 5 `POST /api/queue` en rafale
      → `201`, API à 1 313, disque à 1 313 ; puis `DELETE /api/queue/:index` sur les 5 entrées de test →
      retour exact à 1 308 (API et disque). Arrêt du serveur par PID, port libéré.
- ⚠️ **Ce qui a été écarté** : passer à SQLite. Inutile tant que la playlist reste sous quelques milliers
  d'entrées ; le regroupement supprime déjà le coût réel (N écritures → 1). À reconsidérer seulement si
  une playlist de dizaines de milliers d'entrées devient un cas d'usage.

### 42.5 Validation d'ensemble

- [x] `npm run check:syntax` : **132/132** fichiers valides.
- [x] `npm test` : **53/53** fichiers de tests.
- [x] Contrôles `node -e` sur `library.js`, `media.js`, `paths.js` et `node --check` sur `js/app.js`.
- [x] Passe navigateur sur l'app réelle (serveur de test 5410, arrêté ensuite) : chargement, persistance
      EQ, bouton mute, 0 erreur JS.
- [x] `GET /api/library` 28 ms → 17 ms après la première requête (cache des points de montage).

### 42.6 Points de la revue laissés ouverts

- [ ] **Découpage de `js/app.js`** (3 338 lignes) : extraire `state`, la persistance et le rendu d'UI des
      contrôles d'en-tête. Nécessite un filet de tests navigateur ; à faire par étapes, jamais d'un bloc.
      Plan détaillé (mesures, 6 étapes, cible 1 100–1 300 lignes) : [`improve-app.js.md`](improve-app.js.md).
- [ ] **`fs.statSync` / `readdirSync`** restants dans `library.js:151` (et `cache-manager.js:16`) :
      passage à `fs.promises` souhaitable, mais le cache de 30 s retire déjà le cas chaud.
- [ ] **`youtube-meta.js` / `youtube-description.js`** : deux requêtes distinctes pour des données que
      `/api/meta/:id` enrichit déjà. Fusion à étudier sans casser le cache disque 24 h de §19.2.
- [ ] **`queues.js` `_drain()`** : `while` + `Promise.resolve().then()` — `this.active` est mis à jour
      dans le callback, donc la limite de concurrence n'est pas strictement atomique sous forte rafale.
      Non reproduit en pratique ; à instrumenter avant de toucher.
- [x] **`progress.js` sans TTL** : faux positif de la revue. Les deux chemins d'extraction (YouTube
      `extract.js`, SoundCloud `routes/audio.js`) appellent déjà `clearProgress()` dans un `finally`.

## 43. Suivi du morceau en cours et filtre verrouillé dans la popup Playlist

**Demande.** « Dans la fenêtre playlist, lorsqu'en mix de la playlist, il faut mettre en évidence le
morceau en cours, avec la barre bleu à gauche de l'élément et que lorsque l'on ouvre la fenêtre
playlist, il faut que le morceau en play soit affiché en haut de la liste. » Puis : « vérifies le
comportement du filtre de recherche dans la playlist vis à vis du mix en cours, il faudrait avoir un
verrou pour interdire le changement lors d'un mix en cours. »

### 43.1 Tête du mix hors fenêtre, ouverture en tête (`js/queue-panel.js`)

La popup ne construit que `ROW_CHUNK` (120) lignes : sur une playlist de 1 425 entrées, la piste en
cours est presque toujours absente du DOM. L'appel `followPlayingRow()` vivait **dans** la boucle sur
les lignes rendues, donc il ne partait jamais pour une tête de mix lointaine — ligne non surlignée et
ouverture sans repère.

- [x] `paintMixRows(st)` peint les lignes construites (tête `is-mixing` = barre bleue, suite
      `is-next`) et renvoie la position de la tête ; `paintDeckRows()` fait le même travail pour les
      pistes chargées sur les voies, hors mix.
- [x] `followPlayingRow(pos, align)` reconstruit la fenêtre autour de la ligne et renvoie `true`
      quand il l'a fait ; l'appelant repeint alors (`if (current >= 0 && followPlayingRow(current))
      paintMixRows(st)`, idem `applyNowPlaying()`).
- [x] `open()` appelle `followPlayingRow(playingPosition(), 'start')` : le morceau en cours vient en
      tête de liste (les lignes du dessus restent atteignables en remontant) ; les changements
      suivants utilisent `'nearest'` pour ne pas déplacer la liste sous la main.
- [x] Clé de suivi `state.followKey = position + ':' + alignement` : sans l'alignement dans la clé, le
      tick du mix qui précède avalait le réalignement d'ouverture.
- [x] Aucun CSS nouveau : `.queue-row.is-mixing`, déjà présent, porte la barre bleue
      `inset 3px 0 #3b82f6`.

### 43.2 Filtre verrouillé pendant le mix (`js/queue-panel.js`, `css/styles.css`, locales)

Le champ de recherche est un **périmètre de lecture** : `▶ Lancer le mix`, `>>`, les bandeaux Playlist
et la tête de playlist s'y bornent. Le mix fige ce périmètre à son démarrage, mais rien n'empêchait de
le changer ensuite : mesuré, un mix lancé sur « salif » et arrivé à sa dernière piste voyait `>>`
réactivé sur « Omega » (hors périmètre) et le bandeau Playlist annoncer une suite que le mix ne
jouerait jamais.

- [x] `syncSearchLock(running)` est appelé depuis `renderMixUi()` — pas depuis le gestionnaire
      `input` : une popup rouverte en pleine lecture rejoue `render()` → `renderMixUi()` et retrouve
      donc le verrou. Il pose `disabled` sur `#queue-search-input` et `#queue-search-clear`, une
      infobulle `tooltips.playlist.searchLocked`, et retire `title`/`data-i18n-title` à l'arrêt.
- [x] `setQuery()` refuse toute valeur différente pendant le mix : un remplissage programmatique
      (Échap, autofill, restauration `localStorage`) contourne `disabled`. Une réapplication à
      l'identique reste permise, `open()` faisant `setQuery(state.query, { persist: false })`.
- [x] Le champ garde sa valeur (le périmètre du mix) et reste lisible ; `.queue-search-input:disabled`
      baisse l'opacité à 0,6 avec `cursor: not-allowed`.
- [x] i18n : `tooltips.playlist.searchLocked` en FR et EN, registres `locales/web/generated`
      régénérés.

### 43.3 Validation

- [x] `tests/test_queue_panel.js` : deux blocs (playlist de 300 entrées, tête du mix en position 200
      hors fenêtre ; verrou du champ) — les 8 assertions du verrou passent en rouge en sabordant le
      code, vertes après restauration.
- [x] Navigateur réel : barre `rgb(59, 130, 246) 3px 0 0 0 inset`, `row.top − body.top = 0` après
      réouverture ; champ `disabled`, opacité 0,6, focus impossible, saisie sans effet.
- [x] `npm run check:syntax` 151/151 ; `npm test` 61/62 (seul `test_scratch_slice.js` échoue : tranche
      de 6,0 Mo pour un plafond de test à 5 Mo, cache réencodé en `-q:a 0`) ; `npm run i18n:check`
      valide.

---

## 44. Vignettes de la playlist et fenêtre Métadonnées (2026-12-28)

Demande : « la vignette doit s'afficher dans la fenêtre Metadata, divisée en deux blocs — haut sur deux
colonnes égales (champs à gauche, vignette à 90 % de la colonne de droite), bas sur une colonne
(commentaire, description et champs suivants) », puis « les vignettes des fichiers locaux doivent
s'afficher en même temps que l'élément de playlist, pour un fichier, une piste YouTube ou SoundCloud ».

Constat mesuré : le pipeline des pochettes était bon (`tests/test_playlist_covers.js`, 42 assertions
vertes), mais **aucune source n'était lisible** dans l'app : le handle du dossier navigateur ne survit
pas à un rechargement (`js/folder-library.js`), et le serveur refusait de servir la bibliothèque —
6 `playlist.json` sur le disque, et le dossier choisi (`/Volumes/MUSIC_DIV4/bernard_lavilliers`) est un
**sous-dossier** de volume, niveau que `detectRoot` n'inspectait pas → `/api/library` répondait
`configured:false`, donc ni pochette, ni fiche technique, ni durée.

### 44.1 Fenêtre Métadonnées en deux blocs

- [x] `index.html` : `.queue-info-top` (grille deux colonnes : `#queue-info-list` et
      `#queue-info-artwork`) puis `.queue-info-bottom` (`#queue-info-more` + description).
      `queue-info-artwork` est une `<img>` masquée tant qu'aucune source n'est disponible.
- [x] `js/queue-panel.js` : `splitInfoRows()` coupe au premier champ « description / commentaire /
      métadonnée libre / pochette » — identité et technique jusqu'à `Piste` restent à gauche, le reste
      passe en bas. `paintInfoArtwork()` prend la pochette de `PlaylistCovers` (local) ou la miniature
      de la source, et ignore une réponse tardive (jeton de la fiche).
- [x] `css/styles.css` : `.queue-info-top` en `1fr 1fr`, `.queue-info-artwork-img` à `width: 90%`,
      modale élargie 820 → 980 px.

### 44.2 Une seule source pour les vignettes (`js/playlist-covers.js`, `js/queue-panel.js`)

- [x] Ordre unique : `thumbnailUrl` de l'entrée → miniature YouTube déduite de l'id
      (`i.ytimg.com/vi/<id>/mqdefault.jpg`) → pochette ID3 lue par le dossier navigateur ou par le
      backend (`/api/library/file`, Range 256 Kio) → note ♪.
- [x] `ensureFolderAccess()` : le handle est repris **silencieusement** au démarrage
      (`allowPrompt: false`) et redemandé au clic sur ♫ Playlist (geste utilisateur), puis
      `refreshLocalCovers()` relit les lignes déjà construites — sans reconstruire la playlist.
- [x] `PlaylistCovers.retryMisses()` : oublie les seuls verdicts « aucune pochette », les URLs déjà
      obtenues restent en cache.

### 44.3 Racine de la bibliothèque serveur (`server/library.js`)

- [x] `playlistRoots()` : un volume **ou l'un de ses dossiers de premier niveau** contenant un
      `playlist.json` est candidat (le dossier choisi est `/Volumes/DISQUE/Artiste`).
- [x] `rootForPlaylists()` : entre plusieurs candidats, retenu celui dont les entrées recoupent
      `cache/queue.json` ; égalité ou aucun recoupement → indéterminé, on ne devine pas.
- [x] En-tête du fichier réécrit (ordre de détection), `rootForPlaylists`/`playlistRoots` exportés.

### 44.4 Fiche technique sur Android (`js/audio-info.js`)

- [x] `FolderLibrary.resolve` rend une **chaîne** (URL `/api/mobile-folder/file`) sur l'appareil ; le
      test `typeof file === 'string'` passe désormais **avant** `file.slice`, que les chaînes possèdent
      aussi — la fiche restait « informations techniques indisponibles » alors que la pochette
      s'affichait.

### 44.5 Validation

- [x] `tests/test_library.js` : sous-dossier de volume candidat, départage par contenu, égalité →
      indéterminé (7 assertions, dont le bout en bout via `detectRoot`) ; `tests/test_playlist_covers.js` : `retryMisses()` (4) ;
      `tests/test_queue_panel.js` : pochette locale réaffichée après réassociation, miniature YouTube
      déduite, SoundCloud conservée ; `tests/test_audio_info.js` : URL SAF Android (3).
- [x] Disque réel : `detectRoot()` → `/Volumes/MUSIC_DIV4/bernard_lavilliers`, `/api/library/file`
      répond 206 avec l'APIC dans les 256 Kio.
- [x] Navigateur réel (serveur sur 5410, playlist de 269 entrées) : 120 lignes rendues → 120 pochettes,
      0 ♪ ; fenêtre Métadonnées : colonnes 356 px + 356 px, image 389×400 à 90 %, 16 champs en haut,
      6 en bas.
- [x] APK reconstruit et vérifié : `mobile/app-yt-mixer.apk` = `app-release.apk` (même sha256),
      signature `CN=YT Music Web Mixer`, `assets/web/js/audio-info.js` identique à la source,
      marqueurs récents présents dans l'archive ; installé sur l'émulateur, app fonctionnelle.
- [x] `npm run check:syntax` 151/151 ; `npm test` 62/62.
- [ ] `mobile && npm test` : 1 échec préexistant (`__tests__/App.test.tsx:207`, relais des touches
      casque) — `mobile/` propre dans git, échoue déjà à HEAD.
- [ ] `npm run test:android` : bloqué par `INSTALL_FAILED_UPDATE_INCOMPATIBLE` (l'émulateur porte
      l'install release, le test installe un APK debug) — désinstaller d'abord
      (`adb uninstall -k com.ytmusicmixer.app`).

---

## 45. Pistes d'une compilation dans la playlist (2026-12-30)

**Demande.** « Une compilation est une seule entrée de playlist, mais on veut voir ses morceaux dans la
fenêtre playlist, pouvoir en jouer un à partir de son début, et qu'ils s'enchaînent. »

**Comportement livré.** Une compilation (vidéo longue ou MP3 local) reste **une entrée**. Sa structure est
portée par l'entrée (`chapters`), jamais par des lignes de playlist supplémentaires : les compteurs,
l'inclusion, le mélange et le mix continuent de compter des entrées. Les pistes s'affichent **déployées**
sous l'entrée, se replient, se jouent au cue, et s'enchaînent d'elles-mêmes sur l'autre voie en fondu.

### 45.1 Structure de la compilation (`server/youtube-chapters.js`, `server/routes/*`)

- [x] Trois sources, dans l'ordre de vérité : frames `CHAP` du MP3 en cache (ou du fichier local), puis
      `chapters` de `yt-dlp -J`, puis les horodatages de la description (`[00:00-05:10] Artiste - Titre`
      comme `mm:ss Titre`, plusieurs par ligne).
- [x] `GET /api/chapters/:id` sert la structure du fichier quand elle y est déjà (source `file`, sans
      réseau), sinon l'analyse et l'écrit dans le MP3 du cache au passage (`CHAP` + `CTOC`, idempotent).
      `GET /api/library/chapters?path=` fait de même pour un MP3 du dossier musique, en lisant l'id
      YouTube dans les tags du fichier quand les frames manquent. 200 avec `tracks: []` s'il n'y a rien.
- [x] `POST /api/queue/:index/chapters/resolve` **remplit** l'entrée : le serveur lit le fichier, sinon
      analyse, écrit `CHAP` dans le MP3 puis la structure sur l'entrée, et répond `unchanged: true` quand
      l'entrée porte déjà ses pistes ou qu'il n'y a rien à structurer (entrée absente → 404, analyse en
      échec → 451/502, jamais un 200 vide trompeur).
- [x] `PATCH /api/queue/:index/chapters` range la structure sur l'entrée ; `server/queue-store.js` valide
      (500 pistes max, bornes finies croissantes) et persiste dans `cache/queue.json`.
- [x] Un seul writer ID3 : `js/id3-write.js` (`chapters`/`readChapters`), testé octet par octet.

### 45.2 Affichage (`js/queue-panel.js`, `css/styles.css`)

- [x] Lignes `.queue-chapter-row` (jamais `.queue-row`) : titre seul, puis `début · durée`, sans numéro de
      piste et sans artiste inventé ; le titre garde la priorité de largeur (retour à la ligne, pas
      d'ellipse).
- [x] Déployées **par défaut**, repli par `▾` valable pour la visite en cours seulement (`open()` remet
      `state.expanded = {}`) : rouvrir la popup les remontre toujours.
- [x] Le serveur est le **seul auteur** de la structure : le client demande `chapters/resolve` une fois
      par entrée (la clé mêle la source et l'`addedAt` de l'entrée, donc une compilation vidée puis
      remise est une entrée neuve et redemande) et n'écrit jamais `chapters` pour faire apparaître les
      pistes. Plus de cache client, plus de sonde à tentatives espacées : `PATCH` ne sert qu'à cocher ou
      décocher une piste, `fetchChapters` qu'à lire à la demande pour la fiche.
- [x] La fiche d'information liste les pistes en **lecture seule** (titre + horaires, aucun bouton) : la
      lecture appartient à la playlist.
- [x] **Piste en cours mise en avant** : `paintChapterRows()` lit la position réelle de chaque voie
      (`getCurrentTime`, lecture ou pause), trouve la plage qui la contient et pose `.is-playing` +
      `aria-current` sur la ligne fille. Repeint au rendu, à chaque changement de morceau et à chaque
      sondage de 3 s, donc la mise en avant suit une compilation qui défile. Une voie en lecture prime sur
      une voie en pause (pendant une bascule, les deux portent le même fichier).

### 45.3 Lecture d'une piste (`js/deck-playback.js`, `js/audio-player.js`)

- [x] `▶` d'une ligne pose `track: true`, `cueAt`/`cueEndAt` et l'origine (`trackPosition`,
      `trackIndex`, `trackTotal`), puis `playQueueItem` la joue **seule** : `PlaylistMix.stop({keepPlaying})`,
      aucun `adopt()`, aucun fondu de mix, `stopAt` = fin de la piste.
- [x] **Aucun rechargement** : `deckHoldingItem()` reconnaît la voie qui porte déjà la source
      (`state.videoIds` pour YouTube, `lastLocalPath` pour un MP3) et s'y replace au cue. Recharger
      repartait de 0 (et pouvait échouer), d'où « ça remet au début et le son est coupé ».
- [x] `js/audio-player.js` retient un `seekTo` demandé avant que la source soit prête (`pendingSeek`) et
      l'applique au `canplay` : la lecture démarre au cue, jamais à 0.
- [x] Fondu de bascule (1,2 s) : `AudioEngine.fadeDeck(deck, 0, s)` avant le placement au cue,
      `fadeDeck(deck, 1, s)` après la lecture ; l'autre voie s'efface au lieu d'être coupée net.

### 45.4 Enchaînement automatique (`js/app.js` `stopAtTick`, `js/deck-playback.js`)

- [x] Jouer une piste pose `state.trackChain = { position, index, total, deck }`.
- [x] `stopAtTick` déclenche `QueuePanel.advanceTrackChain(deck)` **1,2 s avant** la fin ; la piste
      suivante est chargée sur l'**autre** voie par `DeckPlayback.chainTrack(target, plage, voie sortante,
      1,2 s)` : placement à son `cueAt`, `stopAt` = sa fin, lecture, puis `fadeCrossfaderToDeck` bascule le
      crossfader et la voie sortante est mise en pause.
- [x] Une piste décochée est enjambée ; après la dernière, la chaîne se ferme et la lecture s'arrête
      normalement ; si le mix automatique reprend la main, la chaîne est abandonnée.

### 45.5 Validation

- [x] `tests/test_chapters_parse.js`, `test_chapters_route.js`, `test_id3_chapters.js`,
      `test_queue_chapters.js`, `test_queue_chapters_panel.js`, `test_chapter_play_seek.js`
      (enregistrés dans `tests/run-all.js`) : parsing des trois formats, route fichier/réseau,
      `chapters/resolve` (structure écrite sur l'entrée, idempotence, 404/400/451/502, MP3 tagué),
      écriture `CHAP`/`CTOC`, lignes déployées, repli/réouverture, compilation remise dans une playlist
      vidée, lecture sans rechargement, fondu `deck:0` → `deck:1`, enchaînement sur l'autre voie avec les
      bonnes bornes, dernière piste → rien.
- [x] `tests/scenario-playlist.js` : les six gestes dans un vrai Chrome (voir `optimize-playlist.md`,
      phase 0) — c'est lui qui prouve la lecture, pas les suites jsdom.
- [x] `npm test` **71/71 fichiers**, `npm run check:syntax` **163/163**.
- [x] Navigateur (serveur de test, MP3 local à 2 pistes, états de voie forcés) : position 75 s → seule la
      2ᵉ piste est marquée, 10 s → la 1ʳᵉ ; `▶` de la piste 2 → `fade A 0`, `seek A 60`, `play A`,
      `fade A 1`, `stopA = 120` ; fin de piste → `seek B 60`, `play B`, `ramp 1.00`, `pause A`,
      `stopAt` `{A:60}` → `{B:120}`, `trackChain` `{index:0,deck:'A'}` → `{index:1,deck:'B'}` → `null`.
- [x] Documentation : `docs/project/product.{fr,en}.md` et `engineering.{fr,en}.md` (rôle de
      `server/youtube-chapters.js`), plan détaillé et historique des retours dans
      `slice-compilation-to-tracks-playlist.md`.

### 45.6 Écueils

- ⚠️ **Aucune ligne de piste dans `.queue-row`** : `visiblePositions`, `syncIncludeVisible` et
      `renderMixUi` compteraient les morceaux comme des entrées et l'inclusion globale cocherait des
      pistes.
- ⚠️ **Ne jamais recharger la source pour jouer une piste** : le fichier est déjà sur une voie, un
      second chargement repart de 0, coûte plusieurs secondes et peut échouer silencieusement.
- ⚠️ **Le mix ne doit pas reprendre la main** sur une piste de compilation : `adopt()` recharge l'entrée
      au cue 0 et efface `stopAt` — c'est exactement le « retour au début, son en pause » signalé.
- ⚠️ **Aucune mémoire client ne doit décider si une structure existe** : une entrée nouvelle (playlist
      vidée puis rechargée) porte un `addedAt` neuf et doit redemander ; une mémoire par *source* laissait
      croire que c'était déjà fait, et la liste ne revenait jamais. Le serveur répond en 3 ms quand le
      fichier porte déjà les frames, donc redemander ne coûte rien.
- ⚠️ **`stopAtTick` n'avance pas dans un onglet caché** (`requestAnimationFrame` suspendu) : le fondu et
      l'enchaînement se vérifient onglet visible.

## 46. Optimisation de la playlist — phases 0 à 3 (2026-12-30)

**Demande.** « Fais une analyse critique de la structure et du fonctionnement du programme, pour voir
s'il n'y a pas de moyen de simplifier toute la gestion des playlists, pour avoir un comportement stable
et une meilleure tolérance aux erreurs rencontrées, pour améliorer l'UX. » Le plan, ses mesures et ses
sept phases restantes sont dans `optimize-playlist.md` ; cette section journalise ce qui est livré.

**Ce que l'analyse a mesuré (2026-12-30, avant travaux).** `queue-panel.js` 3 019 lignes / 169 fonctions
/ 34 drapeaux, `playlist-mix.js` 1 208 lignes / 29 garde-fous, 55 accès « qui joue quoi » répartis sur
cinq stockages, 210 accès de bornes, 9 fonctions d'identité, 8 chemins de lecture, 17 appels réseau sans
timeout ni résultat typé, 29 `catch` dont 6 muets. Cinq causes structurelles en découlent : l'entrée sert
à la fois de donnée et de cache d'interface, les bornes existent sous quatre noms, le « qui joue quoi »
est deviné par chaque module, la coordination lecture/mix est un protocole implicite (`handoff`/`adopt`/
`release`/`takeover`/`trackChain`), et trois espaces d'index se confondent sous le mot `index`.

### 46.1 Phase 0 — un filet dans un vrai navigateur

- [x] `tests/scenario-playlist.js` (CDP, `SKIP` sans Chrome, enregistré dans `run-all.js`) : six
      invariants d'un seul parcours — jouer une plage au cue, enchaîner sur l'autre voie en fondu, suivre
      la piste en cours, retrouver les pistes après un vidage, rouvrir la playlist, filtre verrouillé.
- [x] Pourquoi : les suites jsdom validaient chaque mécanisme isolément pendant que le parcours réel
      échouait. Validation par sabotage — seek coupé dans `deck-playback.js` → 3/6 en échec ; demande de
      structure neutralisée → 5/6 en échec (`rows: 0`), le symptôme exact signalé.
- [x] `QUEUE_FILE` en variable d'environnement (`server/routes/queue.js`) : les tests n'écrasent plus la
      playlist de l'utilisateur.

### 46.2 Phase 1 — la structure demandée au serveur

- [x] `POST /api/queue/:index/chapters/resolve` : le serveur lit les frames `CHAP` du fichier, sinon
      analyse, écrit, puis range la structure sur l'entrée. `unchanged: true` quand l'entrée porte déjà ses
      pistes **ou** qu'il n'y a rien à structurer — sinon la page redemanderait indéfiniment.
- [x] Suppression de `warmChapters`, `saveChapters`, `findPositionByKey` et de cinq drapeaux
      (`chapterCache`, `chapterApplied`, `chapterProbed`, `chapterSaving`, `chapterProbing`). La mémoire
      des demandes est clée `source#addedAt` : une compilation retirée puis remise est une entrée neuve.
- [x] Mesures : `queue-panel.js` 3 019 → 2 955 lignes, drapeaux 34 → 30, `catch` muets 29 → 27,
      `PATCH /chapters` client = 1 (cocher/décocher seulement).

### 46.3 Phase 2 — une enveloppe d'appel, une surface d'erreur

- [x] `js/local-api.js` : `request(path, { method, body, timeoutMs = 8000, retries = 1 })` au-dessus
      d'`authorizedFetch` — `AbortController`, un seul retry sur réseau/timeout/5xx/429, résultat typé
      `{ ok, status, data, code, retryable }`, **jamais d'exception**. Aucune dépendance ajoutée.
- [x] Les 16 `api().fetch('/api/queue…)` de la popup passent par `callApi()` (`grep` = 0).
- [x] Surface d'erreur : `#queue-notice` avec texte et bouton « Réessayer », quatre causes distinctes
      (serveur injoignable, pas de réponse, modification refusée, reprise), en FR et EN. Les avis de
      dossier gardent leur message propre et n'ajoutent pas de doublon.
- [x] `refresh()` ne vide plus la liste sur une panne passagère : `setError()` n'est appelé que s'il n'y a
      rien à l'écran. Un compteur `localWrites` écarte une réponse de sondage **demandée avant** une
      écriture locale, qui effaçait la coche ; `markRendered()` évite la reconstruction complète après
      une écriture déjà peinte.
- [x] `tests/test_queue_api.js` (21 assertions : timeout, 5xx rejoué, 400 non rejoué, 429, réseau, corps
      non JSON, jeton posé) et scénario de panne dans `test_queue_panel.js` : case remise dans son état
      réel, ligne non laissée atténuée, avis + reprise, reprise appliquée.
- [x] Mesures : `catch` muets 9 → 4 (échecs de lecture/transport restants, phases 4 et 5) ; suite à
      73 fichiers.

### 46.4 Phase 3 — une identité, trois espaces d'index

- [x] `itemKey` supprimée ; `entryKey(item)` devient la seule identité, exportée (`QueuePanel.entryKey`)
      et consommée par `js/playlist-mix.js` au lieu de sa copie locale.
- [x] L'état déplié d'une compilation suit l'entrée (`expandedKey`), pas le rang affiché : retirer une
      ligne au-dessus ne rouvre plus la compilation repliée.
- [x] `state.idx` → `state.orderIndex`, `state.positions` → `state.orderPositions` (mix) et
      `state.visiblePositions` (popup), `status().index` → `status().orderIndex`. Paramètres et variables
      nommés par leur espace (`entryIndex`, `orderIndex`, `chapterIndex`) ; `:index` des routes documenté
      comme `entryIndex` dans `queue.js` et `queue-store.js`.
- [x] Deux tests neufs, validés par sabotage : deux compilations « Meme » de chemins différents restent
      indépendantes (dépliage, puis après retrait d'une ligne au-dessus) ; filtre actif + ▶ sur la
      seconde ligne affichée joue l'entrée 2, pas le rang 1.

### 46.5 Écueils rencontrés

- ⚠️ **Le plan se trompait sur le retour arrière** : `included`, les bornes et `chapters` avaient déjà
      chacun leur capture de l'état précédent. Le manque n'était pas le retour arrière mais le **silence**
      autour de l'échec (`console.warn` seul).
- ⚠️ **Un faux serveur qui sérialise sa réponse à l'appel du `fetch`** décrit un état antérieur aux
      actions de l'utilisateur : le sondage décalé écrasait alors la coche. Corrigé côté application (compteur
      `localWrites`), pas côté test.
- ⚠️ **L'invariant « la voie sortante est arrêtée » mesurait pendant le fondu de 1,2 s**, quand elle joue
      encore : il passait par hasard. Il mesure maintenant après la fin du fondu.
- ⚠️ **Renommer `state.positions` casse `plan()`** si la clé de retour garde l'ancien nom : 11 assertions
      tombées d'un coup, ce qui a confirmé que trois `positions` différents vivaient sous le même mot.
- ⚠️ **Le faux `QueuePanel` des tests ne fournissait pas `entryKey`** : la double identité n'était pas
      cosmétique, c'était un contrat manquant.

---

### 46.6 Phase 4 — une seule vérité « qui joue quoi », un seul chemin de lecture

- [x] `js/deck-runtime.js` (nouveau) : un enregistrement par voie (`key`, `span`, `owner`), `keyOf`
      comme unique identité, `find(key)`, une seule souscription. Écrit seulement par
      `updateNowPlaying` (app.js) et par la lecture ; les trois stockages bas (`videoIds`,
      `localQueuePaths`, `lastLocalPath`) restent la vérité matérielle, traduite en clé à un seul
      endroit.
- [x] `DeckPlayback.play(intent)` remplace la paire `playQueueItem`/`chainTrack` : un chargement, un
      `seekTo`, un `stopAt`, un classement d'erreur, un fondu. `playQueueItem` décide seulement de la
      voie et de la suite de liste ; `chainTrack` n'ajoute que le nettoyage de la voie sortante.
- [x] Suppressions : `deckHoldingItem`, `QueuePanel.state.nowPlaying`, `QueuePanel.setNowPlaying`
      (25 appels de test convertis en `DeckRuntime.set`), et `deckHoldsItem` ne compare plus des champs
      parallèles mais deux clés.
- [x] `tests/test_chapter_play_seek.js` charge `deck-runtime.js`, vérifie clé/plage/propriétaire et
      `find`, et couvre `play()` en appel direct (le chemin de l'enchaînement).
- ⚠️ `playVideo()` peut rendre `undefined` : un test `if (!played)` prenait un succès pour un échec et
      sautait l'adoption du mix. Seul `played === false` est un échec.
- ⚠️ Le scénario navigateur lisait la position dès que la borne d'arrêt apparaissait, donc **avant**
      l'application du seek par le média : il mesurait 0 sur un comportement correct. Il attend
      maintenant d'être au cue.

---

### 46.7 Phase 5 — l'enchaînement devient une propriété de la voie

- [x] `DeckRuntime.next` : un **pointeur** `{ position, chapterIndex }`, pas une plage résolue. La
      structure d'une compilation reste la propriété de la popup ; le pointeur se résout au moment
      d'enchaîner, donc une piste décochée entre-temps est enjambée.
- [x] `stopAtTick` (app.js) n'a plus de branche dédiée : il lit le propriétaire de la voie, la plage et
      la suite. `owner === 'chain'` et `now ≥ span.to − lead` → `DeckPlayback.next(deck)`.
- [x] `state.trackChain` et `QueuePanel.advanceTrackChain` supprimés (`grep -rn "trackChain" js/` = 0) ;
      `chapterStep` convertit un pointeur en plage, `rangeForTrack` emporte `trackNext`, et
      `chainTrack` disparaît dans `next()` — une fonction et deux exports en moins.
- [x] `tests/test_deck_runtime.js` (nouveau) : identité, fusion d'enregistrement, souscription unique,
      suite posée au ▶, piste décochée enjambée, suite consommée une seule fois, dernière piste → rien
      à enchaîner, autre entrée → suite effacée.
- ⚠️ Prise de main du mix : c'est la **clé** de la voie qui change, donc propriétaire et suite
      s'effacent d'eux-mêmes (`DeckRuntime.set`) — plus besoin du `trackChain = null` explicite.
- ⚠️ Un échec de l'enchaînement a été vu **une fois** juste après une suite complète, jamais reproduit
      ensuite (7 passes vertes d'affilée, dont 2 après une suite). Suspect : la contention CPU entre le
      navigateur du scénario et la suite. À surveiller ; la trace à capturer est celle de l'invariant 2
      (`outgoingStopped`, `nextStart`).

---

### 46.8 Phase 6 — le mix devient propriétaire de sa lecture

- [x] `deckHas` supprimée (24 lignes de détection parallèle) : une voie porte une entrée si la clé
      `DeckRuntime` est celle de l'entrée. La dernière copie d'une règle d'identité disparaît.
- [x] `handoff` / `adopt` / `release` / `resumeFrom` supprimés, remplacés par **une** fonction :
      `follow(entry, deck)` (« le mix suit ce morceau »). Elle sert au ▶ d'une ligne, au morceau chargé
      à la main et à « Lancer le mix » sur l'entrée qui joue déjà.
- [x] `state.manual` (gel du tick) supprimé : le tick lit le **propriétaire** de l'autre voie
      (`owner: 'manual'` = prise de main en cours de chargement, on n'enchaîne pas dessus).
      `release()` n'a plus de raison d'être : le mix n'a jamais été gelé, un échec ne laisse rien à
      rattraper.
- [x] `PlaylistMix` : 21 → 14 exportés. La bascule manuelle choisit sa voie elle-même
      (`choosePlaybackSwitch`, l'ancien corps de `handoff`).
- [x] `markDeck` : le **chargeur** déclare la clé de la voie qu'il vient de charger — indispensable pour
      un MP3 du dossier dont le lecteur ne connaît pas le chemin relatif (l'ancien repli par nom).
- ⚠️ Piège payé : sans `markDeck`, un MP3 du dossier n'était plus reconnu par le mix, qui s'arrêtait au
      premier tick. « Le chargeur enregistre ce qu'il a chargé » plutôt qu'un lecteur qui devine.
- ⚠️ Écart : `loadEntry` ne passe pas par `Playback.play` — le mix précharge en pause sur l'autre voie,
      `Playback.play` charge-puis-joue. Unifier supprimerait le préchargement (fondu après extraction) :
      phase à part, avec écoute réelle.
- ⚠️ Manque : pas d'invariante navigateur pour la prise de main pendant le mix (la playlist du scénario
      n'a qu'une entrée). Couvert en jsdom seulement.

---

### 46.9 Phase 7 — jeton de version par entrée (deux onglets)

- [x] `ver` par entrée côté serveur, incrémenté à chaque mutation ; `describe()` le renvoie.
- [x] `ifVer` optionnel sur `PATCH`/`DELETE`, `ifVers` aligné sur `indices` pour le lot `/included` ;
      version périmée → `409` avec l'entrée à jour (et rien d'écrit).
- [x] Côté popup : jeton envoyé par les cinq mutations, 409 → adoption de l'entrée fraîche, bandeau
      `playlist.changedElsewhere`, reprise **unique** (gardée par `retried`). Pas de ping-pong.
- [x] Sans jeton (client ancien, Android embarqué), comportement d'origine : rien ne casse.
- ⚠️ `DELETE /api/queue` (vider) reste sans jeton : il n'y a pas de version de la liste, et un vidage
      délibéré ne se rejoue pas.

---

### 46.10 Phase 8 — rendu par view-model

- [x] `viewModel(from, count)` : structure dérivée pure (clé, rang, entrée, dépliage, tête du mix,
      suite, piste courante), construite depuis `state.items` et `DeckRuntime`.
- [x] `render(reset)` : seul point d'entrée, réconciliation par `data-key` (`updateRow` /
      `updateChapterRow`, construction des nœuds manquants, retrait des autres).
- [x] `paintIncluded` / `paintCue` / `paintChapterIncluded` / `paintDeckRows` / `paintChapterRows` /
      `paintMixRows` / `markRendered` supprimés ; `toggleExpanded` ne touche plus au DOM.
- [x] Caches par position supprimés (`signature`, `rendered`, `windowStart`, `followKey`, `renderAt`,
      `appendRows`, `prependRows`, `syncMoreSentinel`) + deux fonctions mortes + un doublon de
      `visiblePositions` (la version DOM était masquée et n'a jamais servi).
- [x] Fenêtre exprimée une fois (`windowFrom` + `windowCount`), sentinelle réconciliée comme un nœud.
- ⚠️ Cible « < ~2 000 lignes » NON atteinte : 3 187 → 3 146. L'architecture est unifiée, le volume ne
      baisse pas — cela demande la même opération sur le panneau d'information et un découpage en
      modules.

---

### 46.11 Trois verbes de lecture, un seul écrivain de la source d'une voie

- [x] `DeckPlayback.stop(deck)` : pause + borne effacée + propriétaire/suite libérés (la clé reste, la
      ligne reste surlignée comme après une fin de morceau). `keepSpan` pour une sortie de fondu.
- [x] Trois chargeurs locaux (`loadLocalFile`, `loadLocalUrl`, `loadQueuedLocalFile`) fondus en un seul
      `loadLocal(deck, { file, handle } | { url, name } | { file, path, cueAt, pause })` ; la façade
      `YTMixerApp` n'expose plus que `loadLocal`, `playQueueItem`, `cueTrack`, `switchResolvedMode`,
      `applyPitch`.
- [x] `DeckRuntime.setSource(deck, source)` : **seul** écrivain de `sourceKind`, `videoIds`, `videoInfo`,
      `localFiles`, `localQueuePaths` (app.js au démarrage et à la sélection, deck-mode à la bascule de
      mode et au démontage, deck-playback au chargement local). `grep 'videoIds\[deck\] =' js/` → 1.
- ⚠️ Régression attrapée par le scénario navigateur : `loadLocal` rendait le résultat brut du lecteur
      (`undefined`), que `play` lisait comme un échec (« La piste n'a pas pu être chargée »). Le chargeur
      répond désormais `true` ; invariants 1/2/3 rouges pendant l'aller-retour, verts après.
- ⚠️ Piège : `createDeckPlayer` ne réécrit plus `videoIds` (le paramètre `videoId` de `switchTo` reste
      l'entrée) ; oublier `setSource` au démarrage laissait les voies sans source.

---

## Notes

- **Nettoyage CSS (2026-08-24)** : `css/styles.css` allégé de ~2 100 caractères — suppression des blocs **entièrement dupliqués** (`.piped-fallback-alert` + `.pfa-*`, `.search-result-uploader`, `.dj-bpm`/`.dj-bpm-value`, `.mixer-sync-status` + `.mixer-btn.is-error/.is-pulsing` + `@keyframes btn-pulse`) et des **classes mortes** (`.deck-results-clear-legacy`, `.search-result-popup.np-tooltip`). Aucune classe utilisée n'a été perdue (vérification par scan croisé CSS ↔ JS/HTML, accolades équilibrées 300/300). Backup : `/tmp/styles.css.bak`.
- **Phase 0 = tout ou rien** : si CORS est bloqué même via le proxy Piped, l'approche Web Audio API est impossible en web pur. Dans ce cas, les options sont : (a) garder l'IFrame (volume-only), (b) utiliser un mini-serveur local qui proxy les flux (ajoute une dépendance serveur), ou (c) faire l'app en React Native avec un module audio natif (voir `mobile-app-tasks-list.md`).
- **Audio-only en mode Piped** : on perd la vidéo YouTube. C'est un trade-off accepté pour un mixeur DJ. L'IFrame reste disponible en fallback si la vidéo est souhaitée.
- **`MediaElementAudioSourceNode` = point de non-retour** : une fois qu'un élément `<audio>` est connecté à un `MediaElementAudioSourceNode`, son audio ne sort plus directement vers les haut-parleurs — il DOIT passer par le graphe Web Audio jusqu'à `ctx.destination`. Pas de mode hybride (audio direct + DSP en parallèle) sur le même élément.
- **Persistance des instances Piped** : `search.js` utilise déjà `PIPED_INSTANCES` en cascade. Le nouveau `piped-streams.js` réutilisera la même liste. Les deux modules peuvent partager une instance préférée (celle qui a répondu à la dernière recherche) pour optimiser la résolution du flux.
- **`preservesPitch`** : supporté par Chrome, Firefox, Safari modernes. Préfixes : `mozPreservesPitch`, `webkitPreservesPitch`. Feature detection nécessaire.
- **Double flux audio = double bande passante** : 2 flux audio Piped simultanés. Sur mobile, peut être lourd. Le warning de "lourdeur double lecture" du `CLAUDE.md` reste valable.
- **Les instances Piped publiques ne sont pas fiables** : pour une app de production, il faudrait self-host un backend Piped (Docker). Les instances publiques peuvent tomber, être lentes, ou rate-limiter. L'app gère le fallback mais l'expérience sera meilleure avec une instance dédiée.
