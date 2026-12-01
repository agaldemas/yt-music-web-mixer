# Intégration SoundCloud — V1 livrée et plan V2

La V1 est décrite aux §0–5. La [V2](#6-v2--badges-soundcloud-dans-les-résultats) reprend l’option 2 mise de côté : vérifier les pistes en arrière-plan pour signaler les extraits avant sélection.

Ajouter SoundCloud sans refondre le mixer : un widget officiel pour la lecture et le crossfade par volume ; un MP3 local pour réutiliser tout le parcours DJ. Le mode YouTube et sa recherche restent inchangés. Le séquenceur est hors périmètre.

| Choix dans l’en-tête | Valeur interne | Lecture |
|---|---|---|
| YouTube | `iframe` | IFrame YouTube, volume uniquement |
| SoundCloud | `soundcloud` | Widget SoundCloud, volume uniquement |
| DJ | `piped` | `AudioPlayer` et Web Audio existants ; YouTube, SoundCloud ou fichier local par voie |

`[x]` livré ou vérifié ; `[~]` validation partielle ; `[ ]` reste à faire. Les sections 1 à 4 décrivent l’intégration v1 en place ; la recette distingue les tests automatisés des essais Chromium.

## 0. Ce qui est vérifié et ce qui ne l’est pas

Sondes consignées le 26/11/2026 sur la machine locale ; latences indicatives, non remesurées lors de cette révision.

| Sonde | Résultat observé |
|---|---|
| `yt-dlp --flat-playlist -J 'scsearch3:daft punk'` | 3 entrées avec ID, permalink, titre, durée et vignette ; ~11 s à froid. Pas de formats ni de signal fiable d’extrait dans cette liste. |
| `yt-dlp -J --skip-download 'https://api.soundcloud.com/tracks/88335161'` | Métadonnées accessibles par ID ; ~9 s. |
| `yt-dlp -x --audio-format mp3 --audio-quality 5 -o … 'https://api.soundcloud.com/tracks/88335161'` | MP3 produit : 246,4 s, 4,05 Mo. |
| Métadonnées complètes de la piste `339400425` | Durée annoncée de 30 s et seulement des formats `*_preview`. La durée seule ne détecte donc pas les extraits. |

- [x] La [documentation Widget API](https://developers.soundcloud.com/docs/api/html5-widget) confirme `single_active=false`, les options de `widget.load()` et les getters asynchrones.
- [x] Chromium : les deux widgets avancent en parallèle et A continue pendant le rechargement de B. Les volumes ont été lus via l’API du widget (§1) ; les sondes yt-dlp seules ne le prouvent pas.

## 1. Widget SoundCloud et politique de sécurité

- [x] `js/soundcloud.js` : un petit wrapper compatible avec les appels utilisés par `YTWrapper` et `AudioPlayer`. Charger le SDK une fois, à la demande, avec le timeout existant (`js/youtube.js:27`, `js/config.js:53`). Ne créer l’iframe qu’à la première piste ; ensuite réutiliser `widget.load()`. Passer `single_active=false` et `auto_play=false` à l’embed initial **et** à chaque `load()`.
- [x] Convertir ms ↔ s dans le wrapper. Initialiser la position et la durée avec `getPosition(cb)` et `getDuration(cb)` à chaque piste prête ; `PLAY_PROGRESS` et `SEEK` actualisent la position, sans cadence promise. `PLAY` confirme la lecture ; `PAUSE`, `FINISH` et `ERROR` alimentent les états existants. `play()` ne confirme pas un démarrage. Ignorer les callbacks d’une piste remplacée ou d’un widget détruit ; retirer les écouteurs à `dispose()`.
- [x] Réutiliser le chemin iframe du mixer (`js/mixer.js:22`, `js/mixer.js:227`) : crossfade equal-power, master et transport via `setVolume()` et les méthodes existantes. Démarrer muet et ne rendre le son qu’après « Activer le son » ; les mises à jour du crossfader ne doivent pas lever le mute. Ne pas introduire de nouveau seuil de sync ni promettre une précision à 250 ms.
- [x] CSP (`server/server.js:904`) : autoriser `https://w.soundcloud.com` pour `script-src` et `frame-src`, puis `https://i1.sndcdn.com` pour les pochettes dans `img-src`. Pas de changement de `connect-src` pour la page parente : les appels de recherche et de résolution restent sur l’API locale. Le SDK, l’iframe et les pochettes contactent SoundCloud ; le widget lit l’audio dans l’iframe.
- [~] Recette navigateur : double lecture, rechargement de B sans arrêt de A, crossfade, master, mute, seek et CSP vérifiés par mesures. L’équilibre à l’écoute n’a pas été vérifié.

## 2. Backend : brancher SoundCloud sur le chemin MP3 existant

- [x] `server/soundcloud.js` : limiter le module à la recherche, la résolution d’une piste, les métadonnées nécessaires et l’extraction yt-dlp. Utiliser le binaire configuré, des arguments séparés sans shell, des délais bornés et la file `extractQueue` existante (`server/server.js:63–95`, `server/task-queue.js:12`). Ne pas créer de deuxième file ni remettre en file une sous-tâche pendant qu’elle occupe déjà un créneau. Ne pas transmettre les cookies navigateur à SoundCloud.
- [x] Recherche : `scsearch20`, texte non vide et borné, pas de pagination. Une seule forme compatible avec `buildResultEl` : `{ id, provider, url, title, uploader, duration, thumbnailUrl }` plus les champs facultatifs déjà consommés par le rendu s’ils sont disponibles. Afficher un chargement explicite. Un cache mémoire borné suffit pour la recherche (32 entrées, TTL 10 min, promesse partagée pour la même requête en cours) ; pas de cache disque de métadonnées ni de préchargement en v1.
- [x] Résolution : accepte un permalink HTTPS de piste `soundcloud.com` ou un ID numérique. Les liens courts `on.soundcloud.com` ne sont pas pris en charge en v1. Valider hôte, protocole et type de résultat côté serveur ; ne jamais transmettre une URL arbitraire à yt-dlp. Garder les IDs SoundCloud en chaînes et les valider avec `/^\d{1,20}$/`.
- [x] API : `GET /api/sc/search?q=…` → `{ results, nextCursor: null }` ; `GET /api/sc/resolve?url=…` → `{ track }` ; `GET /api/sc/streams/:id` → métadonnées et `audioStreams` avec l’URL `/api/audio/<id>?src=sc`. Le lecteur DJ appelle directement cette URL ; le serveur vérifie la piste et produit le MP3 sur un défaut de cache. Pas de route de métadonnées publique supplémentaire pour le popup en v1.
- [x] Réutiliser les quatre handlers existants (`server/server.js:1111–1184`) : `/api/audio/:id`, `/api/scratch/:id`, `HEAD /api/download-ready/:id`, `/api/download/:id`. Un seul aiguillage `src` (`yt` si absent, `sc` explicite, sinon 400), puis les mêmes réponses Range, PCM et téléchargement. Les appels passent par l’authentification existante (`server/server.js:890`, `js/local-api.js`) ; ne pas élargir le CORS ni changer le bind loopback.
- [x] Conserver le cache MP3 et son budget global (`server/server.js:60–98`, `server/cache-manager.js:15–55`). Préfixer les clés/fichiers SoundCloud (`sc.<id>`, le point étant exclu de `RE_VIDEOID`) pour éviter toute collision avec YouTube. Dédupliquer les extractions en cours par cette clé. Produire dans un emplacement temporaire non servi, nettoyer sur échec et ne publier le MP3 qu’après validation. Ne pas appliquer les enrichissements YouTube (pochette, tags `YTWM:`) aux fichiers SC.
- [x] À l’extraction seulement, appliquer `MAX_TRACK_DURATION_SEC` depuis la configuration active (`server/server.js:67, 984` ; actuellement 4 h par défaut) et refuser une durée inconnue ou non positive. Le widget n’hérite pas de cette limite. Pour les extraits, lire les formats complets : refuser si tous les formats audio utilisables sont marqués `preview` ; si un format complet existe, ne sélectionner qu’un format non-preview. Un morceau court n’est pas un extrait par défaut. Garder `ffprobe` comme filet avant publication : si la durée annoncée est d’au moins 60 s et le MP3 fait moins de 90 % de cette durée, refuser comme audio tronqué, sans prétendre que c’est nécessairement Go+. Si `ffprobe` est absent ou le MP3 illisible, signaler l’erreur sur le parcours SC DJ sans désactiver YouTube ni le widget.
- [x] Réutiliser les messages d’attente et d’erreur par voie : extrait seul (`preview-only`), audio tronqué, durée trop longue, piste introuvable ou indisponible, limite de requêtes, dépendance manquante. Ne pas déclarer la piste « En cours » sur un refus ; ne pas mettre d’échec en cache.

## 3. Recherche et lecture DJ : adapter les entrées, pas le moteur audio

- [x] `js/search.js:118, 191, 798` : choisir la source au lancement de la recherche et réutiliser le champ, la liste, la sélection et le rendu. Garder intacts la chaîne YouTube API/Piped, sa préférence et sa pagination. Sur SC, utiliser les routes locales, masquer la pagination, ouvrir le permalink SoundCloud et ne pas appeler les descriptions YouTube. Traiter un collage SC sans le faire passer par `extractVideoId` ; si une URL explicite vise une source illisible dans le mode courant, afficher un message plutôt que changer de mode en silence.
- [x] En DJ, un seul bouton `YT ↔ SC` par voie, dans `.deck-search-mode`, sans nouvelle rangée ni deuxième bouton de recherche simultané. `YT` réutilise la recherche YouTube existante sans modifier sa préférence API/Piped. Hors DJ, pas de sélecteur de catalogue ; garder le contrôle YouTube existant en mode YouTube et aucun équivalent en mode SoundCloud. Sans capacité locale SoundCloud DJ, garder le chemin et le contrôle YouTube existants. Par défaut en DJ : catalogue de la piste restaurée ; sur une voie vide ou locale, provenance du mode quitté si disponible, sinon YT. Choix en mémoire, non persisté ; changer de catalogue annule la recherche en cours sans toucher à la piste chargée. Ignorer toute réponse tardive de l’ancien catalogue ou mode.
- [x] `loadSoundCloud` (`js/audio-player.js:581`) utilise directement la route audio locale, via `LocalAPI.fetch` → Range → Blob → Web Audio. Le chargement YouTube via `PipedStreams` reste distinct. Propager la source au chargement et à la gestion d’erreur ; ne pas appeler le refresh YouTube pour SC. Préserver le code d’erreur JSON renvoyé par `/api/audio`, notamment `preview-only`. Pour SC, garder l’indicateur d’attente sans polling `/api/progress/:id` (`js/audio-player.js:330`). Pas de modification du graphe, de l’EQ, du BPM, du pitch, du voice-over ou des algorithmes de loop.
- [x] `js/scratch.js:328–331` : construire l’URL de découpe avec `URL.searchParams.set('t', …)` pour conserver `src=sc`. `js/local-save.js:15, 33–68` : accepter un ID SC, identifier la piste par source + ID pour le contrôle cache et la sauvegarde, et propager `src=sc` aux deux requêtes. L’export de boucle n’existait pas sur cette branche et reste hors v1 (§10.3 de `piped-enhancement-tasks-list.md`).

## 4. Menu et bascules : conserver le mix, sans dupliquer l’état

- [x] `index.html:15, 73` et `js/app.js:525–570` : le bouton d’en-tête ouvre un menu à trois choix, clavier et Échap compris. Ajouter `mode-soundcloud` et traiter les deux modes iframe comme non-DSP : masquer EQ, scratch, cue/loop et visualiseur, garder le transport et les volumes. Synchroniser le menu et les Paramètres avec `switchResolvedMode` ; garder « Auto » dans les Paramètres pour préserver le comportement existant, pas dans le menu d’en-tête.
- [x] Disponibilité : réutiliser `deps`/`capabilities` de `/api/health` (`server/server.js:940`) : `dependencies.ytDlp` pour recherche/résolution et le mode widget ; `capabilities.audio` pour proposer SC en DJ. Une erreur du SDK ou d’une piste reste locale ; la lecture SoundCloud en DJ requiert le parcours audio local. Le repérage du backend local ne devient pas une condition d’accès universelle à DJ : conserver le repli Piped de `probePiped()` (`js/app.js:506`) pour YouTube, l’import local (`js/app.js:2179`) et le démarrage `auto` existant. Sans serveur, ne pas proposer le mode SoundCloud.
- [x] `js/app.js:34, 663–691, 790, 876` : garder `videoIds`, `videoInfo` (y compris le permalink SC) et `sourceKind` comme état actif. Pas de `state.tracks` parallèle. Ajouter une seule mémoire de bascule en session : dernière piste YouTube/SC par voie et dernier instantané DJ A+B. Garder la persistance YouTube existante ; ne jamais écrire un ID SC dans `lastVideoIdA/B`. Pas de nouvelle persistance v1. Pour une piste locale, conserver la référence au `File` dans l’instantané DJ, pas le Blob URL de l’ancien lecteur ; relire le fichier via le chemin local existant.
- [x] Avant destruction, vérifier la disponibilité du mode cible, capturer source + ID (ou référence `File`), métadonnées, position et lecture. En quittant DJ, garder l’instantané des deux voies. En entrant dans un mode widget : garder la piste courante si elle est compatible, sinon afficher la dernière piste de la source cible en pause à zéro, ou une voie vide avec un message. En rentrant en DJ : garder la piste visible si elle est restée la même ou a été choisie par l’utilisateur ; si la voie était vide ou affichait seulement un remplacement automatique non modifié, reprendre l’instantané DJ. Si aucun instantané ne peut être repris, garder la piste visible si elle est lisible. Une piste SC indisponible ne bloque pas l’autre voie ; elle reste mémorisée et le motif est affiché.
- [x] Réutiliser la séquence existante `snapshot → teardown → recréation → restore one-shot`. Ne réappliquer position et intention de lecture qu’à la piste correspondant à l’instantané utilisé. Une piste de remplacement sans instantané démarre en pause à zéro. Appliquer le seek quand le nouveau lecteur est prêt ; demander la reprise sans la garantir si le navigateur exige un geste. Écarter les callbacks obsolètes et éviter deux bascules concurrentes. Toujours désarmer les boucles et arrêter les traitements DSP en quittant DJ, quel que soit le widget cible.

## 5. Validation par lot et reste à faire

| Lot | État | Preuves |
|---|---|---|
| 1 · Widget et CSP | [~] | `tests/test_soundcloud_player.js` (SDK simulé) ; progression simultanée et commandes widget observées dans Chromium. Écoute humaine à faire. |
| 2 · Backend et routes partagées | [x] | `tests/test_soundcloud_server.js` : jeton, recherche/résolution, validation des IDs et sources, déduplication, Range `206`, HEAD prêt/non prêt, refus d’un extrait, d’un MP3 tronqué et d’une durée au-delà du réglage actif. Extraction et refus `preview-only` également vérifiés avec yt-dlp réel. |
| 3 · Recherche, lecture DJ, scratch et sauvegarde | [x] | `tests/test_soundcloud_modes.js`, `tests/test_audio_player.js` et `tests/test_local_save.js` valident la sélection, les réponses tardives, la préservation de `preview-only` sans polling YouTube et le bon fichier téléchargé. Routes scratch et téléchargement vérifiées avec le MP3 réel dans Chromium. |
| 4 · Menu et maintien du mix | [~] | `tests/test_soundcloud_modes.js` : clavier, remplacement automatique, sélection explicite, fichier local et Piped sans backend. Chromium : widget → DJ → widget avec position, puis mix DJ A=YouTube/B=SoundCloud → YouTube → DJ avec B vide en YouTube et retour à 37 s. |

- [x] Dernière validation de l’implémentation : `npm run check:syntax` (71/71 fichiers) et `npm test` (19/19 suites). Les nouveaux tests sont enregistrés dans `tests/run-all.js`.
- [x] Guides utilisateur (`README.md`, `README.fr.md`, `help-dj-mix.md`), guide agent (`CLAUDE.md`) et politique des origines (`SECURITY.md`) mis à jour.
- [ ] Compléter la recette manuelle : écoute du crossfade, widget volontairement bloqué, remplacement par un ancien titre YouTube puis sélection explicite sur B. Le comportement des deux dernières bascules est déjà testé automatiquement.

Après mise à jour, redémarrer le serveur local puis recharger l’interface. Le changement ne nécessite aucune migration du cache ni du stockage navigateur.

## 6. V2 — badges SoundCloud dans les résultats

Objectif : signaler « Extrait uniquement » dans la vignette SoundCloud avant le clic, sans retarder les résultats ni le chargement audio. Le message `preview-only` existe déjà au refus en V1 ; le badge n’a pas été livré. Un extrait seul ne prouve pas un abonnement requis : réserver `$ Go+` à un signal explicite et fiable du service. Une durée de 30 s, un délai dépassé, un échec réseau ou une limitation de requêtes ne déclenchent aucun badge.

| Tâche | État | Travail et critère de sortie |
|---|---|---|
| V2.1 · Mesurer | [x] | À partir de la sonde §0 et du classificateur d’extraits dans `server/soundcloud.js:112`, tester un seul processus `yt-dlp --skip-download --dump-json` avec plusieurs URLs canoniques de pistes, puis comparer au contrôle piste par piste. Mesurer le premier résultat et le temps du lot, y compris un lot partiellement en échec. Tester `339400425`, une piste complète et une vraie piste courte. Ne pas activer le préchargement si les résultats ne peuvent pas être rattachés à leur ID ou si les requêtes gênent la lecture. |
| V2.2 · Badge au refus | [x] | Brancher `preview-only` dans `js/app.js:813` sur un badge accessible dans la carte (`js/search.js:209`) et garder le message de voie. Réutiliser la même piste SoundCloud par ID, sans nouveau fetch ; une réponse obsolète ne modifie ni la recherche courante ni la piste active. |
| V2.3 · Enrichir sans bloquer | [x] | Après affichage des résultats (`js/search.js:1065`), demander les statuts d’un lot borné d’IDs validés via une route locale authentifiée proposée (`POST /api/sc/prefetch-flags`). Réutiliser le contrôle des formats du serveur, sans télécharger d’audio. Dédupliquer les demandes, conserver uniquement les verdicts confirmés dans un cache mémoire borné à durée limitée, laisser les cas inconnus sans badge. S’inspirer du budget de préchargement existant (`server/server.js:317`) : pas de nouveau lot quand du travail audio est en attente ; pas de requête par vignette. Ignorer les réponses d’un ancien catalogue, mode ou panneau fermé. |
| V2.4 · Valider et activer | [~] | Laisser l’enrichissement désactivé par défaut derrière `SC_PREFETCH_FLAGS` tant que la recette n’est pas concluante. Vérifier : résultats visibles avant enrichissement, badge unique et correct, piste courte sans faux positif, échec partiel, cache/déduplication et absence de gêne pour l’audio. Étendre `tests/test_soundcloud_server.js` et `tests/test_soundcloud_modes.js`, puis `npm run check:syntax`, `npm test` et recette Chromium. Documenter les mesures avant activation. |

**Mesures et décision.** Le lot de 2 pistes a produit les deux verdicts en 13,6 s contre 14,0 s et 13,3 s séparément. En cas d’échec partiel, l’ID du résultat valide est resté exploitable. La piste `2288224475` (5,23 s) annonce des formats complets : aucun badge. Dans Chromium, un lot de 10 a atteint le délai de 25 s ; avec le plafond ramené à 4, les 20 résultats étaient visibles à 17,9 s, puis le badge confirmé à 28,4 s. Une demande audio pendant un autre lot l’a annulé : le Range sur le MP3 en cache a répondu `206` en 5 ms. Aucun élargissement de la CSP ; 19/19 suites passent.

**Activation.** Le badge au refus est actif après mise à jour. L’enrichissement n’est pas activé par défaut : pour l’essayer, démarrer le serveur local avec `SC_PREFETCH_FLAGS=1`, puis recharger la page. Au plus 4 résultats contrôlés par recherche, un seul lot en vol, cache mémoire borné à 200 verdicts (1 h). Si le serveur est occupé, aucun nouveau lot n’est mis en attente. Le lot ne télécharge pas d’audio ni ne bloque la lecture.

Retour arrière : désactiver `SC_PREFETCH_FLAGS` pour revenir au seul signal au chargement ; le contrôle `preview-only` avant publication du MP3 reste inchangé. Si le coût de l’enrichissement est trop élevé, livrer uniquement le badge au refus, sans préchargement.

## 7. Recherche SoundCloud : latence et pagination

- [x] Flèches ‹ et › dans les deux modes qui cherchent sur SoundCloud : 10 titres par page, 100 maximum. `GET /api/sc/search?q=…&page=…` fournit `nextCursor`. Le serveur charge par lots de deux pages plus un résultat témoin, puis utilise le cache existant ; changer de page conserve les badges déjà confirmés pour la recherche courante. Les mentions « pas de pagination » des §2–3 décrivent la V1 initiale.
- [x] `SC_SEARCH_YTDLP_BIN` permet de séparer le binaire de recherche par mot-clé de `YTDLP_BIN`, qui continue de servir à la résolution, aux métadonnées et à l’extraction DJ. Sans réglage, aucun changement d’exécutable. Le séquenceur et la recherche YouTube ne changent pas.
- [x] Mesure locale : le binaire autonome met 8,3 s rien que pour `--version` et 11,2 s pour 20 résultats « daft punk ». Avec le binaire Homebrew, Chromium a affiché la première page en 2,5 s et la deuxième (en cache) en 0,16 s ; la troisième, chargée à la demande, en 4,1 s. Ce sont des mesures, pas une garantie réseau.

## Hors périmètre de cette V2

`ytsearch` et refonte de la recherche YouTube, fusion des catalogues, descriptions enrichies, suivi détaillé de l’extraction SC, généralisation des tags ID3, liens courts, export de boucle (voir §10.3 de `piped-enhancement-tasks-list.md`), playlists, comptes/OAuth et scraping de l’API interne.
