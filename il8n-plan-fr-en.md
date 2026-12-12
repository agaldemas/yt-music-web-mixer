# Plan d’internationalisation FR / EN

## Objectif

Ajouter un sélecteur de langue français/anglais, avec le français par défaut, des catalogues JSON séparés pour l’interface web et le serveur, et des libellés cohérents dans l’interface et les réponses API. Permettre ensuite d’ajouter une langue sans recopier les traductions à la main dans chaque page ou module.

L’inventaire de l’interface web a commencé. Les deux pages produit sont `index.html` (`lang="fr"` ligne 2; scripts classiques 602–628) et `sequencer.html` (`lang="fr"` ligne 2; scripts 119–143); les fichiers HTML `test-*` ne sont pas des pages produit. Les contrôles DJ visibles sont définis dans `index.html:315–395` et `index.html:469–548`, la barre de mixage dans `index.html:555–600`; une partie des libellés et statuts est créée dynamiquement dans `js/app.js`, `js/mixer.js`, `js/search.js` et `js/queue-panel.js`. `LocalAPI.fetch` est dans `js/local-api.js:39–57`; l’API ne reçoit volontairement pas de paramètre de langue en v1. L’audit a confirmé que plusieurs erreurs serveur sont actuellement en français; leur catalogue et la migration vers l’anglais restent à faire en phase 4.

## Décisions de conception

- Identifiants de langue canoniques : `fr` et `en`; langue initiale : `fr`.
- Les termes déjà universels dans l’univers DJ/audio restent tels quels dans les deux langues, notamment `Play`, `Stop` et `Pause`. Pour les contrôles DJ, la règle est plus large : tout libellé déjà en anglais dans l’interface reste strictement identique en FR et en EN, casse comprise. La capture de référence confirme notamment `SCRATCH`, `BPM`, `GAIN`, `LOW`, `MID`, `HIGH`, `FILTER`, `PITCH`, `CUE`, `IN`, `OUT`, `LOOP`, `Save loop`, `Play both`, `Pause both`, `Auto XF`, `Sync B > A`, `SYNC BPM` et `Master`; la phase 0 vérifie les textes réels dans le code et complète le glossaire. Ne pas étendre cette exception à tout mot anglais par défaut.
- Ressources JSON séparées par responsabilité : interface web dans `locales/web/fr.json` et `locales/web/en.json`; API serveur dans `server/locales/en.json` pour la version initiale. Ne pas partager un même catalogue entre navigateur et serveur; le catalogue serveur reste privé et n’est pas servi par les fichiers statiques.
- Compatibilité `file://` requise pour les deux langues. Le test Chrome local confirme que les scripts classiques se chargent mais que `fetch()`/XHR du JSON local échouent; garder le JSON comme source de vérité et générer des scripts de registre locaux pour ce mode, vérifiés contre les JSON afin d’éviter les traductions dupliquées à la main.
- Les textes de l’interface passent par un module frontend unique (`js/i18n.js`) : `t('section.key', params)`. Les pages déclarent les clés par attributs `data-i18n`, `data-i18n-title`, `data-i18n-aria-label`, `data-i18n-placeholder` et `data-i18n-tooltip`; le module applique les traductions au chargement et au changement de langue.
- Langue choisie persistée dans `localStorage`; à défaut, détection du navigateur parmi les langues supportées, puis repli sur `fr`. Ne jamais persister une valeur non supportée.
- Les réponses API gardent champs métier, statuts, codes et forme JSON inchangés; leurs messages visibles restent en anglais par défaut et proviennent de `server/locales/en.json`. Aucune négociation de langue n’est ajoutée maintenant : le paramètre de requête `language` est reporté à une évolution ultérieure; la langue choisie dans l’interface ne modifie donc pas les messages serveur en v1.
- Ne pas dupliquer les traductions dans les pages, les routes, ni les chaînes de test. Pas de dépendance i18n, de bundler ou de traduction automatique à l’exécution.
- Petit skill de contribution : `skills/add-language/SKILL.md`, checklist courte pour ajouter une locale, et une commande de validation/scaffold dans `package.json`. Le skill donne une procédure reproductible; le validateur, et non le skill seul, bloque les clés manquantes ou superflues.

## Phases et ordre

| Phase | Risque | Livrable | Verrou de sortie |
|---|---|---|---|
| 0. Inventaire | Faible | Cartographie des pages, chaînes UI, points d’entrée JS, routes et formats de réponses | Surfaces web et API inventoriées; chaînes visibles et messages API distingués sans modifier le comportement |
| 0.5. Résumé anglais des commentaires d’entrée | Faible | Résumés courts bilingues dans les pages produit et leurs bootstraps JS | Changements limités aux commentaires; résumé anglais ajouté sans supprimer/altérer les commentaires français ni le code |
| 1. Contrat des ressources | Moyen | JSON web FR/EN et JSON serveur EN dans des répertoires distincts | Contrôle séparé des catalogues web, validité du catalogue serveur et présence de toutes ses clés API |
| 2. Moteur frontend et choix de langue | Moyen | `js/i18n.js`, sélecteur, persistance et mise à jour dynamique | Tests : détection, persistance, fallback FR, interpolation, changement à chaud et chargement des JSON en HTTP(S) comme en `file://` |
| 3. Raccordement des pages | Moyen | Traduction de l’interface produit, en priorité les tooltips/infobulles et textes accessibles, sans modifier les libellés DJ déjà en anglais | Parcours FR/EN sur `index.html` et `sequencer.html`; aucun tooltip utilisateur créé par l’application ne reste en français en EN; aucun texte UI manquant |
| 4. Messages API anglais par défaut | Moyen | Messages API extraits dans `server/locales/en.json`, sans négociation de langue | Tests confirment messages anglais et contrat/status/codes inchangés; aucun paramètre `language` accepté en v1 |
| 5. Skill et garde-fous | Faible | `skills/add-language/SKILL.md` et validation/scaffold des catalogues concernés | Ajout d’une locale web de test validé; contrôle distinct des ressources web et serveur |
| 6. Régression et documentation | Moyen | Tests complets, aide du sélecteur et documentation | `npm test`, vérifications syntaxiques et parcours manuel FR/EN réussis |
| 7. Commentaires du code en anglais | Moyen | Passe séparée sur les commentaires rédigés dans les sources maintenues | Diff limité aux commentaires; tests et syntaxe inchangés; vendor/générés exclus |

## Détail d’exécution

### Phase 0 — Inventorier avant d’éditer

1. Relever les pages HTML et leurs scripts, l’ordre de chargement et les libellés injectés par JavaScript.
2. Inventorier explicitement chaque tooltip/infobulle et description accessible : attributs HTML `title`, `data-tooltip` et `aria-label`, plus leurs équivalents assignés ou modifiés en JavaScript; distinguer le texte explicatif de l’étiquette visible. Pour les contrôles DJ, conserver exactement le libellé anglais déjà visible, mais traduire séparément les tooltips/ARIA actuellement en français.
3. Cartographier les réponses des routes API : séparer les données métier des messages lisibles par l’utilisateur. Les erreurs existantes doivent conserver leur statut HTTP et leurs champs contractuels.
4. Repérer CSP/allowlist statique et tests qui vérifient les textes ou les réponses. Confirmer la convention de modules Node avant de partager le chargeur JSON entre serveur et navigateur.

### Phase 0.5 — Ajouter un résumé anglais aux commentaires d’entrée

- Première tranche de commentaire bilingue, sans toucher aux chaînes visibles : ajouter un court résumé anglais dans `index.html`, `sequencer.html`, `js/app.js` et `js/sequencer-app.js`.
- Le résumé décrit la responsabilité de la page/module et ses limites principales; il ne remplace pas encore les commentaires français détaillés.
- Garder les termes DJ déjà en anglais tels quels et ne modifier aucune instruction, sélecteur, texte UI ni comportement.
- Valider que le diff de ces quatre fichiers ne contient que des commentaires; lancer `npm run check:syntax` et `npm test`.
- [x] Résumés anglais bilingues ajoutés dans `index.html`, `sequencer.html`, `js/app.js` et `js/sequencer-app.js`; commentaires français détaillés conservés.

### Phase 1 — Définir et remplir les JSON


- Les catalogues web (`locales/web/fr.json`, `locales/web/en.json`) sont organisés par domaine/page (`common`, `header`, `deck`, `playlist`, `search`, `errors`). Utiliser des clés stables, non indexées sur une phrase française.
- [x] Première tranche des JSON web créée pour le sélecteur, l’en-tête du mixer et le titre/retour du séquenceur; registres `file://` générés et contrôlés par `npm run i18n:check`. Les autres libellés de page restent à inventorier/traduire.
- FR est la référence web; EN doit couvrir exactement les mêmes clés. La parité et les placeholders sont vérifiés uniquement entre les locales web.
- Le catalogue serveur `server/locales/en.json` contiendra les traductions anglaises des messages API visibles. L’inventaire vérifié trouve actuellement plusieurs messages en français, notamment dans `server/middleware.js:45–56`, `server/routes/audio.js:59–90` et `server/routes/youtube.js:22,49–50`; la migration vers l’anglais modifiera leur texte, mais pas leur contrat.
- Les valeurs des contrôles DJ déjà en anglais restent identiques en FR/EN; le validateur web vérifie le glossaire approuvé en phase 0 (`Play`, `Stop`, `Pause`, GAIN/LOW/MID/HIGH/FILTER/PITCH, CUE/IN/OUT/LOOP et libellés de mix concernés).
- Accepter l’interpolation de paramètres nommés (`{{title}}`) avec échappement sûr lors d’un rendu HTML. Ne pas utiliser de HTML fourni par les JSON; pour les rares chaînes riches, privilégier plusieurs éléments DOM plutôt que `innerHTML`.
- Le fallback d’interface reste `fr`; toute clé web manquante est signalée par les tests et le validateur. Le serveur utilise uniquement son catalogue `en` en v1.

### Phase 2 — Service frontend

- Exposer une petite API stable : `I18n.init()`, `I18n.t(key, params)`, `I18n.setLanguage(code)`, `I18n.getLanguage()`, `I18n.apply(root)`, `I18n.bindText(node, key, params)` pour lier un texte dynamique à sa clé/paramètres, et `I18n.bindAttribute(node, attribute, key, params)` pour les attributs dynamiques; émettre un événement de changement pour les composants dynamiques.
- En HTTP(S), charger `locales/web/<code>.json` depuis une route statique autorisée; exclure strictement `server/locales/`. En `file://`, charger `locales/web/generated/<code>.js`, produit par `scripts/generate-i18n-file-resources.js` à partir du même JSON; `npm run i18n:check` détecte tout registre périmé.
- Le sélecteur et les deux langues restent disponibles en HTTP(S) et en `file://`; ne pas masquer le sélecteur ni intégrer une seconde copie manuelle des catalogues dans les pages.
- Le sélecteur affiche les noms de langues dans leur forme native (« Français », « English »), reste accessible au clavier et annonce son libellé avec `aria-label` traduit.
- Mettre à jour `lang` sur l’élément `<html>` et rafraîchir les textes statiques et les vues déjà rendues sans recharger la page. Les données ou pistes chargées ne sont ni effacées ni rechargées.
- [x] Première tranche branchée sur les deux pages : sélecteur persistant, application aux titres/outils de l’en-tête, changement sans rechargement, JSON via route HTTP et registre généré chargé à la demande en `file://`.

### Phase 3 — Traduire toutes les surfaces

- [x] Passe prioritaire terminée : les tooltips HTML recensés initialement sur `index.html` et `sequencer.html` sont liés à des clés des catalogues; les valeurs françaises redondantes ont été retirées du markup pour que les JSON restent la source de traduction. Les tooltips dynamiques des decks, recherche, playlist, lecture en cours, sauvegarde locale et séquenceur utilisent `I18n.bindAttribute`. Les noms/titres de fichiers et pistes fournis par l’utilisateur restent des données, pas des libellés à traduire.
- [x] Tranche suivante réalisée : en-tête commun (alerte de repli) et modal Paramètres en FR/EN, y compris onglets, API key, modes, crossfade, mix playlist, paramètres serveur et retours d’état dynamiques. Les textes traduisibles du markup ne gardent pas de copie française; les libellés DJ anglais restent identiques.
- Déclarer les tooltips statiques par `data-i18n-title` / `data-i18n-tooltip` et leurs noms accessibles par `data-i18n-aria-label`; les textes dynamiques utilisent `I18n.bindText(node, key, params)` et les attributs dynamiques `I18n.bindAttribute(node, attribute, key, params)`, qui conservent clé/paramètres pour le changement de langue.
- Ne pas traduire le libellé visible DJ déjà en anglais pour corriger son tooltip français : les deux surfaces ont des clés/règles séparées.
- Verrou de sortie tooltip : test statique qui échoue sur tout `title`/`data-tooltip` non localisé dans les pages produit, tests de changement FR→EN pour les tooltips statiques et dynamiques, et aucun texte français écrit par l’application restant dans un tooltip en EN.
- Poursuivre la migration avec les surfaces propres aux decks, à la recherche, à la playlist et aux paramètres restants.
- Dans les modules JS, remplacer les chaînes littérales UI par `I18n.t(...)`; pour HTML, utiliser les attributs de traduction définis dans le contrat.
- Couvrir aussi les chaînes créées après interaction : erreurs, confirmations, états de chargement, contenu dynamique, dialogues et labels accessibles.
- Garder intactes les chaînes externes (titres/artistes de pistes, noms propres, URLs, identifiants et valeurs de configuration), sauf demande produit explicite.
- Pour les contrôles DJ, tout libellé qui est déjà en anglais reste strictement identique, casse comprise, en FR comme en EN; cela couvre notamment les libellés de la capture (`GAIN`, `LOW`, `MID`, `HIGH`, `FILTER`, `PITCH`, `CUE`, `IN`, `OUT`, `LOOP`, `Save loop`, `Play both`, `Pause both`, `Auto XF`, `Sync B > A`, `SYNC BPM`, `Master`, `SCRATCH`, `BPM`) et `Play`, `Stop`, `Pause`. Ne traduire que les libellés actuellement français.

### Phase 4 — Messages API en anglais par défaut

- Extraire les messages API visibles, y compris erreurs de routes, erreurs d’extraction et libellés de progression (`/api/progress`), dans `server/locales/en.json`; conserver codes, statuts HTTP, clés JSON et formes de réponse.
- Charger ce catalogue côté serveur uniquement; ne pas exposer son chemin via les fichiers statiques et ne pas le fusionner avec les JSON web.
- Le serveur doit répondre en anglais en v1. Le code actuel renvoie toutefois plusieurs messages en français; les extraire et les traduire dans `server/locales/en.json` changera le texte visible, mais pas les statuts, codes, clés ni formes de réponse.
- Ne pas ajouter `Accept-Language`, de paramètre `language`, ni faire dépendre les réponses de la langue choisie dans l’interface.
- Préserver les valeurs métier et données externes (titres, noms, URLs). Les codes machine restent le contrat destiné aux tests et à la logique client.
- Résoudre les erreurs via des clés internes stables ou une table code→clé; ne pas renvoyer directement des messages persistés/cachés ni des textes arbitraires d’exception, qui peuvent rester en français ou changer selon la source.
- Vérifier sur les routes inventoriées que les messages sont effectivement résolus depuis le catalogue anglais et que le statut, le code, le schéma et le comportement restent identiques.

Une évolution ultérieure pourra ajouter un paramètre de requête `language`, un catalogue serveur par locale et des tests de fallback. Elle est hors de la première livraison.

### Phase 5 — Petit skill malin pour une nouvelle langue

Créer `skills/add-language/SKILL.md`, concis et opératoire. Il doit demander à l’agent/contributeur de :

1. choisir un code BCP 47 pris en charge pour l’interface web et l’ajouter à sa liste autorisée;
2. copier la structure de `locales/web/fr.json` vers `locales/web/<code>.json`, traduire les valeurs et conserver clés, paramètres et types;
3. ajouter le nom natif au sélecteur et couvrir le chargement/persistance dans les tests web;
4. conserver exactement, casse comprise, chaque libellé DJ/audio déjà en anglais, notamment les libellés de la capture et `Play`, `Stop`, `Pause`; seuls les textes actuellement français sont traduits;
5. ne pas créer de ressource serveur pour cette seule locale et ne pas envoyer `language` à l’API : en v1, le serveur demeure en anglais;
6. exécuter `npm run i18n:build:file` pour générer les registres nécessaires à `file://`, puis `npm run i18n:check` (et, si retenu, `npm run i18n:add:web -- <code>` sans écraser un fichier existant);
7. vérifier placeholders, attributs accessibles et rendu dans les pages; lancer les tests ciblés puis `npm test`.

Quand la négociation API sera demandée, étendre le skill séparément : ajouter `server/locales/<code>.json`, la prise en charge du paramètre `language` et ses tests de fallback, sans réutiliser les fichiers web.

Le validateur compare récursivement les clés uniquement entre `locales/web/fr.json` et les autres catalogues web, vérifie valeurs non vides, placeholders et libellés DJ invariants; il contrôle séparément que `server/locales/en.json` est valide et contient chaque clé serveur référencée. Il ne compare pas les clés des deux répertoires entre elles, ne juge pas la qualité des traductions et refuse les codes invalides ou l’écrasement par un scaffold.

### Phase 6 — Régression

- Tests du module web en environnement DOM simulé : locale initiale, sélection persistée, détection navigateur, locale/clés inconnues, placeholders, changement de langue et attributs `lang`/`data-i18n`; vérifier que les libellés DJ déjà en anglais gardent texte et casse en FR/EN.
- [x] Audit de sortie des tooltips : les déclarations `data-i18n-title`, `data-i18n-tooltip` et `data-i18n-aria-label` des pages produit sont vérifiées contre les deux catalogues; les tooltips créés en JavaScript utilisent les clés et paramètres du module. Les tests vérifient le rendu FR→EN et laissent les titres/noms de pistes fournis par les sources inchangés.
- Tests des routes serveur : messages issus du catalogue anglais, statuts, codes et données inchangés; la langue web ne modifie pas la réponse API.
- Recherche de chaînes UI visibles restantes dans les pages et modules; ne pas confondre texte d’interface, données externes, logs et commentaires de code.
- Parcours manuel FR/EN des deux pages produit en HTTP(S), y compris textes longs, playlist, dialogues et lecteurs d’écran; vérifier également en `file://` le changement de langue et le chargement des mêmes JSON web.
- Commandes prévues : `npm run i18n:check`, vérifications syntaxiques du projet et `npm test`. Confirmer les scripts réellement présents avant de les lancer.

### Phase 7 — Traduire les commentaires de code en anglais

- Après stabilisation et validation de l’i18n, faire une passe distincte sur les commentaires rédigés en français dans le code source maintenu : frontend, serveur, scripts et tests maintenus.
- Traduire les commentaires vers un anglais technique clair sans modifier le code exécutable, les chaînes UI, les données, noms d’API ou documentation utilisateur.
- Préserver le sens, les avertissements de sécurité et les contraintes audio; supprimer seulement les commentaires devenus faux, après vérification de leur contenu.
- Exclure les dépendances tierces/vendored (notamment `js/vendor/tone.js`), fichiers générés, minifiés et snapshots externes. Ne pas réécrire les commentaires déjà en anglais.
- Vérifier un diff limité aux commentaires, puis `npm run check:syntax` et `npm test`; aucun changement de comportement ne doit apparaître.

## Hors v1

- Paramètre API `language` pour obtenir les messages serveur dans une autre langue : reporté à une évolution ultérieure; en v1, le serveur répond en anglais depuis son propre catalogue JSON.
- Traduction automatique ou appels à un service tiers : qualité non garantie, dépendance réseau et risque de divulgation de textes/données.
- Localisation des titres de pistes et contenus fournis par YouTube/SoundCloud : ce ne sont pas des chaînes UI contrôlées par l’application.
- Formats régionaux avancés (monnaies, unités, pluriels complexes) : à traiter lorsqu’un écran en a effectivement besoin, via `Intl`, sans alourdir le contrat initial.

## Retour arrière

Chaque phase est isolable par commit : revenir sur le raccordement web restaure les textes français; retirer le sélecteur et le module laisse le contenu FR historique; revenir sur l’extraction des messages restaure les messages serveur intégrés en anglais. Le paramètre API `language` est absent de la v1 et ne nécessite donc aucun rollback. La phase de commentaires est un commit séparé et ne change pas le comportement; ne jamais supprimer les codes machine ni les champs d’API.
