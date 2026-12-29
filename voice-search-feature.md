# 🎙️ Recherche vocale (Chrome — macOS / Windows 11 / Android)

Ajouter une capture vocale qui transcrit la chaîne de recherche dans les champs de recherche des
platines, en s'appuyant uniquement sur le moteur vocal système via la **Web Speech API** du
navigateur. Aucune dépendance npm, aucune clé API, aucune route serveur.

Références : `index.html` (`.deck-search` platine A ~l.362, platine B ~l.517, `#queue-search-input`
~l.115), `js/search.js`, `css/` (`.deck-search`, `.search-input`, `.search-btn`),
`locales/web/fr.json` + `en.json`, `mobile/` (shell Android WebView).

Légende : `[x]` terminé · `[~]` en cours · `[ ]` à faire.

**État : phase 1 implémentée et vérifiée (2026-12-29)** — module, boutons, CSS, i18n, test automatisé
48 assertions. La route `/api/transcribe` reste hors périmètre. Voir « Vérification réelle » en fin de
document.

Comportement déduit, à ne pas rouvrir : le texte déjà présent dans le champ est **conservé en
préfixe** et la dictée s'ajoute (`daft punk` + « one more time » → `daft punk one more time`) ; un
résultat sans transcription finale rend la saisie d'origine intacte.

## Contexte

- Trois champs de recherche coexistent : platine A, platine B (`input.search-input[data-deck]` +
  bouton 🔍 `button.search-btn`) et la popup Playlist (`#queue-search-input`, filtrage local seul).
- Le champ des platines ne filtre rien localement : le bouton 🔍 déclenche la recherche distante
  (YouTube / SoundCloud / Piped) dans `js/search.js`.
- Le frontend est 100 % statique ; `server.js` n'intervient pas et ne doit pas être touché.
- Le shell Android (`mobile/`) embarque le même `index.html` dans une WebView sur loopback.

## Décisions de cadrage (à ne pas rouvrir)

1. **Web Speech API uniquement** (`window.SpeechRecognition || window.webkitSpeechRecognition`).
   C'est la passerelle standard vers le moteur vocal du système ; un seul code pour les trois OS.
2. **Cible : Chrome** (macOS, Windows 11, Chrome Android). Safari et Edge ne sont pas testés ni
   supportés explicitement ; le feature-detect rend le bouton invisible ailleurs, sans casse.
3. **Bouton in-app sur les deux platines**, même module branché sur `data-deck`. La popup Playlist
   est hors périmètre initial (phase 2 si demandé).
4. **La transcription remplit le champ, elle ne soumet pas.** Pas d'auto-clic sur 🔍 : la reco des
   noms propres est imparfaite et une soumission distante consomme du quota YouTube inutilement.
   L'utilisateur corrige puis valide.
5. **Contexte sécurisé obligatoire** (https, `localhost`, `127.0.0.1`). En accès LAN
   `http://192.168.x.x:5400` l'API est indisponible : bouton masqué silencieusement, repli sur la
   dictée système du clavier. Rien à casser, rien à signaler en rouge. Le passage de l'accès LAN en
   HTTPS est un chantier séparé, cadré en fin de document (section « Contexte sécurisé et HTTPS »).
6. **Zéro backend.** Aucun fichier de `server/`, aucune permission serveur, aucun stockage d'audio.
7. **Un seul micro actif à la fois** : démarrer sur une platine coupe l'écoute de l'autre.

## Comportement par environnement

| Environnement | Moteur | Réseau | Repli sans code |
| --- | --- | --- | --- |
| macOS + Chrome | Google (Web Speech) | requis | Dictée macOS (Fn Fn) dans le champ |
| Windows 11 + Chrome | Google (Web Speech) | requis | Frappe vocale Win+H |
| Chrome Android (navigateur) | Service vocal système Google | requis | Micro du clavier Gboard |
| WebView `mobile/` | non supporté par WebView | — | Gboard, ou pont `SpeechRecognizer` (phase 2) |

Permissions :
- macOS : double prompt au premier usage — macOS (Réglages > Confidentialité > Microphone > Chrome)
  puis Chrome (`chrome://settings/content/microphone`). Traiter `not-allowed` proprement, sinon
  l'utilisateur croit le bouton cassé.
- Windows 11 : prompt Chrome seul (micro autorisé au niveau OS par défaut).
- Android : prompt Chrome au premier usage.

## Contexte sécurisé et HTTPS (à mettre en œuvre plus tard)

**Contrainte navigateur, non contournable en JS.** La Web Speech API est réservée aux *secure
contexts* : hors contexte sécurisé, `SpeechRecognition` / `webkitSpeechRecognition` est absent ou
refuse de démarrer (`start()` lève). Aucun flag utilisateur, aucun polyfill.

Pourquoi : le micro est une capacité sensible, le navigateur refuse de l'exposer à une page dont le
transport peut être écouté ou manipulé par un intermédiaire réseau. En `http://` clair, tout appareil
du LAN (Wi-Fi partagé, routeur compromis) peut s'intercaler entre le navigateur et `:5400`.

Ce qui marche déjà, sans rien changer :

- `http://localhost:5400` sur le poste qui héberge le serveur → `localhost` est « trustworthy » par
  la spec Secure Contexts, même en http.
- Le loopback de l'APK (`mobile/` → `127.0.0.1:<port>`) → idem, mais sans effet ici : c'est la
  WebView qui n'expose pas l'API (voir §Android), pas le contexte.
- `http://127.0.0.1:5400` et `http://[::1]:5400` → équivalents.

Ce qui est cassé aujourd'hui : un autre appareil du LAN (téléphone, deuxième Mac) qui ouvre
`http://192.168.x.x:5400` → bouton masqué, repli dictée système. C'est le comportement voulu en
phase 1 : dégradation silencieuse, pas d'erreur affichée.

**Chantier HTTPS, hors périmètre de cette feature.** À traiter séparément, sans hypothéquer le
module vocal :

- [ ] (plus tard) Servir le front en HTTPS dans `server/` (écoute `https.createServer` sur un second
      port, `:5443`, en parallèle du http existant — ne rien casser pour les clients LAN actuels).
- [ ] (plus tard) Certificat de confiance : autorité locale type `mkcert` avec la CA **installée sur
      chaque appareil client**, ou certificat valide sur un nom résolvable en LAN (DNS-01).
      Un certificat auto-signé ne suffit pas : Chrome considère une origine dont le certificat est en
      erreur comme NON sécurisée → la Web Speech API resterait indisponible même après « Continuer ».
- [ ] (plus tard) Une fois `isSecureContext === true` atteint en LAN, aucun changement de code vocal :
      le feature-detect révèle le bouton tout seul. Le module ne teste jamais `https://` en dur.
- [ ] (plus tard) Mettre à jour `docs/project/security.en.md` + `.fr.md` (surface HTTPS, ports) et le
      README (URL d'accès recommandée).

## Implémentation

### Nouveau module

- [x] `js/voice-search.js` — IIFE, expose `window.VoiceSearch { isSupported, init, stopAll }`,
      chargé par `<script>` juste après `js/search.js`.
- [x] Feature-detect au chargement + test de contexte sécurisé (`window.isSecureContext === false`) ;
      si l'un échoue, `init()` sort avant tout câblage et les boutons restent `hidden`.
- [x] `lang = 'fr-FR'`, `interimResults = true`, `continuous = false` (auto-stop sur silence),
      `maxAlternatives = 1`.
- [x] `onresult` : l'intérimaire s'affiche **directement dans le champ** (pas de placeholder), le
      résultat final fixe la valeur et émet un seul `Event('input', { bubbles: true })`.
- [x] Re-clic sur le bouton = `recognition.stop()` ; arrêt aussi au `keydown` dans le champ.

### Markup et styles

- [x] Bouton micro `button.deck-voice-btn[data-deck]` avec icône 🎤, **à droite du champ de recherche
      et avant le bouton 🔍** dans chaque `.deck-search` (`index.html:364` et `:520`).
- [x] `.deck-search` est déjà un flex (`css/styles.css:557`) : aucun changement de layout, `hidden`
      ne réserve aucun espace. Mesuré : champ 274 px, micro 44 px, 🔍 44 px, zéro débordement.
- [x] `aria-pressed` piloté par l'état d'écoute, `title`/`aria-label` via i18n (`search.voiceAria` ↔
      `search.voiceListening`).
- [x] `css/` : `.deck-voice-btn` ajouté au gabarit existant `.search-btn` (44 px, mêmes couleurs) ;
      état d'écoute coloré `aria-pressed="true"` (bleu du bouton mute actif), pas d'animation — moins
      de CSS, aucun `prefers-reduced-motion` à traiter.
- [x] Clés i18n dans `locales/web/fr.json` **et** `en.json` : `search.voiceAria`,
      `search.voiceListening`, `search.voiceDenied`, `search.voiceError` (+ `npm run i18n:build:file`).

### Robustesse

- [x] Gestion d'erreurs par code : `not-allowed` / `service-not-allowed` / `audio-capture` →
      `search.voiceDenied` ; autres codes → `search.voiceError` ; `aborted` silencieux. Message affiché
      dans le bandeau `.deck-error[data-deck]` existant, sans écraser une erreur de lecture déjà
      visible, effacé tout seul après 6 s.
- [x] Nettoyage : `stopAll()` au `pagehide` ; un seul micro à la fois (démarrer une platine arrête
      l'autre).
- [x] Aucun impact sur le bouton 🔍 ni sur `js/search.js` : le module ne clique jamais la loupe, il
      émet un `input` sur le champ.

### Android (phase 2, optionnel)

- [ ] Si un bouton in-app est exigé dans la WebView : pont JS → `SpeechRecognizer` (Intent
      `ACTION_RECOGNIZE_SPEECH`, `EXTRA_LANGUAGE=fr-FR`), permission `RECORD_AUDIO`, grant dans
      `onPermissionRequest`. Sinon : ne rien faire, Gboard couvre le besoin.

## Fichiers touchés

- `js/voice-search.js` (nouveau)
- `index.html` (deux boutons + `<script>`)
- `css/styles.css` (`.deck-voice-btn` dans le gabarit `.search-btn` + état d'écoute)
- `locales/web/fr.json`, `locales/web/en.json` (+ `locales/web/generated/{fr,en}.js` régénérés)
- `tests/test_voice_search.js` (nouveau) + inscription dans `tests/run-all.js`
- `mobile/` : rien (les assets web sont resynchronisés par `syncWebAssets` au build APK)

## Confidentialité

L'audio est envoyé au service vocal du navigateur (Google) : rien ne transite par Express ni par le
serveur local, rien n'est stocké. À mentionner dans le README ou la doc projet.

## Vérification

- [x] `npm run test` — 63/63 fichiers, dont `test_voice_search.js` (48 assertions).
- [x] `npm run check:syntax` (153/153) et `npm run i18n:check`.
- [x] Chrome macOS : transcription fr-FR réelle (micro physique), champ rempli, re-clic = stop —
      confirmé par l'utilisateur (2026-12-29).
- [x] Chrome Windows 11 : idem — confirmé par l'utilisateur (2026-12-29).
- [ ] Chrome Android : idem, champ non zoomé par le clavier.
- [x] Cas négatifs automatisés : `http://<IP LAN>` → bouton absent ; permission refusée → message
      `not-allowed` + état repos ; deux platines → un seul micro actif.
- [ ] WebView `mobile/` : bouton absent (pas d'erreur console), saisie vocale via Gboard fonctionnelle.

## Vérification réelle (2026-12-29)

- `node tests/test_voice_search.js` : 48/48. Sabotage de contrôle : `RECOGNITION_LANG` passé à
  `en-US` → 1 échec (`langue fr-FR`), restauré ensuite — le test mord.
- Page réelle sur le serveur déjà en écoute (`http://127.0.0.1:5400`, Chrome, sans toucher au
  serveur de l'utilisateur) : `isSecureContext` vrai, `SpeechRecognition` présent, `VoiceSearch`
  exposé, les deux boutons passent de `hidden` à visibles (44×35 px), libellé « Recherche vocale
  (dictée) », ordre DOM `input → deck-voice-btn → search-btn`, aucun débordement du `.deck-search`.
- Clic réel sur le micro : permission refusée par le navigateur sans micro → bandeau
  `.deck-error[data-deck="A"]` visible (358×50 px) avec « Micro refusé : autoriser le microphone pour
  Chrome, puis réessayer », bouton revenu à `aria-pressed="false"`, champ inchangé, 🔍 jamais
  déclenché, bandeau effacé après ~6 s.
- Non vérifié ici : Chrome Android et la WebView `mobile/` — cases laissées ouvertes ci-dessus.
  Chrome macOS et Windows 11 sont validés côté utilisateur (dictée réelle).

## Risques connus

- Web Speech dans Chrome exige Internet et envoie l'audio à Google (pas d'on-device).
- Chrome peut couper une session longue (~60 s) : sans effet, les requêtes de recherche sont courtes.
- Les titres musicaux (noms propres, artistes) sortent parfois approximatifs : c'est la raison du
  choix « remplir sans soumettre ».
