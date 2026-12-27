# Publication d'YT Music Web Mixer sur un store Android alternatif

## Conclusion

La publication est techniquement envisageable, mais le projet n'est pas prêt pour une soumission. Les blocages immédiats sont l'absence de licence FOSS explicite et l'absence de version source taguée. L'APK actuel signé avec la clé de debug n'est pas publiable tel quel sur IzzyOnDroid ni comme release auteur; pour le dépôt principal F-Droid, les builds sont généralement reconstruits puis signés par F-Droid, donc la signature debug n'est pas en soi le blocage de soumission. Le risque de conformité le plus important concerne l'extraction et la mise en cache audio depuis YouTube et SoundCloud via yt-dlp : leurs conditions d'utilisation restreignent l'accès automatisé et la copie hors des fonctions autorisées. Cela demande une décision de l'auteur et, au besoin, un avis juridique; ce document ne tranche pas la légalité.

### État constaté dans le dépôt

- L'application Android a `applicationId` `com.ytmusicmixer.app`, `versionName` `1.0`, `versionCode` `1`, `minSdk` 26 et `targetSdk` 37 (`mobile/android/app/build.gradle`).
- Le dépôt source public est référencé dans le README (`https://github.com/agaldemas/yt-music-web-mixer`), mais aucun tag Git n'est présent dans l'arbre local et les changements en cours ne constituent pas une release publique.
- Aucun fichier `LICENSE`/`COPYING` n'est suivi par Git. La section Licence du README décrit le projet comme « personnel/éducatif » et ne donne pas de licence de redistribution (`README.fr.md`, section Licence). F-Droid demande un dépôt public avec un fichier de licence FOSS.
- Le build Release courant utilise `debug.keystore` (`mobile/android/app/build.gradle`). L'APK présent pèse 146 341 096 octets; il n'a pas de clé de release dédiée.
- Le build embarque des AAR Android, le runtime Python et le wheel yt-dlp, FFmpeg et les assets web. Le dépôt CREDITS identifie plusieurs ressources, mais dit aussi que l'origine de l'image de fond du séquenceur n'est pas attribuée. Cette image ne semble pas être copiée dans l'APK par le script de synchronisation web actuel, mais la provenance ou l'exclusion doit être clarifiée pour l'archive source. Une vérification de licences/provenance doit couvrir chaque composant réellement embarqué.

## Évaluation par canal

| Canal | Faisabilité | Principaux points à résoudre |
|---|---|---|
| Dépôt principal F-Droid | Possible en principe, mais à haut risque avant revue | Licence FOSS explicite; inventaire et licences des dépendances/ressources; build isolé depuis les sources; examen de l'usage YouTube/SoundCloud; métadonnées et recette F-Droid. La décision finale appartient aux mainteneurs. |
| IzzyOnDroid | Peu probable avec l'APK actuel | Exige également une application FOSS et un dépôt source accessible; demande des APK de release signés par l'auteur. Sa limite indicative est 30 MiB par APK; l'APK universel local est très supérieur. Une variante allégée/ABI ou une exception serait à discuter, sans garantie. |
| GitHub Releases + Obtainium | Le chemin technique le plus court, mais ce n'est pas un store | Publier un APK de release signé avec une clé dédiée, des sources/tag et des sommes de contrôle. Cela ne règle ni les licences ni les conditions des services. |
| Dépôt F-Droid privé/autohébergé | Possible pour distribuer soi-même un APK | Les utilisateurs doivent ajouter le dépôt; cela ne vaut pas approbation F-Droid et ne supprime aucune obligation de licence ou de conformité. |

F-Droid contient déjà des clients de services vidéo comme NewPipe : cela montre que l'usage d'un service propriétaire n'entraîne pas automatiquement un refus. Ce n'est toutefois pas une garantie pour cette application, dont l'architecture, les dépendances et les fonctions d'extraction seront examinées séparément.

## Risque lié aux services de contenu

Les conditions YouTube France (version datée du 9 janvier 2026) limitent notamment l'accès automatisé sans autorisation et l'accès/téléchargement de contenu hors des fonctionnalités permises par le service. L'application mobile résout des sources YouTube avec yt-dlp puis peut les télécharger, convertir et mettre en cache comme MP3; ce chemin ne doit pas être présenté comme équivalent au lecteur intégré YouTube.

Les conditions SoundCloud (dernière modification affichée le 1er décembre 2026) réservent le téléchargement à la fonction activée par l'uploader et interdisent de copier/ripper/capturer le contenu autrement ainsi que certaines formes de scraping. Le client mobile utilise également yt-dlp pour rechercher/résoudre les pistes SoundCloud.

Le fait que yt-dlp soit libre ne confère aucun droit sur les contenus ni sur les services. Avant une demande de publication, l'auteur devrait décider s'il obtient les autorisations nécessaires, limite les fonctions à des usages autorisés (par exemple le lecteur officiel et les téléchargements permis par l'uploader), ou prépare une variante de distribution sans les chemins d'extraction litigieux. Une variante locale seule diminuerait aussi la dépendance à ces services, mais changerait fortement la proposition du produit.

## Étapes recommandées pour F-Droid

1. **Décision de licence** : choisir une licence logicielle approuvée FOSS, avec l'accord du titulaire des droits, puis ajouter `LICENSE` et les notices de copyright. Ne pas transformer implicitement la mention « personnel/éducatif » en licence de redistribution.
2. **Audit de l'APK** : inventorier les licences et sources des dépendances RN/Gradle/NPM, AAR yt-dlp/Chaquopy/FFmpeg, wheel Python, bibliothèques natives, polices et images. Ajouter les notices requises et remplacer/retirer les ressources dont la provenance n'est pas établie.
3. **Décision sur YouTube/SoundCloud** : évaluer les conditions des services et leur application aux flux yt-dlp, à la conversion/copie et à l'usage hors ligne. Ne pas compter sur la seule licence libre des outils ni sur l'existence d'applications comparables.
4. **Release source et build reproductible** : finaliser un commit public, utiliser un tag cohérent avec la version déclarée (par exemple `v1.0` pour `versionName 1.0`), incrémenter `versionCode` pour chaque mise à jour et préparer les instructions de build. Le build actuel passe en local; il n'a pas été testé avec l'environnement isolé de F-Droid.
5. **Clé de signature** : retirer `debug.keystore` du type Release et créer une clé Release sauvegardée hors du dépôt pour les APK distribués par l'auteur et IzzyOnDroid. Le dépôt principal F-Droid signe normalement ses builds avec sa propre clé; F-Droid peut aussi publier un APK signé par l'auteur si le build reproductible est vérifié. Les utilisateurs de l'APK actuel ne pourront pas forcément le mettre à jour sans désinstallation si la signature F-Droid diffère; cette désinstallation efface les données privées de l'application.
6. **Métadonnées** : ajouter les descriptions et captures requises (par exemple `fastlane/metadata/android/en-US/`, avec description courte/complète, icône, captures et changelog). Vérifier l'identifiant `com.ytmusicmixer.app`, le nom/version et les permissions déclarées.
7. **Recette F-Droid** : créer une entrée `metadata/com.ytmusicmixer.app.yml` dans un fork de `fdroiddata`, décrivant le dépôt/tag, les commandes Gradle et le chemin de sortie. La synchronisation des sources web et la préparation du bundle React Native doivent fonctionner sans dépendre d'un téléchargement arbitraire pendant le build isolé. Tester avec `fdroid lint` et `fdroid build -v -l` puis avec la CI du fork.
8. **Soumission** : pour une première contribution, suivre le processus officiel (issue de demande de packaging/RFP si nécessaire, puis merge request vers `fdroiddata`). Répondre aux demandes de revue; ne pas considérer le dépôt comme accepté avant la fusion et la publication par F-Droid.

## Sources primaires

- F-Droid, [Inclusion Policy](https://f-droid.org/docs/Inclusion_Policy/) — licence FOSS, dépendances et exigences de revue.
- F-Droid, [Submitting to F-Droid Quick Start Guide](https://f-droid.org/docs/Submitting_to_F-Droid_Quick_Start_Guide/) — prérequis, métadonnées, recipe, validation et soumission.
- F-Droid, [Anti-Features](https://f-droid.org/docs/Anti-Features/) — étiquettes Non-Free Network Services, Non-Free Dependencies et autres.
- F-Droid, [FAQ for App Developers](https://f-droid.org/docs/FAQ_-_App_Developers/) — build depuis les sources, versionnement et signatures.
- F-Droid, [Build Metadata Reference](https://f-droid.org/docs/Build_Metadata_Reference/) — champs de la recette par application.
- F-Droid, [NewPipe listing](https://f-droid.org/packages/org.schabi.newpipe/) — exemple de client vidéo présent dans le dépôt, sans préjuger de l'acceptation d'un autre projet.
- IzzyOnDroid, [Inclusion Policy](https://gitlab.com/IzzyOnDroid/repo/-/wikis/Inclusion%20Policy) et [repository information](https://apt.izzysoft.de/fdroid/index/info) — licence, signature auteur, APK et taille indicative.
- YouTube, [Terms of Service — France](https://www.youtube.com/t/terms?gl=FR) — restrictions d'accès automatisé et d'utilisation de contenu.
- SoundCloud, [Terms of Use](https://soundcloud.com/terms-of-use) — téléchargement permis selon les options du téléverseur, interdictions de copie et de scraping.
