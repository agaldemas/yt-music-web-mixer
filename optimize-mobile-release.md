# Plan — optimiser la release Android pour les performances

Statut : plan d’exécution uniquement. Aucun code, configuration Gradle ni APK n’est modifié par ce document.

État au 2026-12-28 : les mesures, la signature et les décisions sont consignées dans
`docs/mobile-architecture.md` §11 (référence + release, Pixel 9 / API 37). Fait et vérifié : clé
Release hors dépôt (`apksigner` → `CN=YT Music Web Mixer`), encodage LAME `-q:a 0` adopté (qualité
et vitesse mesurées), R8, `defer` sur les scripts, préchauffage Python et `MobileFolderStore`
paresseux mesurés puis écartés. Le seul chantier encore ouvert du plan — recouvrir
téléchargement et conversion — a été livré le 2026-12-28 (ffmpeg alimenté en flux pendant que
`yt-dlp` écrit, gain mesuré et repli sûr détaillés dans `docs/mobile-architecture.md` §11).

## Objectif

Livrer une vraie release Android signée, stable et plus réactive. La priorité est l’expérience à l’exécution : temps de démarrage, moment où le mixer est utilisable, délai avant audio, fluidité, mémoire et lecture en arrière-plan. La taille de l’APK sera mesurée et rapportée, mais n’est pas un objectif prioritaire ni un critère bloquant. Aucun seuil de 30 MiB n’est visé; il ne s’appliquerait que si un store précis l’exigeait plus tard.

L’APK Release actuellement livré pèse 146 341 096 octets. Le build désactive la minification (`mobile/android/app/build.gradle:65,107-113`); l’app charge un WebView local (`mobile/App.tsx:25,329-346`), servi par le serveur Kotlin (`mobile/android/app/src/main/java/com/ytmusicmixer/app/LocalServer.kt:74-81,134`). L’extraction et la conversion audio passent par `AudioCache` (`mobile/android/app/src/main/java/com/ytmusicmixer/app/AudioCache.kt:68,93-118,324-333`).

Décisions par défaut :
- Conserver toutes les fonctions mobiles : YouTube/DJ, SoundCloud, fichiers locaux, lecture en arrière-plan et séquenceur.
- Mesurer le comportement Release avant toute optimisation; ne pas appliquer des changements « au cas où ».
- Distinguer démarrage à froid, démarrage à chaud, lecture déjà en cache et première extraction réseau. Ne pas comparer des essais réseau différents comme s’ils étaient équivalents.
- Un AAB ou des APK par ABI restent des options de distribution, pas un objectif de performance en soi. Garder un APK universel tant que les autres formats ne sont pas validés.
- Remplacer la signature `debug.keystore` par une clé Release protégée, hors du dépôt.

## Phase 0 — établir une référence de performance reproductible

Références : `mobile/android/app/build.gradle:103-113`; `mobile/App.tsx:25,329-346`; `mobile/android/app/src/main/java/com/ytmusicmixer/app/MainActivity.kt:24-65`; `LocalServer.kt:74-81,134`; `AudioCache.kt:68,93-118,324-333`.

| ID | Tâche | Mesures | Verrou de sortie |
|---|---|---|---|
| T0.1 | Construire et installer l’APK Release actuel comme référence, sans modifier ses options. | `cd mobile/android && ./gradlew :app:assembleRelease --console=plain`; `apksigner verify --print-certs`; conserver l’APK et relever sa taille. | La même version Release peut être réinstallée pour les comparaisons; aucun changement d’application entre essais. |
| T0.2 | Mesurer le démarrage à froid et à chaud sur API 37, appareil/AVD et réglages constants. | 10 essais par condition; `adb shell am force-stop`; `adb shell am start -W -n com.ytmusicmixer.app/com.ytmusicmixer.app.MainActivity`; relever `TotalTime`, l’instant où le serveur répond `/api/health`, `onLoadEnd` et le premier marqueur « mixer utilisable ». Rapporter chaque mesure et la médiane. | Séparer démarrage Android, démarrage du serveur, chargement du document et initialisation de l’interface; ajouter un marqueur temporaire si ces étapes ne sont pas mesurables. |
| T0.3 | Mesurer la fluidité et la mémoire à l’ouverture, pendant navigation/playlist/séquenceur et en double lecture. | `adb shell dumpsys gfxinfo com.ytmusicmixer.app framestats`; `adb shell dumpsys meminfo com.ytmusicmixer.app`; trace Android Studio/Perfetto si nécessaire. | Enregistrer les mêmes scénarios, durée et appareil pour la référence et les essais après changement. |
| T0.4 | Mesurer les chemins audio séparément. | Départ vers un MP3 local; lecture d’une piste déjà en cache; première extraction/conversion avec ID et réseau constants; lecture en arrière-plan. Relever délai jusqu’au premier son, CPU, mémoire et erreurs. | Résultats « local », « cache chaud » et « extraction froide » séparés; noter les limites de reproductibilité réseau. |
| T0.5 | Établir les critères de non-régression à partir des mesures réelles. | Comparer médiane et dispersion de chaque scénario à la référence. | Fixer les seuils par métrique avant d’appliquer des optimisations; pas de cible arbitraire de taille APK. |

## Phase 1 — profiler le démarrage WebView et le serveur embarqué

Références : la WebView charge `START_URL` et expose `onLoadEnd` (`mobile/App.tsx:25,329-346`); `MainActivity` démarre/arrête `LocalServer` (`MainActivity.kt:24-65`); le serveur logue chaque requête et sert les assets (`LocalServer.kt:74-81,134`); les scripts web sont chargés séquentiellement (`index.html:700-730`).

| ID | Tâche | Fichiers/zone | Validation et verrou de sortie |
|---|---|---|---|
| T1.1 | Tracer le chemin complet « lancement → serveur prêt → index → scripts essentiels → mixer utilisable » et repérer l’étape dominante. | `MainActivity.kt`, `LocalServer.kt`, `mobile/App.tsx`, `index.html`, `js/app.js` | Traces horodatées corrélables; ne modifier le chargement qu’après avoir trouvé un coût dominant. |
| T1.2 | Vérifier le coût des logs `LocalServer` par requête en Release. | `LocalServer.kt:74-81` | Comparer démarrage/chargement avec et sans logs détaillés; s’ils coûtent réellement, les garder en Debug et les désactiver en Release. Ne pas retirer les diagnostics nécessaires aux tests. |
| T1.3 | Si le chargement séquentiel bloque le premier affichage, proposer un chargement différé des seuls modules non critiques, en préservant l’ordre des dépendances globales. | `index.html:700-730`; tests web `tests/` | Comparer le marqueur « mixer utilisable »; vérifier recherche, lecture, playlist, identification, DJ et séquenceur. Toute modification web déclenche la suite web complète. |
| T1.4 | Vérifier l’initialisation de la WebView et les appels natifs du hook de cycle de vie, sans ajouter de polling coûteux. | `mobile/App.tsx:46-190,216-346` | Mesurer CPU et jank au repos; conserver les événements nécessaires au bouton Retour et à la lecture en arrière-plan. |

Verrou de phase : l’étape dominante est identifiée et toute modification réduit le temps jusqu’au mixer utilisable sans augmenter le temps de lancement, le CPU au repos ou les erreurs d’initialisation.

## Phase 2 — profiler et améliorer le chemin audio

Références : initialisation Python (`AudioCache.kt:68,154-168`), verrou/cache et séquence download→convert (`AudioCache.kt:93-119`), encodage FFmpeg (`AudioCache.kt:324-333`), route audio locale (`LocalServer.kt:301`).

| ID | Tâche | Fichiers/zone | Validation et verrou de sortie |
|---|---|---|---|
| T2.1 | Décomposer le délai audio en initialisation Python, extraction, téléchargement, conversion, ouverture du fichier et première lecture. | `AudioCache.kt`, `LocalServer.kt:301` | Mesurer la même piste froide puis chaude; horodater les étapes avec une horloge monotone et des logs Debug seulement. |
| T2.2 | Vérifier que le travail coûteux ne bloque ni l’interface WebView ni les requêtes du serveur; corriger l’ordonnancement uniquement si le profil montre contention. | `AudioCache.kt:93-119`; appels dans `LocalServer.kt` | Test de lecture pendant téléchargement/conversion et double deck; aucun gel de l’UI, aucune extraction concurrente du même ID. |
| T2.3 | Évaluer le préchauffage Python et la préparation anticipée d’une piste, en mesurant aussi leur coût mémoire/CPU au lancement. | `AudioCache.kt:68,154-168`; `LocalServer.kt` routes prepare/progress | Comparer temps au premier son, démarrage à froid, consommation au repos et arrière-plan; ne garder le préchauffage que s’il améliore le parcours sans pénaliser les autres. |
| T2.4 | Vérifier FFmpeg sur les formats effectivement utilisés et mesurer si un réglage ou build plus léger accélère réellement la conversion. | `AudioCache.kt:324-333`; dépendances `mobile/android/app/build.gradle:117-135` | Comparer les durées et les résultats audio; ne pas remplacer FFmpegKit ni retirer de codec uniquement pour réduire l’APK. |
| T2.5 | Rejouer le scénario de lecture prolongée, double deck, reprise d’arrière-plan et cache plein/éviction. | `LocalServer.kt:301`, `AudioCache.kt:93-149`, `PlaybackService.kt` | Pas de micro-coupure, fuite mémoire, arrêt du serveur ou détérioration de la lecture par rapport à la référence. |

Verrou de phase : amélioration reproductible d’un délai audio ou d’un problème CPU/mémoire ciblé, sans régression de la lecture locale, réseau, cache ou arrière-plan.

## Phase 3 — régler la configuration Release sans confondre taille et performance

Références : `enableProguardInReleaseBuilds = false` (`mobile/android/app/build.gradle:65`); configuration Release et signing (`build.gradle:95-113`); dépendances Android (`build.gradle:117-141`); synchronisation des assets web (`build.gradle:144-151`).

| ID | Tâche | Fichiers/zone | Validation et verrou de sortie |
|---|---|---|---|
| T3.1 | Activer R8/minification dans Release dans un changement isolé; activer l’élagage des ressources Android uniquement si utile. Garder Debug inchangé. | `mobile/android/app/build.gradle:65,103-113`; règles ciblées dans `proguard-rules.pro` seulement si nécessaires | Refaire T0.2-T0.4; vérifier réflexion/JNI, démarrage, lecture, FFmpeg, Chaquopy et instrumentation. Revenir en arrière si le gain est seulement de taille ou si les temps se dégradent. |
| T3.2 | Configurer une signature Release dédiée, protégée hors dépôt/CI logs. | `mobile/android/app/build.gradle:95-112` | `apksigner verify --print-certs`; réinstallation de mise à jour avec la même clé; aucune clé de debug dans l’artefact final. |
| T3.3 | Ne tester les splits ABI/AAB qu’en option pour réduire téléchargement/installation, sans en faire un objectif de fluidité. | `mobile/android/app/build.gradle:80-91,117-135` | Comparer taille distribuée et taille installée; vérifier l’ABI de chaque bibliothèque; ne retenir que les formats réellement acceptés par le canal choisi. Garder l’APK universel de repli. |
| T3.4 | Mesurer la taille comme donnée secondaire et retirer seulement les fichiers runtime prouvés inutilisés. | `mobile/scripts/sync-web-assets.sh:12-37`; `index.html:16`; `js/sequencer-samples.js:17-38` | Les assets du séquenceur restent présents dans la version complète; tester le mixer, le séquenceur et les samples après toute allowlist. |

Verrou de phase : Release standalone, signée et sans régression; une baisse de taille seule ne justifie pas une modification qui dégrade les performances ou retire une fonction.

## Phase 4 — matrice finale, livraison et retour arrière

Références : tests mobiles `mobile/package.json:11-12`; synchronisation web exécutée avant `preBuild` (`mobile/android/app/build.gradle:144-151`); tests de serveur `mobile/android/app/src/androidTest/`.

| ID | Tâche | Validation | Verrou de sortie |
|---|---|---|---|
| T4.1 | Rejouer les tests après les modifications natives et web. | `cd mobile && npm test -- --runInBand`; `cd mobile && npm run test:android` avec émulateur; si le web change : `npm run check:syntax && npm run i18n:check && npm test` à la racine. | Toutes les suites passent; les tests couvrent les fonctions conservées. |
| T4.2 | Construire la Release depuis un arbre propre et l’installer sur API 37. | `cd mobile/android && ./gradlew :app:assembleRelease --console=plain`; `adb install -r`; `adb shell am start -W -n com.ytmusicmixer.app/com.ytmusicmixer.app.MainActivity` | L’app démarre sans Metro, le serveur local répond `/api/health`, les assets web sont chargés et les parcours audio passent. |
| T4.3 | Refaire la matrice de performance exactement comme en T0. | Répéter les essais lancement, interface, audio local/cache/cold, double deck, arrière-plan; `dumpsys gfxinfo` et `dumpsys meminfo`. | Présenter baseline contre Release optimisée, métrique par métrique; aucun résultat « plus rapide » sans mesure comparable. |
| T4.4 | Livrer et identifier l’artefact testé. | `apksigner verify --print-certs`; `shasum -a 256`; taille APK/AAB relevée | Copier l’APK Release dans `mobile/app-yt-mixer.apk`, vérifier que la copie correspond au build testé et conserver l’artefact antérieur comme repli. |

## Critères de réussite

- Démarrage à froid et chaud, apparition du mixer et premier son mesurés sur le même appareil et les mêmes scénarios avant/après.
- Pas de régression de fluidité, mémoire, double lecture ou lecture en arrière-plan; les gains annoncés sont appuyés par des mesures répétées.
- Les chemins local, cache chaud et extraction froide sont rapportés séparément.
- Toutes les fonctions actuelles restent présentes, sauf décision produit explicite.
- La taille est publiée comme métrique secondaire, sans plafond de 30 MiB ni objectif IzzyOnDroid présumé.
- La release est signée avec une clé dédiée et son APK livré est celui qui a été testé.

## Hors périmètre

- Ne pas modifier les fonctions média ou supprimer les codecs, samples et routes dans le seul but de réduire l’APK.
- Ne pas toucher au serveur desktop (`server/`) pour améliorer les temps d’exécution mobile; le client utilise le serveur Kotlin embarqué.
- Ne pas activer des optimisations non mesurées ni affaiblir les tests pour obtenir un chiffre de taille plus faible.

## Retour arrière

Intégrer chaque optimisation séparément. Si une règle R8, une modification d’ordre de scripts, une préparation anticipée ou un changement de packaging régresse un scénario, revenir au dernier changement validé et conserver l’APK Release testé précédent. Ne pas accepter une taille moindre au prix d’une lecture moins fiable ou d’une interface moins réactive.
