# Retours à l'utilisateur : jamais de dialogue bloquant

Règle : aucune confirmation informative ne passe par `window.alert()`. Une alerte
bloquante exige un clic pour une information déjà visible ailleurs — « Playlist
reconstruite depuis le dossier : 269 pistes, playlist.json mis à jour » s'affichait
alors que la liste venait de se remplir sous les yeux.

## Ce qui a remplacé l'alerte

`#queue-notice` (dans la popup `♫ Playlist`, au-dessus de l'état du mix) :

- `<p role="status" aria-live="polite">`, masqué par défaut, alimenté par
  `folderNotice()` dans `js/queue-panel.js` ;
- disparaît seul au bout de 6 s (`NOTICE_MS`), ou au clic ;
- un avis de même texte se réaffiche comme un avis neuf (le texte est vidé avant
  d'être réécrit) : deux dossiers enchaînés produisent bien deux avis.

Les cinq messages du dossier (reconstruction, dossier vide, `playlist.json` non
écrit, synchronisation serveur non confirmée, lecture du dossier impossible) sont
tous passés en ligne de statut. Aucun autre `window.alert()` ne reste dans `js/`.

## Dialogues conservés, et pourquoi

| Emplacement | Type | Motif |
|---|---|---|
| `js/sequencer-presets.js` | `confirm` | supprime un préréglage : action destructrice, sans retour |
| `js/deck-controls.js`, `js/search.js` | `confirm` | ouvre un onglet externe (YouTube) : sortie de l'app |

Une confirmation d'action destructrice ou de sortie de l'application reste une
décision de l'utilisateur au moment même ; une information de résultat, non.

## Preuve

`tests/test_queue_panel.js` : `window.alert` est compté et doit rester à **0** ; un
observateur du DOM enregistre chaque avis, comme avant avec les alertes ; un clic
referme l'avis. Mesuré en navigateur : la ligne de statut s'affiche (21–36 px de
haut), le clic la masque (0 px), aucun dialogue ouvert.
