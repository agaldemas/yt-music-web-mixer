# Application Android — état des lieux face à la version web

Base : commit `00b070a`, APK `1.28-ok`, `mobile/app-yt-mixer.apk`. M1–M3 (P1) ont été traités
depuis : voir §2, §3 et §5 pour ce qui est fait et ce qui reste à prouver sur un appareil.
Méthode : lecture comparée de `mobile/android/app/src/main/java/com/ytmusicmixer/app/LocalServer.kt`
(seul serveur de l'app) avec `server/*.js` + `server/routes/*.js`, puis lecture des branches
`window.ReactNativeWebView` de chaque module web. Aucun chiffre de ce rapport ne vient d'une
impression : chaque écart cite la route ou la ligne qui le prouve. Les points marqués
**non vérifié** ne l'ont pas été sur un téléphone physique.

## 1. Le socle est à parité

L'app embarque **le même front** que le web (assets synchronisés à chaque build) et un serveur
local qui réimplémente les routes utiles. Ce qui suit fonctionne comme sur le desktop :

| Domaine | Web / desktop | Android |
|---|---|---|
| Deux platines, crossfader, master | Oui | Oui |
| YouTube IFrame (recherche, lecture, volumes) | Oui | Oui |
| Mode DJ : EQ 3 bandes, filtre, trim, pitch, cue, boucles, BPM, SYNC | Oui (Web Audio) | Oui — même graphe Web Audio |
| Extraction audio + cache MP3 + relais HTTP Range | `yt-dlp` + `ffmpeg` serveur | `yt-dlp` (Chaquopy) + `ffmpeg-kit` embarqués |
| Son SoundCloud (recherche, résolution, cache, relais) | Oui | Oui (`/api/sc/search`, `/api/sc/resolve`, `/api/sc/streams/:id`) |
| Playlist (cases d'inclusion, cues, mix automatique, 🔀) | `cache/queue.json` | localStorage de la WebView |
| Dossier local + `playlist.json` | Dossier du disque | SAF (`/api/mobile-folder/*`) |
| Identification + écriture ID3 + pochette | `/api/identify*` (AcoustID/fpcalc) | Signature Shazam en wasm + `/api/shazam-lookup`, écriture ID3 dans la page, octets postés à `/api/mobile-folder/write` ou `/api/mobile-save` |
| Séquenceur (`sequencer.html`) | Page statique | Page statique embarquée, **aucun appel `/api`** |
| Touches média casque / écran verrouillé | N/A | MediaSession native + relève par la page (`/api/mobile/command`) |
| Lecture en arrière-plan | N/A (onglet) | Page maintenue éveillée par un WAV de silence (graphe DSP intact) |
| Progression de téléchargement, `/api/prepare`, `/api/audio` | Oui | Oui |

## 2. Routes du desktop absentes du serveur embarqué

`LocalServer.kt` répond `501 not_implemented` à toute route `/api/*` non listée. Les routes
manquantes et leur conséquence réelle :

| Route desktop | Usage web | Conséquence sur Android | Gravité |
|---|---|---|---|
| `POST /api/prefetch` | `js/search.js` précharge les MP3 des résultats affichés | 501 silencieux (`.catch(() => {})`) : aucun pré-téléchargement, le premier appui sur un résultat attend l'extraction complète | Moyenne |
| `POST /api/sc/prefetch-flags` | marque les pistes SoundCloud « aperçu seulement » | **implémentée** (`Soundcloud.previewFlags`) : au plus 4 identifiants par lot, verdicts gardés 1 h, deux relevés espacés de 12 s ; `/api/health` annonce `scPreviewBatch: 4`. Un relevé en échec répond `previewOnly: []` et n'est pas mémorisé | Faible (reste la capture d'une piste d'aperçu sur appareil) |
| `POST /api/config` | `js/settings-modal.js` enregistre les limites du serveur | route toujours absente (501) mais **l'onglet « Serveur » est retiré de la modale** quand `ReactNativeWebView` est présent : plus aucun réglage sans effet n'est proposé | Nulle (choix assumé) |
| `/api/description/:id` | description YouTube dans les résultats | absence → repli sur Data API puis Piped (cascade déjà prévue) | Faible |
| `/api/audio-info/:id` | fiche technique d'une entrée de playlist | absence **gérée** : `queue-panel.js` lit alors l'en-tête ID3 autrement | Nulle |
| `/api/queue` (POST/PATCH/DELETE), `/api/queue/included`, `/api/queue/local-path` | playlist serveur | remplacé : la playlist vit dans localStorage, `queue-panel.js` a des branches `ReactNativeWebView` explicites | Nulle (choix assumé) |
| `/api/msg/send`, `/api/msg/claim`, `/api/msg/expire`, `/api/msg/events` | messages entre fenêtres desktop | remplacé : sur Android le bouton devient « Ajouter à la playlist » (`message-send.js:333`) | Nulle (choix assumé) |
| `/api/identify*` (4 routes) | identification serveur + écriture ID3 | remplacé par wasm + écriture dans la page ; `identify.saveAllowed` reste faux pour les sources sans fichier | Nulle (choix assumé) |
| `/api/library`, `/api/library/file` | bibliothèque musicale du disque | remplacé par le dossier SAF (`/api/mobile-folder/file`) | Nulle (choix assumé) |
| `/api/scratch/:id` | source audio du scratch | remplacé : le scratch travaille sur le graphe Web Audio local (commit `ebc0d2c`) | Nulle (choix assumé) |

## 3. Écarts fonctionnels réels (au-delà des routes)

1. **Export JSON de la playlist désormais réellement écrit sur l'appareil** — la playlist est en
   localStorage ; `⬇ Sauvegarder` envoie le fichier daté à `/api/mobile-save` (dossier associé,
   sinon Téléchargements), réécrit `playlist.json` du dossier dans la même passe et **annonce la
   destination** dans la ligne de statut de la popup. L'import reste le sélecteur de documents
   (`#queue-load-input`). Reste à faire l'aller-retour au doigt sur un appareil.
2. **Pas de pré-téléchargement** (voir §2) : chaque piste paye l'extraction au moment du clic.
3. **SoundCloud preview-only détecté** (voir §2) : le badge est calculé par lot de quatre
   identifiants ; reste la capture d'une vraie piste d'aperçu sur appareil.
4. **Onglet « Serveur » retiré de la modale sur Android** (voir §2).
5. **Identification sans AcoustID** : le wasm Shazam ne renvoie qu'une correspondance, pas de
   liste de candidats ; le repli AcoustID/fpcalc du desktop est explicitement hors périmètre v1.

## 4. Non vérifié sur appareil physique (à ne pas présenter comme acquis)

- Qualité audio du mode DJ : mesurée et corrigée (M8), mais jamais écoutée au casque sur
  l'appareil de l'utilisateur ; le plafond reste le flux du fournisseur (coupure ~16,7 kHz).
- Batterie : coût du WAV de silence qui maintient la page éveillée en arrière-plan.
- Touches média en mode SoundCloud et en mode DJ (validées en mode IFrame sur émulateur).
- Rotation pendant lecture, encoche/safe area, écran éteint sur plusieurs minutes.
- Aller-retour export/import JSON de la playlist au doigt (couvert par un test jsdom, jamais fait
  sur appareil).
- Bouton journal (📋) de l'en-tête : visible et fonctionnel sur émulateur, **signalé invisible
  sur le téléphone de l'utilisateur** — cause non établie.

## 5. Liste de tâches

### P1 — corriger ce qui trompe l'utilisateur

- [x] **M1. Détection preview-only SoundCloud** — `/api/sc/prefetch-flags` est branchée sur
      `Soundcloud.previewFlags` (lot de 4 identifiants, cache 1 h, relevés espacés de 12 s) et
      `/api/health` annonce `scPreviewBatch: 4` ; `AudioCache` refuse déjà un lot d'aperçus à la
      résolution, donc une piste d'aperçu n'est jamais mise en cache comme complète.
      *Preuve* : `SoundcloudTest` (validation du lot, cache, cadence, expiration) et
      `LocalServerTest` (405/400 sans résolution, `scPreviewBatch` dans `/api/health`).
      *Reste* : capture d'une piste preview sur appareil.
- [x] **M2. Onglet « Serveur » masqué sur Android** — l'onglet et son panneau sont retirés du DOM
      quand `ReactNativeWebView` est présent (`js/settings-modal.js`) ; le desktop garde ses deux
      onglets. Pas de `POST /api/config` : `AudioCache` ne lit aucune de ces limites, l'onglet
      n'aurait rien piloté.
      *Preuve* : `tests/test_settings_modal.js` (vrai `index.html` + vrai module, une passe avec
      `ReactNativeWebView`, une sans).
- [x] **M3. Export/import JSON de la playlist dans l'app** — `⬇ Sauvegarder` passe par
      `/api/mobile-save` (fichier daté dans le dossier associé, sinon Téléchargements), réécrit
      `playlist.json` du dossier via `FolderLibrary.writePlaylist` et annonce la destination ;
      l'import reste le sélecteur de documents. Aucune nouvelle route.
      *Preuve* : cas mobile de `tests/test_queue_panel.js` (fichier daté, `playlist.json` réécrit,
      destination annoncée, échec signalé).
      *Reste* : aller-retour au doigt sur émulateur.

### P2 — parité de confort

- [ ] **M4. Pré-téléchargement des résultats** — `POST /api/prefetch` côté Kotlin, borné (N
      pistes, FIFO), pour que le premier appui sur un résultat n'attende plus l'extraction.
      *Preuve attendue* : test instrumenté + mesure avant/après sur la première lecture.
- [ ] **M5. Description YouTube sans repli réseau** — `GET /api/description/:id` côté Kotlin
      (yt-dlp `--print description`, cache mémoire). Évite le détour Data API/Piped.
- [ ] **M6. Journal : trouver pourquoi le bouton n'apparaît pas sur le téléphone** — l'émulateur
      l'affiche ; hypothèse à trancher entre en-tête débordant (il est en fin de `.header-actions`,
      qui passe à la ligne sous 560 px) et version d'assets servie. Reproduire sur appareil.
      *Preuve attendue* : capture sur l'appareil de l'utilisateur, pas de l'émulateur.

### P3 — validation avant diffusion

- [ ] **M7. Campagne appareil physique** : mode DJ (qualité + réglages conservés), touches média
      dans les 3 modes, arrière-plan > 10 min, rotation, safe area, batterie.
- [x] **M8. Mesure audio du mode DJ** — comparaison bande par bande du MP3 servi
      contre le flux d'origine (opus 160 kbps, 48 kHz), sur un morceau réel du cache :
      à l'ancien réglage (`--audio-quality 5`, ~124 kbps) le SNR tombait à **8,7 dB entre
      5 et 10 kHz** (le haut du spectre aussi bruyant que le signal : cymbales brouillées,
      aigus éteints). Passé à `q0` (~235 kbps) le même SNR monte à **19,9 dB** (5–10 kHz)
      et **20,4 dB** (10–16 kHz), soit ~10 dB de mieux sur tout l'aigu. Côté appareil,
      `AudioCache` encode désormais en `-q:a 0` et un test instrumenté vérifie que
      l'encodeur embarqué sort bien > 200 kbps (et non un encodeur de repli).
      *Reste* : écoute comparative au casque sur le téléphone de l'utilisateur.
- [ ] **M9. Préparation Play Store** — voir `docs/publication-stores-android.md` (AAB signé,
      politique de confidentialité, captures). Non commencé dans le code.

## 6. D'où viennent les limites du serveur (et ce qu'il en reste)

Historique utile pour M2 : `maxTrackDurationSec` n'a pas été posé comme une règle produit mais
comme une **protection de la machine locale**, dans la fournée de durcissement `29be1f6`
(« bound extraction concurrency, queue capacity, disk cache size and entry count »). À l'époque la
valeur par défaut était **30 min** : refuser une piste de deux heures évitait d'occuper un
`yt-dlp` + `ffmpeg` pendant des minutes sur un petit portable, avec un cache borné à 2 Gio / 100
entrées et deux extractions simultanées au maximum. Le commit `d30f1fa` l'a rendue réglable dans
l'onglet « Serveur » et a relevé le défaut à 4 h ; `85e0b91` l'a mise à `0` = illimité, donc
**plus aucune limite par défaut** — une valeur explicite reste respectée.

Ce qui subsiste aujourd'hui côté serveur, et pourquoi :

| Réglage | Défaut | Raison |
|---|---|---|
| `maxTrackDurationSec` | 0 (illimité) | protection optionnelle d'une machine fragile |
| `ytdlpBinTimeoutMs` | 600 000 ms (10 min) | une extraction qui ne rend pas la main bloque une place de la file (2 max) |
| `scratchMaxDurationSec` | 600 s | le scratch charge une tranche, pas la piste entière |
| `EXTRACT_CONCURRENCY` / `EXTRACT_MAX_PENDING` | 2 / 16 | deux `ffmpeg` en parallèle saturent un petit CPU |
| `CACHE_MAX_BYTES` / `CACHE_MAX_ENTRIES` | 2 Gio / 100 | le cache est sur le disque de l'utilisateur |
| `PREFETCH_RPM` / `PREFETCH_MAX_QUEUE` | 5/min / 40 | le préchargement ne doit pas concurrencer la lecture demandée |
| `META_TIMEOUT_MS` / `DESC_TIMEOUT_MS` | 25 s | une instance Piped lente ne doit pas figer l'UI |

**Conséquence à connaître depuis la levée du plafond de durée** : le plafond effectif n'est plus la
durée de la piste mais le **délai d'extraction** (10 min). Une très longue piste sur une connexion
lente échouera donc avec « Délai d'extraction dépassé (600s) » au lieu du message sur la durée. Si
cela se produit, la bonne réponse est de rendre ce délai proportionnel à la durée annoncée par
`/api/meta`, pas de réintroduire un plafond de durée.

Côté Android, **aucun de ces réglages n'est lu** : `LocalServer` ne sert ni `POST /api/config` ni
cette table, et `AudioCache` n'a pas de durée maximale. C'est exactement pourquoi l'onglet
« Serveur » y était trompeur : il est désormais retiré de la modale dans l'app (M2).

## 7. Ce qu'il ne faut pas refaire

- Ne pas ajouter de lecteur natif (ExoPlayer) pour l'arrière-plan : il contournerait le graphe
  Web Audio et donc l'EQ, le filtre, le crossfade et le pitch du mode DJ.
- Ne pas réintroduire de plafond de durée de piste : `0` = illimité (voir
  `references/no-arbitrary-limits.md` du skill projet).
- Ne pas router la touche du casque par `injectJavaScript` : Chromium diffère l'injection tant
  que la page est cachée. La page relève elle-même la commande.
