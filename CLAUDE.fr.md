# YT Music Web Mixer — Guide des agents

Mixeur DJ web double platine : frontend HTML/JS vanilla, backend Express sur le port 5400 (`HOST` vaut `0.0.0.0` par défaut, voir `docs/project/security.fr.md`). Trois modes de lecture :
- **Backend local (principal, DSP)** : audio extrait avec `yt-dlp` (`/api/streams/:id`), relayé en same-origin (`/api/audio/:id`), traité dans le graphe Web Audio (crossfade, EQ 3 bandes, filtre DJ, spectre/forme d'onde, BPM, pitch/tempo, cue/boucle).
- **Piped (repli, DSP)** : instances Piped publiques, Web Audio si le CORS le permet.
- **YouTube IFrame (repli, volume seul)** : crossfade par `setVolume()`, aucun DSP.

Ce fichier est un index, pas un recueil de règles. Ouvrir la page qui possède le domaine qu'on s'apprête à toucher.

| Page | Contenu |
| --- | --- |
| `docs/project/product.fr.md` | Principes de codage et objectif produit : menu d'en-tête, les deux platines, SoundCloud, playlist et sa popup, vignettes des lignes, fenêtre Métadonnées, racine de la bibliothèque locale, mix automatique, identification, plafonds de sauvegarde, séquenceur. |
| `docs/project/engineering.fr.md` | Les onze contraintes techniques, l'arbre d'architecture avec le rôle de chaque module, les conventions de code, la façon de lancer les tests, les limites d'interface connues. |
| `docs/project/security.fr.md` | Invariants du backend local : filtre réseau privé, modèle de jeton, liste blanche statique, bornes du cache. Justification dans `SECURITY.md`. |
| `docs/project/mobile.fr.md` | Coque Android (`mobile/`) : serveur loopback embarqué, `AudioCache`, suites de tests, APK livrable et signature. |

- Miroirs anglais : `docs/project/*.en.md` — même contenu, les deux avancent ensemble.
- Une page modifiée sans sa jumelle est une doc à moitié faite.
- Les listes de tâches restent à la racine (`*-tasks-list.md`, `<topic>-feature.md`) ; `SECURITY.md` et les deux README ne sont pas dupliqués ici.
- Les règles de projet, les pièges et les recettes de vérification — dont la façon de publier l'APK d'un changement validé — vivent dans le skill Hermes `yt-music-web-mixer`. Ne rien y ajouter ici : ce fichier doit rester un index.
