# Application Android — état des lieux face à la version web

Base : commit `00b070a`, APK `1.28-ok`, `mobile/app-yt-mixer.apk`.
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
| `POST /api/sc/prefetch-flags` | marque les pistes SoundCloud « aperçu seulement » | route présente mais **stub** `{"previewOnly":[]}` : une piste preview-only n'est pas signalée et peut être mise en cache comme une piste complète | Moyenne |
| `POST /api/config` | `js/settings-modal.js` enregistre les limites du serveur | 501 : l'onglet « Serveur » affiche les champs, mais l'enregistrement échoue. L'onglet n'est pas masqué dans l'app | Faible |
| `/api/description/:id` | description YouTube dans les résultats | absence → repli sur Data API puis Piped (cascade déjà prévue) | Faible |
| `/api/audio-info/:id` | fiche technique d'une entrée de playlist | absence **gérée** : `queue-panel.js` lit alors l'en-tête ID3 autrement | Nulle |
| `/api/queue` (POST/PATCH/DELETE), `/api/queue/included`, `/api/queue/local-path` | playlist serveur | remplacé : la playlist vit dans localStorage, `queue-panel.js` a des branches `ReactNativeWebView` explicites | Nulle (choix assumé) |
| `/api/msg/send`, `/api/msg/claim`, `/api/msg/expire`, `/api/msg/events` | messages entre fenêtres desktop | remplacé : sur Android le bouton devient « Ajouter à la playlist » (`message-send.js:333`) | Nulle (choix assumé) |
| `/api/identify*` (4 routes) | identification serveur + écriture ID3 | remplacé par wasm + écriture dans la page ; `identify.saveAllowed` reste faux pour les sources sans fichier | Nulle (choix assumé) |
| `/api/library`, `/api/library/file` | bibliothèque musicale du disque | remplacé par le dossier SAF (`/api/mobile-folder/file`) | Nulle (choix assumé) |
| `/api/scratch/:id` | source audio du scratch | remplacé : le scratch travaille sur le graphe Web Audio local (commit `ebc0d2c`) | Nulle (choix assumé) |

## 3. Écarts fonctionnels réels (au-delà des routes)

1. **Playlist non exportable vers un fichier depuis l'app** — la playlist est en localStorage ;
   l'export JSON du desktop s'appuie sur un téléchargement de navigateur et `/api/queue`. À
   confirmer côté appareil, mais rien dans le shell Android ne l'écrit dans un dossier SAF.
2. **Pas de pré-téléchargement** (voir §2) : chaque piste paye l'extraction au moment du clic.
3. **SoundCloud preview-only non détecté** (voir §2).
4. **Onglet « Serveur » des réglages actif mais inopérant** (voir §2).
5. **Identification sans AcoustID** : le wasm Shazam ne renvoie qu'une correspondance, pas de
   liste de candidats ; le repli AcoustID/fpcalc du desktop est explicitement hors périmètre v1.

## 4. Non vérifié sur appareil physique (à ne pas présenter comme acquis)

- Qualité audio du mode DJ, sujet sensible : jamais mesurée, seulement écoutée.
- Batterie : coût du WAV de silence qui maintient la page éveillée en arrière-plan.
- Touches média en mode SoundCloud et en mode DJ (validées en mode IFrame sur émulateur).
- Rotation pendant lecture, encoche/safe area, écran éteint sur plusieurs minutes.
- Export/import JSON de la playlist depuis l'app.
- Bouton journal (📋) de l'en-tête : visible et fonctionnel sur émulateur, **signalé invisible
  sur le téléphone de l'utilisateur** — cause non établie.

## 5. Liste de tâches

### P1 — corriger ce qui trompe l'utilisateur

- [ ] **M1. Détection preview-only SoundCloud** — implémenter `/api/sc/prefetch-flags` (ou
      interroger la durée à la résolution) et vérifier qu'une piste d'aperçu est marquée comme
      telle, donc jamais mise en cache comme complète.
      *Preuve attendue* : test instrumenté Kotlin sur le contrat + capture d'une piste preview.
- [ ] **M2. Onglet « Serveur » masqué sur Android** — soit implémenter `POST /api/config`
      (les valeurs pourraient rester informatives : `AudioCache` ne lit aucune durée
      maximale aujourd'hui), soit masquer l'onglet quand
      `ReactNativeWebView` est présent. Le minimum honnête est de masquer.
      *Preuve attendue* : capture de la modale sans l'onglet, ou test instrumenté du POST.
- [ ] **M3. Export/import JSON de la playlist dans l'app** — écrire `playlist.json` dans le
      dossier SAF courant via `/api/mobile-folder/write` (déjà existant) et relire par
      `/api/mobile-folder/playlist`. Aucune nouvelle route nécessaire.
      *Preuve attendue* : test Jest de la branche mobile + aller-retour sur émulateur.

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
- [ ] **M8. Mesure audio du mode DJ** — enregistrer la sortie et comparer le spectre IFrame vs
      DJ pour objectiver ou écarter la gêne ressentie (« le son DJ est dégradé »). Sans mesure,
      la remarque restera sans réponse.
- [ ] **M9. Préparation Play Store** — voir `docs/publication-stores-android.md` (AAB signé,
      politique de confidentialité, captures). Non commencé dans le code.

## 6. Ce qu'il ne faut pas refaire

- Ne pas ajouter de lecteur natif (ExoPlayer) pour l'arrière-plan : il contournerait le graphe
  Web Audio et donc l'EQ, le filtre, le crossfade et le pitch du mode DJ.
- Ne pas réintroduire de plafond de durée de piste : `0` = illimité (voir
  `references/no-arbitrary-limits.md` du skill projet).
- Ne pas router la touche du casque par `injectJavaScript` : Chromium diffère l'injection tant
  que la page est cachée. La page relève elle-même la commande.
