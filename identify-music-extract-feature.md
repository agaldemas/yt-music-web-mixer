# Identifier un MP3 local et compléter ses tags — plan d’intégration

## Objectif

Un MP3 local peut avoir un nom inutilisable (`piste 1.mp3`, `track_004.mp3`) et aucun tag. L’utilisateur peut lancer l’identification depuis le deck ou directement depuis une ligne MP3 locale de la playlist, vérifier les candidats, les tags, la pochette et le nom proposés, puis confirmer. La ligne de playlist ne charge ni ne joue le morceau. Aucun traitement automatique ni écrasement silencieux.

La reconnaissance porte sur le contenu sonore, pas sur le nom de fichier. La couverture dépend des catalogues Shazam et, si le repli est configuré, AcoustID/MusicBrainz; un morceau rare ou inédit peut rester non identifié.

## Solution V1: Shazam + repli AcoustID optionnel

1. `shazamio-core` (MIT) calcule localement une signature compatible Shazam sur les 8 premières secondes. Seule la signature part à l’endpoint public non documenté de Shazam; aucune clé n’est requise.
2. Si Shazam ne renvoie aucune correspondance et qu’une clé d’application est configurée dans Paramètres, `fpcalc` calcule localement l’empreinte Chromaprint et la durée du MP3. Le serveur envoie uniquement ces deux valeurs à AcoustID, avec l’en-tête `Acoustid-App-Key`; le MP3 ne quitte jamais la machine.
3. AcoustID fournit les correspondances et les scores; MusicBrainz complète les métadonnées et Cover Art Archive fournit la pochette. L’interface ne fabrique aucun score Shazam.

Le repli AcoustID est gratuit pour un usage non commercial, mais requiert une clé d’application inscrite sur https://acoustid.org/new-application. Elle se configure dans Paramètres près de la clé YouTube; elle n’est jamais codée dans le dépôt. La clé personnelle est facultative jusqu’au 31 décembre 2026 et requise dès le 1er janvier 2027; elle se récupère sur https://acoustid.org/api-key. En l’absence de clé d’application, Shazam fonctionne toujours. Chromaprint (`fpcalc`) est nécessaire uniquement au repli. L’endpoint Shazam est non officiel, sans garantie de disponibilité; MusicBrainz peut aussi limiter temporairement ses requêtes.

La requête AcoustID encode les valeurs `meta` comme espaces (`recordings releases tracks`) dans le formulaire; ne pas mettre des signes `+` littéraux dans la valeur. MusicBrainz reçoit uniquement des `inc` valides pour une ressource recording (`artist-credits`, `releases`, `genres`, `tags`), pas `recordings`.

```mermaid
sequenceDiagram
    autonumber
    actor U as Utilisateur
    participant UI as Mixer navigateur
    participant API as Serveur local Node.js
    participant SIG as shazamio-core
    participant SH as Shazam (endpoint non documenté)
    participant FP as Chromaprint fpcalc
    participant AC as AcoustID
    participant MB as MusicBrainz
    participant CAA as Cover Art Archive
    participant MP3 as MP3 local

    U->>UI: Clique Identifier dans le deck ou sur une ligne MP3 locale
    alt Fichier de la bibliothèque serveur
        UI->>API: Envoie le chemin relatif (sans lecture de piste)
        API->>MP3: Lit le fichier confiné à la bibliothèque
    else Fichier choisi dans le navigateur
        UI->>API: Envoie le MP3 au serveur local
        Note over API: Fichier temporaire borné, supprimé après calcul
    end

    API->>SIG: Calcule une signature Shazam sur 8 secondes
    SIG-->>API: Signature compatible Shazam
    API->>SH: Recherche sans clé avec la signature
    Note over API,SH: Le MP3 reste sur la machine
    alt Shazam renvoie une correspondance
        SH-->>API: Correspondance et métadonnées
    else Shazam ne trouve rien et clé application configurée
        API->>FP: Calcule empreinte Chromaprint et durée
        FP-->>API: Empreinte et durée
        API->>AC: POST empreinte + durée, clé dans l’en-tête
        Note over API,AC: Aucun MP3 transmis
        AC-->>API: Correspondances et scores avec MBID
    else Pas de clé application
        API-->>UI: Aucun résultat Shazam; repli AcoustID désactivé
    end
    API-->>UI: Candidats, sans score Shazam inventé
    U->>UI: Choisit et vérifie un candidat
    UI->>API: Demande les métadonnées détaillées
    alt Correspondance AcoustID
        API->>MB: Recherche le recording MBID
        MB-->>API: Tags et sorties associées
        API->>CAA: Récupère la pochette si disponible
        CAA-->>API: Image, si disponible
    else Correspondance Shazam
        API->>SH: Récupère la pochette de la correspondance
        SH-->>API: Image, si disponible
    end
    API-->>UI: Aperçu des tags, pochette et nom final
    U->>UI: Confirme l’écriture
    alt MP3 dans la bibliothèque serveur
        UI->>API: Confirme tags, pochette et nom artiste-titre
        API->>MP3: Écrit les frames ID3 et APIC, renomme atomiquement
        API-->>UI: Playlist mise à jour sans déplacer la ligne
    else Fichier choisi dans le navigateur
        UI->>MP3: Écrit/renomme après permission du handle
        Note over UI,MP3: Sinon télécharge une copie, sans modifier l’original
    end
```

Sources:
- `shazamio-core`: https://github.com/inrixia/shazamio-core — signature locale, licence MIT.
- Shazam discovery endpoint: `https://amp.shazam.com/discovery/v5/` — non documenté, pas de garantie de stabilité ou de disponibilité.
- AcoustID API: https://acoustid.org/webservice — lookup via `Acoustid-App-Key`; paramètres `meta` séparés par espaces dans le formulaire; clé personnelle requise depuis le 1er janvier 2027.
- MusicBrainz API: https://musicbrainz.org/doc/MusicBrainz_API — utiliser les sous-requêtes valides pour la ressource recording.
- Cover Art Archive: https://coverartarchive.org/ — artwork associé aux sorties MusicBrainz.

## Adaptation au projet

- Le projet a déjà un serveur Express CommonJS, `LocalAPI` avec jeton, `server/media.js` et une bibliothèque locale confinée. Ne pas créer un second serveur, `server/package.json`, ni conteneuriser le mixer.
- Ajouter une route dédiée (`server/routes/identify.js`) et monter le service (`server/music-recognition.js`) selon l’architecture actuelle. `shazamio-core` est fourni par npm; `fpcalc` est un binaire Chromaprint optionnel installé séparément. Aucune clé n’est requise pour Shazam; la clé d’application AcoustID est configurée dans Paramètres et la clé personnelle peut y être ajoutée séparément.
- Depuis le deck, traiter soit le `File` retenu par le navigateur, soit un MP3 identifié par chemin relatif dans la bibliothèque. Un bouton de chaque ligne MP3 locale de la playlist déclenche aussi l’identification sans charger ni lire la piste; la sauvegarde met à jour la ligne existante sans changer son ordre.
- Le serveur calcule les signatures localement; ne transmettre ni chemin absolu ni chemin arbitraire. Pour un fichier navigateur, envoyer un upload borné au backend local puis supprimer le temporaire. Aucun audio brut n’est transmis à Shazam ou AcoustID; seule l’empreinte et la durée sont envoyées à AcoustID.
- Toujours essayer Shazam d’abord. Appeler AcoustID uniquement si Shazam ne renvoie aucun candidat et si la clé d’application est configurée. Envoyer les clés via `Acoustid-App-Key` et, si elle existe, `Acoustid-User-Key`; jamais dans l’URL. Sans clé d’application, ne pas bloquer Shazam. La clé personnelle devient obligatoire le 1er janvier 2027.
- Pour AcoustID, lancer `fpcalc <fichier>` et accepter son empreinte encodée; ne pas la traiter comme une liste numérique séparée par virgules. Construire le formulaire avec `meta: 'recordings releases tracks'` (espaces, pas de `+` littéraux). MusicBrainz recording utilise `inc=artist-credits+releases+genres+tags`; `recordings` n’est pas valide pour cette ressource.
- Les requêtes Shazam ne sont jamais faites automatiquement à l’ouverture/lecture. Afficher les états réseau, absence de résultat et service indisponible; n’afficher de score que lorsqu’AcoustID en fournit un, jamais un score Shazam inventé.
- Réutiliser le parseur ID3 existant côté navigateur pour afficher les tags présents. Étendre `server/media.js` avec l’écriture des frames ID3 textuelles, en conservant les frames inconnues, la pochette APIC et l’audio sans réencodage; écrire dans un fichier temporaire puis remplacer atomiquement pour les MP3 servis par la bibliothèque.
- Champs V1: titre (`TIT2`), artiste (`TPE1`), album (`TALB`), date/année (`TDRC`), genre (`TCON`) et numéro de piste (`TRCK`) lorsque Shazam ou MusicBrainz les fournissent. Par défaut, ne remplir que les tags vides; afficher un aperçu éditable et demander confirmation avant toute écriture.
- Pour un fichier de la bibliothèque serveur, valider le chemin avec `detectRoot()`/`resolveFile()` et écrire dans le MP3 confiné. Pour un fichier choisi directement dans le navigateur, utiliser le `FileSystemFileHandle` si disponible après permission d’écriture; sinon fournir un MP3 enrichi à télécharger sans prétendre avoir modifié l’original. L’identification nécessite le serveur local (`http://`, pas `file://`).

## 1. Parcours UI et application des résultats

- Le bouton d’identification du deck est visible uniquement lorsqu’un MP3 local y est chargé; son icône loupe fait 38×38 px et reste accessible avec libellé ARIA. Dans la playlist, chaque MP3 local possède aussi une loupe; le clic identifie la ligne sans la charger ni lancer sa lecture.
- Le popup porte le titre « Identification process » et conserve une trace lisible des étapes: signature Shazam locale, repli Chromaprint/AcoustID si nécessaire, métadonnées/pochette, aperçu, puis application.
- Afficher les candidats Shazam sans score ajouté, les scores fournis par AcoustID, les métadonnées éditables, la vignette disponible et le nom final proposé; si aucune image n’existe, les autres changements restent possibles.
- Un bouton de confirmation applique ensemble les tags manquants, ajoute une frame APIC uniquement si aucune pochette n’existe et renomme le fichier en `<artiste>-<titre>.mp3`. Nettoyer les caractères interdits et refuser une collision sans écraser un autre MP3.
- Pour un MP3 de la bibliothèque, écrire atomiquement, renommer dans le même dossier et mettre à jour les références locales de la playlist sans changer leur ordre. Pour un fichier navigateur, écrire/renommer via le handle et sa permission; si le navigateur ne le permet pas, télécharger une copie au nom proposé et annoncer que l’original n’a pas changé.
- Aucune écriture ni renommage avant la confirmation. Les tags déjà renseignés et la pochette existante sont conservés; l’audio reste octet pour octet identique.

## Ordre et critères de validation

| Ordre | Travail | Risque | État |
|---|---|---:|---|
| 1 | Tester Shazam sans clé puis le repli AcoustID avec une clé d’application de test sur un MP3 autorisé; vérifier correspondance, score réel, tags/pochette et absence d’envoi du MP3. | Élevé | [x] |
| 2 | Documenter la clé d’application configurable, la clé personnelle requise à partir du 1er janvier 2027 et le comportement Shazam sans clé. | Moyen | [x] |
| 3 | Étendre le service local: empreinte fpcalc encodée, formulaire AcoustID correctement encodé, en-têtes de clés, erreurs normalisées et cache borné; aucun audio brut transmis. | Moyen | [x] |
| 4 | Ajouter l’API locale protégée pour MP3 navigateur et chemins relatifs; exécuter Shazam puis AcoustID seulement en absence de résultat, enrichir via MusicBrainz/CAA et confiner les chemins. | Élevé | [x] |
| 5 | Écrire uniquement les tags manquants et une frame APIC seulement si absente, puis renommer sans collision ni réencodage. Mettre à jour le chemin playlist sans changer l’ordre. | Élevé | [x] |
| 6 | Ajouter une loupe 38×38 au deck et une action Identifier à chaque ligne MP3 locale; identifier sans charger/jouer et demander confirmation avant toute modification. | Moyen | [x] |
| 7 | Tester fallback sans clé, app/user keys, format `fpcalc`, MusicBrainz `inc`, bouton de playlist, conservation ID3/APIC/audio, collisions et renommage; enregistrer les suites dans `tests/run-all.js`. | Moyen | [x] |
| 8 | Vérifier syntaxe, suite complète, i18n et le rendu du bouton sur le serveur de test `http://127.0.0.1:5410`. | Moyen | [x] |

## Hors périmètre V1

- Reconnaissance garantie de morceaux absents du catalogue Shazam.
- Envoi de l’audio source à un service distant ou reconnaissance automatique en arrière-plan.
- Remplacement automatique d’une pochette existante, réencodage du MP3 ou écrasement automatique de tags.
- Écriture de tags pour FLAC, WAV, M4A et autres formats.
