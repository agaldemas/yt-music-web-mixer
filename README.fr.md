# 🎵 YT Music Web Mixer

Application web en HTML + JS pur permettant de charger deux morceaux YouTube ou SoundCloud côte à côte (voies **A** et **B**) et de les mixer via un **crossfader** en bas de page.

L'utilisation recommandée passe par le serveur Express local et `yt-dlp` : le serveur extrait et relaie le flux audio, ce qui permet au lecteur d'utiliser le **mode DJ** avec les traitements Web Audio. Un fallback IFrame reste disponible lorsque l'extraction audio est indisponible.

Le menu d’en-tête propose **YouTube**, **SoundCloud** et **DJ**. Les deux lecteurs intégrés font un crossfade par volume. En DJ, avec le backend audio local, le bouton **YT ↔ SC** de chaque voie permet de choisir le catalogue sans interrompre le morceau, et les deux sources peuvent être mixées ensemble avec les effets Web Audio.

SoundCloud nécessite le serveur local et `yt-dlp`. On peut chercher par mot-clé ou coller un lien de piste `soundcloud.com`, sans clé. Le parcours DJ requiert aussi `ffmpeg` et `ffprobe` ; il refuse les pistes dont seul un extrait est disponible et celles au-delà de la durée configurée. Les réglages et le moteur de recherche YouTube restent inchangés. Les liens courts `on.soundcloud.com` ne sont pas pris en charge : collez le lien complet de la piste. Après une mise à jour, redémarrez le serveur local puis rechargez la page.

Les résultats SoundCloud se parcourent avec ‹ et ›, par pages de 10 (100 titres au maximum). Les pages déjà récupérées sont servies depuis le cache. Pour accélérer la recherche sans changer l’extraction DJ, indiquez un autre exécutable avec `SC_SEARCH_YTDLP_BIN="/chemin/vers/yt-dlp" npm start`.

Le badge « Extrait uniquement » apparaît sur le résultat SoundCloud si le mode DJ refuse un extrait. Pour vérifier aussi les premiers résultats en arrière-plan, démarrez le serveur avec `SC_PREFETCH_FLAGS=1` (option expérimentale, désactivée par défaut).

---

## Captures d’écran

### Mode YouTube IFrame

![Deux voies avec les lecteurs YouTube intégrés](app-youtube-mode.png)

### Mode SoundCloud

![Deux voies avec le lecteur SoundCloud intégré](app-soundcloud-mode.png)

### Mode DJ

![Deux voies DJ avec analyseurs de spectre, platines et commandes de mixage](app-dj-mode.png)

[Guide des commandes DJ](help-dj-mix.md)

## ✨ Fonctionnalités

- **2 voies côte à côte** (A à gauche, B à droite), chacune avec son lecteur et sa barre de recherche.
- **Fenêtre « À propos » — version dans les normes** : un clic sur le titre **🎵 YT Music Web Mixer** de l'en-tête ouvre une fenêtre qui décrit l'application (version sémantique, numéro de build sur Android, plateforme, moteur, adresse du serveur local, versions de `yt-dlp` et `ffmpeg`). La version a **une seule source** : le champ `version` de `package.json`. Le serveur Express le publie dans `GET /api/health` (`app.version`), le build Android en dérive `versionName` et `versionCode` (`majeure × 10000 + mineure × 100 + correctif`), et le serveur embarqué annonce la version de l'APK réellement installé. En `file://`, la fenêtre l'annonce au lieu d'afficher un numéro inventé.
- **Mode DJ** : backend Express local + extraction `yt-dlp`, relais audio same-origin et traitements Web Audio pour le vrai crossfade audio, l'EQ, le trim de gain par voie, les filtres, l'analyse et le scratch. Si le backend local est indisponible, le lecteur peut utiliser les flux audio des instances Piped lorsque le CORS le permet.
- **Recherche YouTube** par mot-clé **sans clé API** grâce à l'API publique [Piped](https://docs.piped.video/) (frontend YouTube alternatif, CORS activé, pas de quota Google). Plusieurs instances Piped sont essayées en cascade pour la fiabilité. Une clé API YouTube Data reste optionnelle pour des résultats plus pertinents et la pagination officielle. Saisie manuelle d'une URL / ID vidéo également possible.
- **Bascule du moteur de recherche YouTube** : hors du sélecteur de catalogue DJ, quand une clé API est configurée, un bouton 🟢/⚪ permet de forcer la recherche via Piped (préserve le quota Google) ou de revenir à l'API YouTube Data officielle. Le choix est persisté en `localStorage`.
- **Popup de résultats** : dans les trois modes, les résultats se superposent au lecteur de la voie sans le redimensionner. Sur écran étroit, les deux voies s’empilent.
- **Popup d’information au survol d’un résultat YouTube** : après ~500 ms de survol d'une carte résultat, une info-bulle affiche les **vues**, la **date de publication** (formatée proprement — « il y a 3 mois » pour du récent, « le 21/01/2003 » pour de l'ancien, les timestamps aberrants type `-1` sont rejetés) et la **description YouTube complète** (celle du « more » / détails : tracklist, liens, crédits). La description est récupérée en priorité depuis le backend local (`/api/description/:id`, via `yt-dlp --print description`, cache serveur 24 h), avec fallback API YouTube Data puis Piped. Le popup reste visible **4 s** après la sortie de la carte (survol du popup = délai annulé) pour permettre de **sélectionner/copier** son texte ; un clic en dehors le ferme immédiatement. Un debounce 500 ms évite les rafales de requêtes lors du balayage de la grille.
- **Détection des live streams** : les résultats en direct affichent un badge **🔴 EN DIRECT** (à la place de la durée) et le popup porte le même badge. Le clic sur un live demande **confirmation** avant chargement (« le chargement peut être long ou indéfini ») — un live n'a pas de fin et l'extraction serveur téléchargerait indéfiniment.
- **Lien YouTube par résultat** : chaque carte YouTube porte une petite icône ▶ rouge (bouton play YouTube, ~18×13 px) qui ouvre la vidéo sur youtube.com dans un nouvel onglet, après confirmation. L'ID de la vidéo n'apparaît que dans le tooltip de l'icône et l'`aria-label` (pas dans la carte, pour préserver la place du titre). Le clic sur l'icône ne charge pas le morceau dans le deck.
- **Bandeau now-playing YouTube enrichi** : le bandeau du morceau courant (`.deck-nowplaying`) affiche deux boutons alignés à droite — le bouton **YouTube ▶** (même apparence que celui des vignettes : lien complet `https://www.youtube.com/watch?v=<id>`, confirmation avant ouverture) et un bouton **info « ! »** qui ouvre la **description complète du morceau** dans un popup overlay. Le popup est attaché au `<body>` (`position: fixed`, `z-index: 1000`) pour passer **toujours au premier plan** (au-dessus de la platine de scratch et de l'analyseur), sa hauteur est limitée à **500 px** (corps scrollable), et il se ferme par le bouton **✕** en haut à droite ou par **Échap**. La description est chargée **une seule fois par morceau** (cache mémoire) via `/api/description/:id` (même pipeline que le popup de recherche) et le popup est reconstruit proprement à chaque changement de morceau (aucun doublon entre les voies A/B ni entre deux morceaux successifs). Sous la description, un bloc **informations techniques du flux** donne le format et le codec, le débit et le mode CBR/VBR, l'échantillonnage, les canaux, la durée et la taille du **MP3 mis en cache** pour ce morceau — lus dans l'en-tête par le parseur partagé (`GET /api/audio-info/:id`, mêmes champs que le popup d'identification, aucune extraction déclenchée). Si rien n'est encore en cache, le bloc l'indique au lieu d'inventer des valeurs ; les fichiers locaux gardent leur fiche dans le popup d'identification.
- **Métadonnées popup en cache (zéro requête répétée)** : vues, date de publication et description complète affichées au survol viennent d'un **cache disque** (`cache/meta/<id>.json`). Chaque info est récupérée **UNE seule fois** côté serveur (oEmbed rapide + un léger `yt-dlp --skip-download` pour vues/date/description), puis servie depuis le disque — plus de requête upstream répétée ni de `yt-dlp` à chaque survol. `/api/streams/:id` renvoie aussi ces champs → le popup s'affiche **sans requête réseau supplémentaire** une fois le morceau chargé.
- **Préchargement des descriptions** : le serveur prépare en arrière-plan les premiers résultats de chaque recherche YouTube, par lots de 20 maximum, sans retarder l’affichage ni télécharger d’audio. Par défaut, il démarre au plus 5 tâches de préchargement par minute, une à la fois (ce n’est pas un quota de requêtes HTTP YouTube). Réglages serveur : `PREFETCH_MAX_PER_MIN` et `PREFETCH_ENABLED=0` pour désactiver. Si la file est pleine ou qu’une description n’est pas encore prête, le survol continue de fonctionner à la demande.
- **Enrichissement du MP3 sauvé** (`💾 Save local`) : pour les pistes YouTube, en plus du titre/artiste/date/genre/pochette (APIC), le MP3 du cache reçoit un **commentaire ID3 compact** (`YTWM:` JSON avec id vidéo, durée, date ISO — **sans le nombre de vues**, inutile dans un fichier audio). L'enrichissement se fait en tâche de fond, sans ré-encodage, la **pochette APIC est conservée telle quelle**.
- **Robustesse de la recherche** : les IDs vidéo sont validés strictement (11 caractères, rejet des mots de requête tout-minuscules comme « groundation » qui peuvent fuiter d'une instance Piped défaillante) au moment de la normalisation des résultats, au clic, et à la restauration du dernier morceau au démarrage — une requête de recherche ne peut plus jamais être envoyée à `/api/streams/:id` comme si c'était un ID.
- **Trim de gain par voie** (±10 dB, neutre à 0 dB) avant le crossfader, avec affichage dB en temps réel, persistance, reset par double-clic et bouton dédié `↺`.
- **Scratch / platine** en mode DJ : décodage paresseux du buffer complet, scratch bidirectionnel, release conservant la position et logs de debug réduits (les jalons importants d'engage/release restent visibles).
- **Sauvegarde locale (`💾 Save local`)** : disponible dans les trois modes si le MP3 du morceau est déjà prêt dans le cache du serveur local. Le bouton ne lance aucune extraction et ne touche pas à la lecture. Le fichier est confié au gestionnaire de téléchargements du navigateur, avec le nom `<titre>-<artiste>.mp3` (ou `<titre>.mp3` sans artiste, `audio-<id>.mp3` sans titre). Pour choisir le dossier à chaque fois, activez « Demander où enregistrer chaque fichier » dans votre navigateur. `📁 Load local` reste réservé au mode DJ.
- **Playlist et mix automatique** : la popup **♫ Playlist** (bouton d'en-tête ou barre de voie) liste les morceaux dans l'ordre, avec un point de départ et un point de fin par entrée, et s'exporte/importe en JSON (le format `version: 1` reste lisible et se réenregistre en `version: 2`). Le bouton **♫ Playlist** de l'en-tête passe au **rouge** tant que l'enchaînement automatique tourne, popup ouverte ou fermée : c'est le seul repère de l'état du mix hors de la popup. Le bouton **🔀** (flèches croisées, en-tête de la popup) bascule la playlist en **ordre aléatoire** : la liste affichée ne bouge pas, mais le mix automatique, le bouton **>>** et les bandeaux Playlist lisent un tirage figé, mémorisé d'une session à l'autre ; un second clic rend l'ordre de la liste. **▶ Lancer le mix** / **■ Arrêter le mix** arme ou coupe l'enchaînement, en **mode DJ uniquement** : l'enchaînement démarre sur la première entrée cochée, ou sur le morceau **déjà en lecture** quand il appartient à la playlist (il est alors chargé à son cue, comme toute tête de mix) ; chaque morceau est ensuite fondu sur l'autre voie (fondu *equal-power* de 1 à 15 s, réglable dans ⚙️ Paramètres → *Mix automatique de la playlist*, 4 s par défaut) — la piste suivante est déjà chargée en pause pendant que la courante joue. Chaque ligne a aussi un bouton **▶** sans texte : il lance le morceau sur l'autre voie si une voie joue (sinon A), puis fait le fondu vers elle ; l'entrée reste dans la playlist. Un lancement manuel **ne désarme pas** le mix : le morceau demandé devient la **tête de liste** (fondu vers lui depuis la voie qui jouait), puis l'enchaînement continue sur l'entrée suivante ; un morceau de la playlist chargé à la main dans la voie qui joue est adopté de la même façon, sans arrêt. Seul un morceau **absent de la playlist** arrête le mix, faute de suite à suivre. L'enchaînement **suit la liste jusqu'au bout** : déplacer la position dans le morceau ne l'interrompt pas ; dépasser le point de fin programmé (`0` = fin du morceau) enchaîne **immédiatement** sur l'autre voie, avec un micro-fondu de 0,35 s si la voie sortante joue encore. Une piste illisible est sautée et comptée dans la ligne d'état ; un préchargement lent ne stoppe plus le mix. **Aucun blanc entre deux morceaux** : le mix mesure le signal avant d'enchaîner — il saute le silence de tête (jusqu'à 30 s) pour démarrer là où le morceau s'entend, et détecte la **fin réelle** sur le spectre (un fondu de sortie reste audible bien au-dessus de n'importe quel seuil de silence), pas à la fin du fichier. Le fondu se place donc sur `fin audible − durée du fondu`, la bascule est programmée à l'échéance, et dès que la sortante n'émet plus de son l'enchaînement part sans attendre. Les bornes trouvées sont réécrites dans l'entrée de playlist (`cueAt`, `cueEndAt`) avec un drapeau `cueFit` : un morceau déjà mesuré se rejoue tel quel, sans nouvelle mesure et sans double décalage ; un réglage manuel des curseurs reprend la main. Les valeurs sont mises en cache par morceau et par extrait.
- **MP3 locaux dans une playlist** : chaque appui sur **📁 Depuis dossier** rouvre un sélecteur de dossier et rescane récursivement tous les fichiers audio, sans limite de profondeur ou de nombre. Un `playlist.json` existant n'est jamais la source de la liste ; il est réécrit depuis le scan lorsque le navigateur autorise l'écriture. Sur Android, le sélecteur SAF rouvre directement le dernier dossier choisi grâce à l'URI et à l'autorisation conservées. Les navigateurs utilisent File System Access si disponible ; le repli Firefox/Safari `<input webkitdirectory>` est en lecture seule et l'interface signale l'impossibilité d'y écrire le JSON. Sur le web, la playlist serveur est remplacée après le scan ; dans l'app Android, la file est persistée dans le `localStorage` de la WebView (les routes `/api/queue` restent des stubs) et `playlist.json` est réécrit dans le dossier SAF choisi. Chaque entrée conserve sa provenance et un MP3 du dossier est toujours prioritaire sur sa référence distante. Les MP3 d'un disque monté peuvent aussi être servis par le serveur local (`/api/library/file`, Range, lecture seule) ; `MUSIC_ROOT=/chemin npm start` force la racine si la détection est ambiguë.
- **Information et identification unifiées** : le bouton **!** est présent sur chaque deck et chaque ligne de playlist, locale, YouTube ou SoundCloud. Il ouvre la même fiche : titre, artiste/uploader, source et URL/ID, vues et date quand elles sont connues, description complète, métadonnées audio embarquées (tags, commentaires ID3/Vorbis, champs utilisateur et stamp YTWM) et fiche technique. Le bouton **Identifier** est dans cette fiche ; ses correspondances apparaissent dessous, sans remplacer les informations déjà affichées. Les sources locales sont identifiées directement ; YouTube/SoundCloud utilisent leur MP3 déjà en cache (la fiche ne déclenche pas d’extraction). L’export YouTube ajoute son stamp YTWM à la copie téléchargée sans modifier le cache de lecture. L’écriture des tags reste réservée aux MP3 locaux.
- **Identification audio** : la signature Shazam est prise **là où le son est probant** — position de lecture du deck (ou cue), après le silence de tête mesuré — puis découpée en fenêtre de 12 s par ffmpeg. AcoustID est interrogé systématiquement en contre-vérification : une piste identique confirme Shazam, les candidats distincts restent séparés pour permettre le choix. La borne de lecture reste 16 Mio ; un WAV d’une heure est identifié sans chargement complet. Les signatures sont calculées localement, le fichier audio n’est pas envoyé. Chromaprint (`fpcalc`) et une clé AcoustID sont requis pour le contrôle AcoustID.
- **Fiche technique et métadonnées audio** : `js/audio-info.js` présente format/codec, débit, échantillonnage, canaux, durée, taille, tags et pochette, puis tous les commentaires et champs utilisateur lisibles. Les descriptions YouTube/SoundCloud récupérées et les commentaires enregistrés dans le MP3 restent affichés en entier. Les formats MP3, FLAC, WAV, Ogg/Opus, M4A, AIFF, WMA, WebM et ADTS sont reconnus ; l’écriture de tags demeure MP3 seulement. Un champ absent ou illisible est omis, jamais inventé.
- **Recherche dans la playlist** : un champ sous l’en-tête de la popup filtre les lignes affichées par titre, artiste, **nom de fichier**, chemin relatif et identifiant (YouTube / SoundCloud numérique), sans tenir compte de la casse ni des accents, avec des termes en ET. Le compteur à droite affiche `affichés / total` ; Échap efface la requête sans fermer la popup. Le filtre définit le **périmètre de lecture** : `▶ Lancer le mix`, `>>`, les bandeaux Playlist et la tête de playlist ne sortent jamais des lignes affichées, tandis que `state.items`, l’export JSON et les badges gardent la playlist complète. Le mix fige ce périmètre à son démarrage (`Mix 3/49 filtrés « salif »`) et **verrouille le champ** tant qu’il tourne : le champ reste lisible mais désactivé, avec une infobulle qui l’explique, et redevient actif à l’arrêt — sinon `>>` annoncerait une suite que le mix ne jouera pas.
- **Vignettes de la playlist** : les lignes locales affichent la pochette embarquée dans le fichier (APIC du tag ID3) à la place de la note ♪, lue à la demande pour les seules lignes visibles (une lecture par chemin, résultats négatifs mis en cache, 3 lectures simultanées au plus). La note ♪ reste si le fichier n’en contient pas ; un nom `Titre [youtubeId].mp3` retombe sur la miniature YouTube.
- **Métadonnées d’une entrée de playlist** : cliquer la **vignette**, le **titre** ou le bouton **!** ouvre la même fiche partagée avec les decks. Elle réunit les infos récupérées de YouTube/SoundCloud et celles du MP3 local ou du cache (format/codec, débit, tags, commentaires, champs utilisateur, pochette et description complète). Le bouton **Identifier** est dans la fiche et les résultats s’ajoutent dessous. Un flux non mis en cache n’est pas extrait par l’ouverture de la fiche ; l’identification distante devient disponible quand son MP3 est prêt.
- **Crossfader A↔B** (0 = full A, 100 = full B, 50 = équilibré) avec courbe *equal-power* pour éviter le creux de niveau au milieu.
- **Volume master** global (0–100%).
- **Boutons mute/unmute par voie** (obligatoire pour contourner les politiques d'autoplay des navigateurs).
- **Contrôles de lecture** : *play both* / *pause both*, plus bouton lecture/pause par voie.
- **Sync B → A** : aligner B sur la position de A (ponctuel ou continu).
- **Démutage automatique au changement de vidéo** : la sélection d'un nouveau morceau active le son automatiquement (le clic compte comme geste utilisateur pour les politiques d'autoplay).
- **Affichage séparé des volumes A/B** : la barre de crossfade affiche le pourcentage de volume de chaque voie individuellement.
- **Curseur de crossfade style mixage** : rectangle 15×30px avec curseur `ew-resize`, comme un fader de console matérielle.
- **Contrôles DJ (mode Piped/DSP uniquement)** :
  - **EQ 3 bandes** (Low / Mid / High, ±12 dB) par voie avec affichage dB en temps réel, double-clic pour réinitialiser et bouton dédié `↺`.
  - **Filtre DJ** sweep (lowpass ↔ highpass, knob log-scale) par voie avec affichage `LP x%` / `HP x%` / `OFF` en temps réel et retour au bypass.
  - **Slider pitch / tempo** (±8%) par voie avec `preservesPitch` (changement de tempo sans changement de hauteur), reset double-clic, l'afficheur BPM montre le BPM *effectif* (`bpm × playbackRate`).
  - **Boutons RAZ** (↺) à côté de chaque slider vertical DJ pour un reset en un clic à la valeur neutre.
  - **Détection BPM temps réel** par voie (spectral-flux onset + histogramme des intervalles inter-beat, verrouillage après cycles stables). Trois états visuels : **rouge** pendant l'acquisition (`idle`/`detecting`), **orange** dès qu'un BPM provisoire est disponible (~2-3 s, état `estimating`), **vert** quand la valeur est verrouillée (`locked`). Le BPM provisoire est calculé par médiane des intervalles et s'affiche tôt, puis l'histogramme continue d'affiner en arrière-plan jusqu'au verrouillage. Le bouton **RAZ** (↺) sous la valeur reste toujours visible pour relancer le calcul. La valeur verrouillée ne se met à jour qu'en cas de vrai changement (>3%) pour éviter le clignotement.
  - **Bouton SYNC** pour matcher le tempo de la voie B sur la voie A (limité à ±8%, répercuté sur le slider de pitch).
  - **Visualiseurs spectre/waveform** par voie + spectre master dans la barre de mixage (via `AnalyserNode`, 30+ FPS).
  - **Voice-Over micro 🎤** : un bouton toggle + un slider balance directement dans la barre de mixage (à gauche) permettent de capturer le micro de l'utilisateur (`navigator.mediaDevices.getUserMedia`, avec echo/noise/AGC) et de le mixer en parallèle de la musique dans le graphe Web Audio. Le slider (0 = musique seule, 50 = mix, 100 = micro seul) applique un ducking doux sur la musique via `GainNode.setTargetAtTime`. Le serveur local autorise explicitement la capture (`Permissions-Policy: microphone=(self)`) — pure config locale, pas d'élargissement réseau. Le bouton vire au vert quand `aria-pressed=true`, le slider apparaît. État armé + balance persistés en `localStorage` (`voiceoverEnabled`/`voiceoverBalance`). Au boot, le micro n'est PAS ré-activé automatiquement (geste utilisateur requis pour `getUserMedia`). **Phase 2 — Effets vocaux** : un sélecteur 🎙️ Off / 🎵 Pitch / 📻 Radio / 🤖 Robot apparaît à droite du slider quand le micro est ON. Pitch = pseudo pitch-shift (-12..+12 demi-tons via BiquadFilter allpass). Radio = distortion saturée type talk-show (WaveShaperNode + courbe arctangente). Robot = les deux combinés. Deux sliders de paramètres apparaissent dynamiquement (pitch ±12 demi-tons, distortion 0-100%) selon le mode. Implémenté en Web Audio natif, pas de Tone.js (synchronisation AudioContext + ~500 Ko évités). Tout l'état (mode + paramètres) est persisté en `localStorage`.
- **Persistance** via `localStorage` : clé API, dernières requêtes, derniers videoIds, trim de gain, EQ, filtre DJ et pitch par voie sont sauvegardés et restaurés au reload et à la bascule de mode.
- **Scripts de lancement en un clic** : `start.sh` (macOS/Linux/WSL) et `start.bat` (Windows) démarrent le serveur Express local sur le port 5400 et ouvrent l'app dans le navigateur par défaut.
- **Script d'installation Windows (`install.bat`)** : double-cliquez dessus après le `git clone` pour installer automatiquement **Git, Node.js LTS, yt-dlp, ffmpeg/ffprobe** et les dépendances npm du projet (via `winget` ou PowerShell en fallback).
- **Séquenceur & Boîte à rythmes** : page autonome sur `/sequencer` avec matrice 9 pistes × 16 pas et batterie interactive vue du dessus. Chaque piste a ses propres contrôles **Volume / Mute / Solo** ; **🗑 Clear** efface la grille, **🎲 Randomize** génère un pattern musical (déterministe — même seed à chaque clic), **🎵 Presets** charge Rock 4/4, House/Electro, Trap/Hip-hop, Funk/Disco ou Reggae/Dub (one-drop) codés à la main, et le menu **Rythmes** propose 20 patterns Musicca (Pop rock, Jazz, Funk, Disco, Hip-hop, Heavy metal) avec BPM + swing appliqués automatiquement. La pédale charleston bascule uniquement l'état open/closed (aucun son parasite). Voir [Guide d'utilisation du Séquenceur](sequencer-use.fr.md).
- **Responsive** : passe en une colonne sur petit écran.

---

## 🚀 Démarrage

### 1. Installation

> 🚀 **Sur Windows ?** La méthode la plus simple est de **double-cliquer sur `install.bat`** (à la racine du projet, après le `git clone`) : il installe **Git, Node.js LTS, yt-dlp et ffmpeg/ffprobe** automatiquement (via `winget` ou PowerShell en fallback), puis lance `npm install`. Une fois `install.bat` terminé, lancez `start.bat` pour démarrer l'app. Tout ce qui suit (sous-rubriques 1.1 → 1.5) est la version **détaillée / manuelle** : utile pour comprendre ce que `install.bat` fait sous le capot, ou si vous voulez installer les dépendances une par une (par exemple sur macOS/Linux, ou si `install.bat` n'est pas applicable dans votre environnement).

Cette section décrit comment **récupérer le code** et **installer les dépendances** (Node.js, `yt-dlp`, `ffmpeg`) — l'accent est mis sur **Windows**, qui n'a aucun de ces outils préinstallés. Sur macOS ou Linux, les sous‑sections `Windows` sont simplement à ignorer.

#### 1.1 Récupérer le projet (Git)

La méthode recommandée est de cloner le dépôt avec **Git** : vous pourrez ensuite récupérer les mises à jour avec un simple `git pull`. Si vous n'avez pas Git, voyez la sous‑section « Installer Git » ci‑dessous.

```bash
git clone https://github.com/agaldemas/yt-music-web-mixer.git
cd yt-music-web-mixer
```

> 💡 Vous n'avez pas de compte GitHub ? Aucun souci, le clonage ci‑dessus lit le dépôt **en lecture seule** — aucune authentification n'est demandée.

##### Installer Git

**Windows** — installez **Git for Windows** (fournit Git Bash, l'explorateur de contexte et `git` en ligne de commande) :

1. Téléchargez l'installeur sur <https://git-scm.com/download/win>.
2. Lancez l'exécutable `.exe` téléchargé. Laissez les options par défaut (ajout au PATH, intégration à l'Explorateur, fin de ligne LF/CRLF auto — important si vous touchez au code).
3. Ouvrez une nouvelle fenêtre `PowerShell` ou `Git Bash` et vérifiez :

    ```powershell
    git --version
    ```

    Doit afficher `git version 2.x`. Si Windows vous demande de confirmer l'ajout au PATH, faites‑le.

**macOS** — Xcode Command Line Tools suffisent :

```bash
xcode-select --install   # une seule fois
git --version
```

**Linux (Debian/Ubuntu)** :

```bash
sudo apt update && sudo apt install -y git
git --version
```

#### 1.2 Installer Node.js (Windows) — uniquement pour faire tourner ce projet

> Le projet a besoin de **Node.js 22.12+** ou **24 LTS** (cf. `package.json` → `engines.node`). On **n'utilise pas npm pour installer Node** — npm est livré *avec* Node, donc il suffit d'installer Node et npm suit automatiquement.

**Méthode recommandée : installeur officiel Windows (.msi)**

1. Allez sur <https://nodejs.org/en/download> et téléchargez l'installeur **Windows Installer (.msi)** de la branche **LTS** (recommandé) ou, si vous savez ce que vous faites, **Current** (≥ 22.12).
2. Lancez le `.msi`. Dans l'écran **Custom Setup**, vérifiez que **« Add to PATH »** et **« npm package manager »** sont cochés, puis cliquez **Next → Install**.
3. À la fin, laissez **« Install additional tools for native modules »** coché si on vous le propose (facultatif mais utile).

**Méthode alternative (sansinstalleur, pour utilisateurs avancés) — winget / Chocolatey / Scoop**

```powershell
# winget (intégré à Windows 10/11 récent)
winget install -e --id OpenJS.NodeJS.LTS

# Chocolatey (admin PowerShell)
choco install nodejs-lts

# Scoop
scoop install nodejs-lts
```

##### Vérification

**Ouvrez une nouvelle fenêtre PowerShell** (les PATH modifiés ne s'appliquent qu'aux nouveaux shells), puis :

```powershell
node --version    # doit afficher v22.12.x ou v24.x.x
npm --version     # doit afficher une version ≥ 10
where.exe node    # doit afficher le chemin du binaire
```

> ⚠️ Si `node` n'est pas reconnu, fermez **toutes** les fenêtres PowerShell/VS Code/Explorateur ouvertes et rouvrez‑en une. Les PATH modifiés ne sont propagés qu'au prochain login shell.

> ⚠️ **Important pour ce projet** : n'installez **pas** Node via le Microsoft Store sur Windows (le PATH est virtuel, certainsextensions ne le trouvent pas, et le projet refuse de démarrer). Préférez l'installeur `.msi`, `choco`, `scoop` ou `winget` comme ci‑dessus.

##### Pour macOS / Linux (rappel rapide)

- **macOS** : `brew install node` (Homebrew installe Node LTS + npm).
- **Linux (Debian/Ubuntu)** : `sudo apt install -y nodejs npm`, ou Nodesource (recommandé pour une version récente) :

    ```bash
    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
    sudo apt install -y nodejs
    ```

#### 1.3 Installer `yt-dlp` et `ffmpeg`

Ces deux binaires sont **indispensables au mode DJ** (extraction + conversion audio).

##### Windows

**Option recommandée — `winget`** (le plus simple, met à jour automatiquement) :

```powershell
winget install -e --id yt-dlp.yt-dlp
winget install -e --id Gyan.FFmpeg
```

**Option installeur manuel `yt-dlp`** :

1. Téléchargez `yt-dlp.exe` depuis la page **Windows (exe)**: <https://github.com/yt-dlp/yt-dlp/releases/latest> (ou la nightly : <https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest>).
2. Placez l'exécutable dans un dossier déjà dans votre `PATH` (le plus simple : `C:\Users\<vous>\bin\`) **ou** ajoutez son dossier au `PATH` utilisateur :
    - Panneau de configuration → Système → Paramètres système avancés → **Variables d'environnement** → variable `Path` (utilisateur) → **Modifier** → **Nouveau** → collez le chemin du dossier.
3. Ouvrez un **nouveau** PowerShell et vérifiez :

    ```powershell
    yt-dlp --version
    ```

    Vérifiez que la commande affiche la version installée.

**Option installeur manuel `ffmpeg`** :

1. Rendez‑vous sur la page **Windows builds**: <https://www.gyan.dev/ffmpeg/builds/> et téléchargez la build **release full** (`ffmpeg-release-essentials.zip` suffit pour ce projet).
2. Décompressez l'archive et copiez le contenu du dossier `bin/` (au minimum `ffmpeg.exe`, `ffprobe.exe`) dans le même dossier que `yt-dlp.exe` ci‑dessus.
3. Vérifiez :

    ```powershell
    ffmpeg -version
    ffprobe -version
    ```

##### macOS

```bash
brew install yt-dlp ffmpeg
```

Si `yt-dlp` est déjà installé, gardez-le. Si `yt-dlp --version` prend plusieurs secondes sur macOS, la version PyPI installée avec `pipx install 'yt-dlp[default]'` évite le déballage du binaire autonome à chaque appel. Vérifiez les deux sources avant de changer de version.


##### Linux (Debian/Ubuntu)

```bash
sudo apt update
sudo apt install -y ffmpeg
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
sudo chmod +x /usr/local/bin/yt-dlp
yt-dlp --version
```

#### 1.4 Installer les dépendances Node du projet

Une fois le dépôt cloné et Node installé :

```bash
cd yt-music-web-mixer
npm install
```

Cette commande télécharge `express` et `jsdom` (cf. `package.json`). Aucune compilation, aucun build : c'est du JavaScript pur.

> 🛡️ **Si `npm install` échoue derrière un proxy d'entreprise**, configurez npm :
> ```bash
> npm config set proxy http://proxy.entreprise:8080
> npm config set https-proxy http://proxy.entreprise:8080
> ```

#### 1.5 Vérification préalable (tout-en-un)

Avant d'aller plus loin, exécutez ce petit diagnostic. Il vérifie en une seule commande que **Git**, **Node.js**, **npm**, **`yt-dlp`**, **`ffmpeg`** et **`ffprobe`** sont tous présents et dans le bon ordre de version. Si une ligne est absente ou en erreur, revenez à la sous-rubrique concernée (1.1, 1.2 ou 1.3) — **n'allez pas à l'étape 2 sans avoir tout au vert**.

##### Windows (PowerShell)

```powershell
# À lancer dans un PowerShell OUVERT APRÈS les installations
# (sinon les nouveaux PATH ne sont pas visibles).

Write-Host "--- Outils système ---"
Write-Host ("git      : {0}" -f ((& git --version) 2>$null  -join ' '))
Write-Host ("node     : {0}" -f ((& node --version) 2>$null  -join ' '))
Write-Host ("npm      : {0}" -f ((& npm --version)  2>$null  -join ' '))
Write-Host ("yt-dlp   : {0}" -f ((& yt-dlp --version) 2>$null -join ' '))
Write-Host ("ffmpeg   : {0}" -f ((& ffmpeg -version) 2>$null  -join ' '))
Write-Host ("ffprobe  : {0}" -f ((& ffprobe -version) 2>$null -join ' '))

Write-Host ""
Write-Host "--- Dépendances Node (npm) ---"
if (Test-Path .\package.json) {
    Write-Host ("package.json : présent (Node {0} requis)" -f (node -p "require('./package.json').engines.node"))
} else {
    Write-Host "package.json : MANQUANT — êtes-vous dans le dossier yt-music-web-mixer ?"
}

Write-Host ""
Write-Host "--- Ports / connectivité ---"
Test-NetConnection -ComputerName 127.0.0.1 -Port 5400 -InformationLevel Quiet -WarningAction SilentlyContinue `
    | ForEach-Object { Write-Host ("port 5400 (libre={0})" -f $_) }
```

##### macOS / Linux (bash)

```bash
# À lancer dans un terminal OUVERT APRÈS les installations.

echo "--- Outils système ---"
printf 'git      : %s\n' "$(git --version 2>&1)"
printf 'node     : %s\n' "$(node --version 2>&1)"
printf 'npm      : %s\n' "$(npm --version 2>&1)"
printf 'yt-dlp   : %s\n' "$(yt-dlp --version 2>&1)"
printf 'ffmpeg   : %s\n' "$(ffmpeg -version 2>&1 | head -n1)"
printf 'ffprobe  : %s\n' "$(ffprobe -version 2>&1 | head -n1)"

echo
echo "--- Dépendances Node (npm) ---"
if [ -f package.json ]; then
  echo "package.json : présent (Node $(node -p "require('./package.json').engines.node") requis)"
else
  echo "package.json : MANQUANT — êtes-vous dans le dossier yt-music-web-mixer ?"
fi

echo
echo "--- Port 5400 (utilisé par le serveur Express) ---"
if command -v lsof >/dev/null 2>&1; then
  lsof -iTCP:5400 -sTCP:LISTEN 2>/dev/null && echo "⚠️  port 5400 déjà occupé" || echo "port 5400 : libre ✓"
elif command -v ss >/dev/null 2>&1; then
  ss -ltn 'sport = :5400' 2>/dev/null | tail -n +2 | grep -q . && echo "⚠️  port 5400 déjà occupé" || echo "port 5400 : libre ✓"
else
  echo "(installez 'lsof' ou 'ss' pour ce check)"
fi
```

##### Sorties attendues

Toutes les lignes doivent apparaître (pas de message d'erreur / `command not found` / `n'est pas reconnu`) :

| Outil      | Version attendue                              | Remarque |
|------------|-----------------------------------------------|----------|
| `git`      | `git version 2.x`                             | Quelconque ≥ 2.0 |
| `node`     | `v22.12.x` ou `v24.x` ou plus récent          | **Doit** être ≥ 22.12 (cf. `engines.node` du `package.json`) |
| `npm`      | `10.x` ou plus récent                         | Livré avec Node |
| `yt-dlp`   | `2026.08.x` ou plus récent                    | ⚠️ **Évitez `2026.07.04`** (cassé pour ce projet, client `ANDROID_VR` non‑replayable) |
| `ffmpeg`   | `ffmpeg version 4.x` à `7.x`                  | N'importe quelle build récente |
| `ffprobe`  | même version que `ffmpeg`                     | Doit accompagner `ffmpeg` |
| `port 5400`| `libre ✓`                                     | S'il est déjà occupé, l'étape 3 (`npm start`) refusera de démarrer |

##### Diagnostic rapide

- **`'git' n'est pas reconnu` (Windows)** : fermez tous les shells et rouvrez un PowerShell (PATH non propagé). Si ça persiste : `where.exe git` doit renvoyer un chemin ; sinon Git n'est pas installé → revenez à 1.1.
- **`'node' n'est pas reconnu`** : même réflexe, rouvrir un shell. Sinon Node n'a pas été ajouté au PATH lors de l'install `.msi` → réinstallez en cochant « Add to PATH ».
- **Ancienne version cassée (`2026.07.04`)** : mettez yt-dlp à jour et vérifiez une extraction DJ YouTube hors cache.
- **`'ffmpeg'/'ffprobe' non trouvé`** : le dossier contenant les `.exe` n'est pas dans le `PATH` → voyez Variables d'environnement, point 1.3.
- **`port 5400 : déjà occupé`** : un autre serveur tourne dessus (ou un `npm start` oublié). Sur Windows : `netstat -ano | findstr :5400` puis `taskkill /PID <pid> /F`. Sur macOS/Linux : `lsof -iTCP:5400 -sTCP:LISTEN` puis `kill <pid>`.

> ✅ Si tout est au vert, vous pouvez passer à l'[étape 2 « Ouvrir l'application »](#2-ouvrir-lapplication) ou, mieux, directement à l'[étape 3 « Démarrer le serveur Express local »](#3-recommande-demarrer-le-serveur-express-local) pour le mode DJ complet.

### 2. Ouvrir l'application

Double-cliquez sur `index.html` pour l'ouvrir en `file://`. Les lecteurs YouTube fonctionnent dans ce mode.

### 3. (Recommandé) Démarrer le serveur Express local

Le serveur Express est la manière recommandée d'utiliser l'application. Il écoute sur `0.0.0.0` (accessible depuis le réseau local), refuse toute requête dont l'adresse source n'est pas privée, sert une liste blanche d'assets et protège les routes d'extraction par un jeton de session en mémoire. Installez Node.js 22.12+ ou 24 LTS, `yt-dlp` et `ffmpeg`, puis lancez :

```bash
npm install
npm start
```

Ouvrez ensuite <http://127.0.0.1:5400>. Sans `yt-dlp` ou `ffmpeg`, le mode `auto` démarre proprement en IFrame, sans lancer d'extraction audio. L'import de fichiers locaux reste disponible et active automatiquement le moteur Web Audio.

**Identification de MP3 locaux (optionnelle)** : Shazam fonctionne sans clé. Pour activer le repli AcoustID si Shazam ne trouve rien, installez Chromaprint (`brew install chromaprint` sur macOS), inscrivez une application gratuite pour un usage non commercial sur <https://acoustid.org/new-application>, puis collez sa clé d’application dans Paramètres → Repli AcoustID. La clé personnelle se trouve sur <https://acoustid.org/api-key>; elle est facultative jusqu’au 31 décembre 2026 et requise à partir du 1er janvier 2027. AcoustID reçoit seulement l’empreinte et la durée, jamais le MP3. L’inscription de l’application n’est pas nécessaire pour Shazam.

L’identification ne se lance qu’à la demande. Les signatures Shazam et Chromaprint sont calculées sur la machine; le fichier audio reste local.

> Par défaut, le serveur utilise le même `yt-dlp` pour la recherche SoundCloud, les métadonnées et l’extraction DJ des deux sources. Les scripts de lancement préfèrent la version pipx si elle est présente ; sinon, le serveur utilise le `PATH`. Dans tous les cas, `YTDLP_BIN` permet de choisir un exécutable précis, sans modifier le `PATH` : `YTDLP_BIN="$HOME/.local/bin/yt-dlp" npm start` (exemple pipx sur macOS/Linux). Le serveur vérifie cette commande au démarrage. Le premier chargement DJ télécharge et convertit l’audio avec ffmpeg ; les suivants réutilisent le MP3 en cache. Voir les §1.1 et §24 du [plan](piped-enhancement-tasks-list.md).


Pour la recherche uniquement, un serveur statique reste possible. L'appel `fetch()` vers l'API YouTube Data peut être bloqué en `file://` (notamment sur Chrome) :

**Option A — Python (intégré)**

```bash
python3 -m http.server 8000
```

**Option B — Node.js (via npx)**

```bash
npx serve -p 8000
```

Puis ouvrez <http://localhost:8000> dans votre navigateur.

**Option C — Script de lancement en un clic**

Démarrez le serveur et ouvrez le navigateur en une seule commande :

- macOS / Linux / WSL : `./start.sh`
- Windows : double-cliquez sur `start.bat` (ou lancez-le dans un terminal)

Les scripts démarrent le serveur Express local et ouvrent automatiquement <http://127.0.0.1:5400> ; la bannière affiche aussi l'URL réseau à ouvrir depuis un téléphone du même réseau.

### 4. Créer et configurer une clé API YouTube Data (optionnel)

La recherche par mot-clé fonctionne **même sans clé** grâce à l'API publique Piped. Une clé API YouTube Data reste **optionnelle** : elle offre des résultats plus pertinents pour la musique, la pagination officielle, et évite la dépendance aux instances Piped (parfois lentes ou indisponibles). Sa création est gratuite et ne demande aucune connaissance en programmation ; Google applique toutefois un quota quotidien d'utilisation.

1. Ouvrez la [Google Cloud Console](https://console.cloud.google.com/) et connectez-vous avec votre compte Google.
2. Créez un projet : cliquez sur le sélecteur de projet en haut de la page → **Nouveau projet** → donnez-lui un nom, par exemple `YT Music Mixer` → **Créer**. Si un projet est déjà sélectionné, vous pouvez aussi l'utiliser.
3. Dans le menu de gauche, ouvrez **API et services** → **Bibliothèque**. Recherchez **YouTube Data API v3**, ouvrez le résultat, puis cliquez sur **Activer**.
4. Ouvrez **API et services** → **Identifiants** → **Créer des identifiants** → **Clé API**. Google affiche alors une nouvelle clé : cliquez sur l'icône de copie.
5. Revenez dans le mixer, ouvrez ⚙️ **Paramètres**, collez la clé puis enregistrez-la. Vous pouvez maintenant rechercher un morceau/artiste par son nom dans les deux voies.

La clé est enregistrée uniquement dans ce navigateur (`localStorage`) et n'est envoyée qu'à Google lors d'une recherche. Ne la partagez pas et ne la publiez jamais dans un dépôt public.

#### Recommandé : restreindre la clé

Dans la Google Cloud Console, ouvrez **API et services** → **Identifiants**, sélectionnez la clé créée, puis choisissez **Restreindre la clé** :

- Sous **Restrictions relatives aux API**, choisissez de restreindre la clé et n'autorisez que **YouTube Data API v3**.
- Si vous hébergez l'application sur un site web, sous **Restrictions liées aux applications**, choisissez **Sites Web** et ajoutez l'adresse de ce site.
- Pour une utilisation locale, ajoutez `http://127.0.0.1:5400/*` si vous utilisez le script de lancement fourni ou le serveur Express. Ajoutez l'adresse et le port exacts que vous utilisez : une restriction ne contenant pas l'adresse ouverte dans le navigateur empêchera la recherche de fonctionner.

> Sans clé, l'app fonctionne entièrement : la recherche par mot-clé utilise automatiquement l'API publique Piped (pas de quota Google), et vous pouvez aussi coller une URL YouTube (`youtu.be/...`, `watch?v=...`) ou un ID vidéo brut. Le rate limiting de l'API officielle (quota dépassé / 429) est aussi géré proprement — le panneau affiche un avertissement plutôt qu'une erreur, et vous pouvez basculer sur la saisie URL/ID.
>
> ⚠️ **Fiabilité de Piped** : les instances publiques Piped peuvent être lentes ou indisponibles (elles changent souvent). L'app en essaie plusieurs en cascade, mais si toutes échouent, la recherche ne renvoie rien. Dans ce cas, utilisez une clé API YouTube Data ou collez une URL/ID directement.

#### En cas de problème

- **« Clé API invalide » / 400 :** copiez à nouveau la clé entière, puis vérifiez que **YouTube Data API v3** est activée dans le même projet Google Cloud que cette clé.
- **La recherche échoue après avoir restreint la clé :** vérifiez l'adresse de site Web autorisée. Elle doit correspondre exactement à celle affichée dans le navigateur, y compris `http`/`https` et le port.
- **Quota dépassé / 403 / 429 :** le quota quotidien du projet Google est atteint. Attendez sa réinitialisation, utilisez un autre projet/une autre clé, ou saisissez une URL/ID YouTube.
- **La recherche échoue en ouvrant directement `index.html` :** démarrez le serveur local décrit à l'étape 2, puis utilisez `http://localhost:8000`. Certains navigateurs bloquent les requêtes API depuis les pages `file://`.
- **Piped ne renvoie rien (sans clé API) :** les instances publiques Piped peuvent être toutes indisponibles. Configurez une clé API YouTube Data (étape 3) ou collez directement une URL/ID vidéo.

---

## 🗂️ Architecture

```
yt-music-web-mixer/
├── CLAUDE.md            # Guide des agents (cahier des charges)
├── README.md            # ce fichier
├── index.html           # structure : header, zone A | B, barre de mixage
├── server/
│   ├── server.js        # factory Express + démarrage réseau local, routes et extraction
│   ├── routes/identify.js # API protégée d’identification et d’écriture ID3 locale
│   ├── music-recognition.js # signature Shazam locale, métadonnées et pochette sans clé
│   ├── task-queue.js    # file d’extraction bornée
│   └── cache-manager.js # quota et éviction du cache audio
├── css/
│   └── styles.css       # layout grille 2 colonnes + barre fixe + contrôles DJ
└── js/
    ├── config.js        # constantes, clé API et limites lecteur
    ├── local-api.js     # session locale et fetch API authentifié
    ├── id3.js           # parser ID3v2.3/v2.4 partagé
    ├── youtube.js       # wrapper YouTube IFrame API (fallback IFrame)
    ├── piped-streams.js # backend local prioritaire, fallback flux Piped, cache et refresh
    ├── local-load.js    # import de fichiers audio/vidéo locaux (bouton "Load local")
    ├── local-save.js    # téléchargement du MP3 en cache, en DJ et YouTube
    ├── identify-song.js # popup d’identification locale, fiche technique, écriture des tags
    ├── audio-info.js    # en-tête technique d’un fichier local (codec, débit, échantillonnage, tags)
    ├── mp3-filename.js  # nom de fichier partagé entre navigateur et serveur
    ├── audio-player.js  # lecteur audio du mode DJ (autoplay sûr, play/pause optimiste)
    ├── audio-engine.js  # graphe Web Audio : source, EQ, filtre, gain, analyseur et pitch
    ├── visualizer.js    # canvas spectre/waveform via AnalyserNode
    ├── bpm-detector.js  # détection BPM temps réel (spectral flux + histogramme, BPM provisoire puis verrouillage, états idle/detecting/estimating/locked)
    ├── deck-controls.js # boutons de transport par voie (play/pause optimiste)
    ├── search.js        # recherche YouTube Data API + Piped (sans clé) + affichage résultats
    ├── mixer.js         # crossfade (GainNode en mode DJ, volume en mode IFrame)
    ├── queue-panel.js   # popup ♫ Playlist : rendu, cues, export/import JSON, mix
    ├── folder-library.js # dossier de MP3 : choix, scan, résolution chemin → File, playlist.json
    ├── playlist-mix.js  # mix autonome A↔B : snapshot, preload, fondus enchaînés
    ├── track-silence.js  # mesure du silence de tête et de la fin réelle (FFT) pour l'enchaînement
    ├── playlist-covers.js # pochettes ID3 des lignes locales, à la demande (une lecture par chemin)
    └── app.js           # bootstrap, câblage événements, modes et état global
```

**Stack** : frontend HTML + CSS + JS vanilla, avec un serveur local Node/Express optionnel. Aucun bundler ni framework frontend. `file://` convient au lecteur IFrame de base ; `http://127.0.0.1:5400` est recommandé pour la recherche, l'extraction locale et le mode DJ.

---

## 📐 Structure Programme

![Structure Programme](program-structure.jpeg)

---

## 🎛️ Utilisation

1. Démarrez le serveur Express pour l'expérience complète, puis dans la **voie A**, recherchez ou collez un morceau → sélectionnez-le → il se charge dans le lecteur A (le son est activé automatiquement).
2. Faites de même pour la **voie B**.
3. (Optionnel) Basculez **🔇 / 🔊** sur une voie pour muter/démuter individuellement.
4. Lancez la lecture (**▶️ Play both**), ou utilisez le bouton lecture/pause de chaque voie.
5. Bougez le **crossfader** pour passer progressivement de A à B. En mode DJ, il utilise les gains Web Audio ; en mode IFrame, il contrôle le volume des lecteurs.
6. Ajustez le **volume master** si besoin.
7. **Mode DJ uniquement** : réglez l'**EQ** (Low/Mid/High), le **filtre DJ**, le slider **pitch/tempo** de chaque voie, et surveillez le badge **BPM** (rouge pendant l'acquisition, **orange** dès qu'un BPM provisoire s'affiche, **vert** quand verrouillé). Le bouton **RAZ** (↺) sous la valeur BPM relance le calcul à tout moment. Les boutons **RAZ** à côté des sliders verticaux DJ réinitialisent chaque slider à la valeur neutre. Appuyez sur **SYNC** pour matcher le tempo de la voie B sur la voie A.
8. Optionnel : **Sync B → A** pour aligner B sur la position de A.
8bis. **Voice-Over micro (🎤)** : dans la barre de mixage, cliquez sur le bouton micro à gauche pour démarrer la capture (le navigateur demandera l'autorisation une fois). Le slider qui apparaît à sa droite dose la balance musique ↔ micro : à 0 vous n'entendez que la musique, à 100 vous n'entendez que votre voix, au milieu la musique ducke automatiquement. Un sélecteur d'effet (🎙️ Off / 🎵 Pitch / 📻 Radio / 🤖 Robot) apparaît à droite du slider : choisissez **Pitch** pour épaissir ou éclaircir votre voix (-12..+12 demi-tons via le slider dédié), **Radio** pour un effet talk-WEB saturé (intensité via le slider 0-100%), ou **Robot** pour combiner les deux. Les deux sliders de paramètres n'apparaissent que lorsqu'ils sont pertinents pour le mode choisi. Désactivé en mode IFrame.
8ter. **Playlist** : ouvrez **♫ Playlist** dans l'en-tête (ou la barre de voie). **+ ajout** ouvre le choix des cues : sur ordinateur, un morceau distant peut être envoyé aux autres fenêtres et il est aussi ajouté à la playlist ; dans l'app Android, il est ajouté directement à la file locale, conservée entre redémarrages dans `localStorage`, sans messagerie inter-fenêtres. Une nouvelle playlist créée depuis un dossier coche toutes ses entrées par défaut. Un fichier local est ajouté directement, avec son handle enregistré par le navigateur pour pouvoir le relire. Cliquez la tête de liste pour charger l'entrée en pause au cue. **⬇ Save** / **⬆ Load** échangent la setlist en JSON (les fichiers `version: 1` restent lisibles et sont réenregistrés en `version: 2`). **📁 Depuis dossier** rouvre le sélecteur à chaque clic et reconstruit la playlist récursivement à partir des fichiers audio présents ; l'ancien `playlist.json` est ignoré puis mis à jour lorsque l'écriture est permise. Sur Android, le SAF s'ouvre au dernier dossier choisi. Le repli Firefox/Safari `webkitdirectory`, en lecture seule, ne peut pas écrire le JSON. **▶ Lancer le mix** joue ensuite toute la playlist en alternant A et B avec un fondu ; **■ Arrêter le mix** l'interrompt. En mode IFrame/SoundCloud, le mix bascule d'abord les deux voies en DJ.
9. **Séquenceur (optionnel)** : ouvrez `http://127.0.0.1:5400/sequencer` (ou cliquez 🥁 dans l'en-tête). Cliquez sur n'importe quel pas de la grille 9×16 pour le toggler (orange = actif, bleu = playhead), puis **▶️ Play** pour jouer en boucle au BPM choisi. Chaque piste a ses propres contrôles **Volume / Mute / Solo** à gauche. **🗑 Clear** efface la grille, **🎲 Randomize** génère un pattern musical, **🎵 Presets** pour Rock 4/4 / House / Trap / Funk / Reggae, ou **Rythmes** pour les 20 patterns Musicca. La pédale charleston ne sert qu'à basculer l'état open/closed (aucun son parasite) — le son est produit uniquement quand vous frappez la cymbale.

   **Piste audio :** sous la grille, cliquez sur **Charger** ou déposez un MP3 ou un autre fichier audio lisible par le navigateur (20 Mio maximum). Faites glisser les marqueurs de début et de fin sur la forme d’onde pour choisir le passage. Désactivez **Boucler** pour le jouer une seule fois. Les commandes **Play/Pause** et **Stop** pilotent à la fois la batterie et la piste audio. Stop revient au marqueur de début. Le fichier reste dans le navigateur jusqu’au rechargement et joue à sa vitesse d’origine, sans calage automatique sur le BPM.

---

## ⚠️ Limites connues

- **Limites du mode IFrame.** L'API IFrame YouTube ne donne pas accès au flux audio (cross-origin, pas de CORS). Le mixage se fait **uniquement par contrôle du volume** (`setVolume`) ; l'EQ, les filtres et le tempo sync automatique sont indisponibles.
- **Le mode DJ nécessite le backend local ou un fallback Piped utilisable.** Le serveur Express utilise `yt-dlp` et relaie l'audio en same-origin via `/api/audio/:id`. Si `yt-dlp` est absent ou l'extraction échoue, le lecteur essaie les flux audio Piped ; si cela échoue aussi, il retombe en mode IFrame.
- **Le mode DJ est audio-only.** Le chemin extraction/DSP n'affiche pas la vidéo YouTube ; utilisez le mode IFrame si la vidéo est nécessaire.
- **Lourdeur de la double lecture.** La lecture simultanée de 2 voies peut être lourde (CPU, RAM, réseau). Recommandations :
  - Fermez les autres onglets lourds.
  - Sur machine modeste, préférez une seule voie à la fois.
  - Si la lecture saccade, réduisez la qualité côté YouTube (non contrôlable par l'app).
- **Quotas API YouTube Data.** 10 000 unités/jour par défaut, une recherche = 100 unités. Au-delà, la recherche officielle est bloquée jusqu'au lendemain. Le **mode de recherche Piped** sans clé n'utilise pas ce quota Google, mais les instances Piped publiques peuvent être indisponibles.
- **Sync continu imparfait.** Un écart résiduel de 200–500ms est normal (le seek + buffering crée une micro-coupure). Pas de sync *frame-accurate* possible sur YouTube.
- **Détection BPM approximative** (±2–3 BPM). Les transitions, builds et breaks peuvent tromper le détecteur. Un **BPM provisoire** (orange) s'affiche dès ~2-3 s pour ne pas laisser le compteur vide, puis l'histogramme affine en arrière-plan jusqu'au verrouillage (vert). La valeur verrouillée n'est rafraîchie qu'en cas de vrai changement (>3%) pour éviter le clignotement. Le bouton **RAZ** (↺) relance le calcul à la demande.
- **Les contrôles DJ sont propres au mode Piped/DSP.** L'EQ, le filtre, le pitch, le BPM et les visualiseurs nécessitent le backend local (ou un fallback Piped utilisable en CORS). Ils sont masqués en mode IFrame.
- **Persistance limitée.** En navigation privée ou après vidage du cache, les données `localStorage` sont perdues.
- **MP3 locaux d'une playlist.** Chaque clic sur **📁 Depuis dossier** rouvre le sélecteur, puis rescane le dossier et ses sous-dossiers sans plafond ; l'ancien `playlist.json` est ignoré et remplacé par le scan lorsque l'écriture est permise. Android rouvre le SAF au dernier chemin choisi. Sur Firefox/Safari, `<input webkitdirectory>` reste un repli en lecture seule et ne peut pas écrire le JSON (l'interface le signale).
- **Mix automatique : fondu temporel, pas beatmatché.** Le fondu démarre à « fin **audible** du morceau − durée du fondu » (`cueEndAt` s'il est défini) : la fin audible est mesurée sur le spectre, et le silence de tête est sauté. Il ne cale pas les beats, et la mesure vise à supprimer les blancs, pas à atteindre une précision d'horloge — perdre jusqu'à une seconde de musique par transition est assumé. Une entrée illisible est sautée sans interrompre le mix, et la ligne d'état affiche le nombre d'entrées ignorées.
- **Autoplay.** Les lecteurs démarrent en `muted` au chargement de la page. Le son est activé automatiquement lors de la sélection d'un nouveau morceau (le clic de sélection compte comme geste utilisateur). En mode DJ, la lecture démarre aussi automatiquement une fois le flux audio prêt ; le premier clic play/pause sur une voie met à jour le bouton immédiatement (optimiste) et est confirmé/corrigé par l'état du lecteur.

---

## 📜 Licence

Projet personnel/éducatif. À utiliser dans le respect des conditions d'utilisation de YouTube.

---

## 🤖 Comment ce projet a été réalisé

Ce projet a été développé grâce à une collaboration entre plusieurs agents de codage et modèles d'IA, sous la direction de l'auteur :

- **[Zed](https://zed.dev)** — l'agent de codage intégré à l'éditeur Zed
- **[claude-code](https://www.npmjs.com/package/@anthropic-ai/claude-code)** — l'assistant de codage en ligne de commande d'Anthropic
- **[wrapper-scionos](https://www.npmjs.com/package/wrapper-scionos)** — un wrapper utilisé pour orchestrer les appels aux différents agents et modèles

Les modèles qui ont alimenté ces agents :

- **GLM-5.2** (Zhipu AI)
- **Kimi-K3** (Moonshot AI)
- **MiniMax M3** (MiniMax)

Tous les agents et modèles ont été pilotés et coordonnés par l'auteur, qui a défini l'architecture, révisé les résultats et assemblé le code final.

---

## 🙏 Remerciements

Merci à **[RouterLab.ch](https://routerlab.ch/)** pour l'accès aux différents modèles utilisés dans ce projet.

## 🔐 Sécurité, limites et maintenance

- Le serveur écoute sur `0.0.0.0` pour le réseau local, mais refuse en 403 toute requête dont l'adresse source n'est pas privée (loopback, `10/8`, `172.16/12`, `192.168/16`, lien-local, ULA IPv6).
- Les routes d’extraction exigent un jeton de session same-origin conservé uniquement en mémoire.
- Les cookies navigateur sont désactivés par défaut. Pour un usage volontaire : `YTDLP_COOKIES_BROWSER=chrome` (ou autre navigateur supporté).
- Le cache audio est limité par défaut à **2 Go ou 100 pistes**, avec éviction LRU.
- Deux extractions maximum sont exécutées en parallèle et la file d’attente est bornée.
- Les fichiers locaux n'ont **aucune limite de durée** : un album de 40 minutes ou un live de plusieurs heures se chargent comme une piste de 3 minutes. Le backend DJ local ne refuse que les flux distants (live, durée inconnue) au-delà de sa limite d'extraction, réglable dans Paramètres → Serveur (4 heures par défaut).
- Le scratch PCM complet est réservé aux pistes de **10 minutes maximum**.
- Le premier lancement utilise des decks vides. La démo est disponible avec `?demo=1`.

### Vérification

```bash
npm ci
npm run check:syntax
npm test
npm audit --omit=dev
# Tests dépendant des instances publiques, explicitement opt-in :
npm run test:network
```
