# Playlist volumineuse — rendu par fenêtre

Constat (Windows 11, playlist de 1 500 audios) : la popup `♫ Playlist` bloquait le
navigateur au point que Chrome affichait « la page ne répond pas ».

Mesure sur une machine rapide, avant correction : ouvrir la popup construisait
**1 500 lignes et 21 000 nœuds** en un seul passage synchrone, **≈ 440 ms** de thread
principal. Sur un poste plus modeste, ce même passage prend plusieurs secondes et,
répété (rafraîchissement, filtre, retour sur la piste en cours), suffit à figer la page.

## Ce qui a changé dans `js/queue-panel.js`

| Règle | Détail |
|---|---|
| Fenêtre de 120 lignes | `ROW_CHUNK = 120`. `render()` ne construit que `[windowStart, rendered)`. |
| Défilement vers le bas | une tranche de plus (`extendOnScroll`). |
| Défilement vers le haut | la tranche précédente est insérée avant la première ligne, avec compensation de `scrollTop` pour que le contenu ne saute pas. |
| Filtre | `visiblePositions()` calcule les correspondances sur `state.keys`, **jamais sur le DOM** : chercher la 1 500ᵉ entrée ne construit pas les 1 499 autres. Le compteur annoncé reste complet (« 1 / 1500 »). |
| Suivre la piste en cours | `followPlayingRow` ouvre la fenêtre **autour** de la piste (5 lignes avant) au lieu de construire tout ce qui la précède. |
| Déclencheur | écouteur `scroll` (passif) plutôt qu'`IntersectionObserver` : il ne dépend d'aucun repaint et reste vérifiable sous jsdom. |

Résultats mesurés après correction, même playlist de 1 500 entrées : **120 lignes /
1 681 nœuds** à l'ouverture, 240 après défilement, 6 lignes quand la fenêtre s'ouvre
sur la dernière piste, et « 1 / 1500 » pour un filtre qui ne trouve qu'une entrée.

## Pochettes : pourquoi elles arrivaient après les titres

Le titre d'une entrée vient de `cache/queue.json` : il est déjà en mémoire quand la
ligne se construit. La pochette d'un MP3 local, elle, **est dans le fichier** (frame
`APIC` du tag ID3) : il faut lire un morceau du fichier (Range 0–256 Ko), parser le
tag, puis créer un `blob:` — une opération asynchrone par morceau, forcément distincte
du rendu du titre.

Le choix qui rendait l'attente visible était autre : la lecture n'était déclenchée que
pour les lignes **peintes** (`IntersectionObserver`, marge 300 px), à **3 lectures
simultanées**, avec `loading="lazy"` sur des images déjà en mémoire. Résultat : les
pochettes des lignes hors écran n'étaient jamais demandées ; elles apparaissaient au fil
du défilement, une vague de trois à la fois.

Or la lecture est bon marché — mesuré sur 100 MP3 réels du cache : **médiane 12 ms,
toutes en 23 ms**, pochette moyenne 13,6 Ko. D'où la règle actuelle :

| Avant | Après |
|---|---|
| pochette demandée quand la ligne est peinte | demandée **à la construction** de la ligne |
| 3 lectures simultanées | 6 |
| `loading="lazy"` sur un `blob:` | `lazy` seulement pour une URL distante (`thumbnailUrl`) |

Comme la fenêtre est bornée à 120 lignes, « toutes les lignes construites » reste un
volume connu : 120 pochettes. Mesuré en navigateur avec 20 ms par pochette (coût d'une
lecture locale réaliste) : **les 120 images sont présentes à 400 ms**, dont 5 seulement
sont visibles à l'écran. Aucune requête n'est faite pour les 1 380 entrées non
construites.

## Tests

`tests/test_queue_chunk.js` (jsdom) : 120 lignes à l'ouverture, 120 pochettes demandées
aussitôt puis 240 après défilement, extension par défilement, filtre qui ne construit qu'une correspondance hors première tranche, saut
vers la dernière piste borné, compteur filtré calculé hors DOM.

Deux assertions de `tests/test_queue_panel.js` ont été alignées sur ce modèle : une
liste filtrée ne contient **que** les lignes correspondantes (avant, toutes les lignes
étaient construites puis masquées), et rejoindre la piste en cours choisit une fenêtre
au lieu de tout rendre.

## À ne pas refaire

- Ne pas revenir à un rendu complet « parce que c'était simple » : la lenteur ne se voit
  pas sur 4 entrées de test, elle se voit sur 1 500 fichiers réels sous Windows.
- Ne pas remplacer le compteur filtré par un recomptage du DOM : avec une fenêtre, le
  DOM ne contient qu'une partie de la liste.
