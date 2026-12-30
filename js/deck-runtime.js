/* English summary: Single record of which playlist entry each deck holds. */
/* js/deck-runtime.js — « Qui joue quoi », en un seul endroit
 *
 * Deux voies, un enregistrement chacune : la clé de l'entrée chargée
 * (`yt:<id>`, `sc:<id>`, `local:<chemin>`), la plage demandée (`span`) et le
 * propriétaire de la lecture (`owner`, pour les phases suivantes). La popup, le
 * mix et la lecture lisent ce même enregistrement : plus de détection parallèle
 * par module, plus de cache d'affichage concurrent
 * (`QueuePanel.state.nowPlaying`), plus de rapprochement par titre.
 *
 * Deux responsabilités, et deux seulement :
 *   - la CLÉ de l'entrée portée par la voie (`set`, `ownerOf`, `next`), nourrie
 *     par `updateNowPlaying` (app.js) — seul traducteur des champs média ;
 *   - la SOURCE de la voie (`setSource`) : `sourceKind`, `videoIds`,
 *     `videoInfo`, `localFiles`, `localQueuePaths` ne changent plus qu'ici.
 *     Trois modules les recopiaient à la main ; un champ oublié laissait une
 *     voie se dire « locale » en portant un id YouTube.
 * Une voie qui joue autre chose qu'une entrée de playlist porte une clé vide.
 *
 * Contrat : `window.DeckRuntime = { keyOf, set, get, find, ownerOf, clear,
 * setSource, onChange }`.
 */

'use strict';

(function () {
  'use strict';

  var DECKS = ['A', 'B'];
  var state = { A: empty(), B: empty() };
  // Une seule souscription : la popup repeint ses lignes. Aucun module ne
  // s'abonne pour son compte, donc aucun ordre de notification à deviner.
  var listener = null;

  function empty() {
    // `next` : pointeur vers la suite à jouer, posé par la lecture quand le
    // propriétaire est `chain`. C'est l'enchaînement qui devient une propriété
    // de la voie, au lieu d'un état parallèle tenu par l'application.
    return { key: '', span: null, owner: '', next: null };
  }

  function isDeck(deck) { return deck === 'A' || deck === 'B'; }

  // Identité d'une entrée : le chemin relatif pour un MP3 local, l'id pour une
  // référence distante. Implémentation UNIQUE — `QueuePanel.entryKey` et le mix
  // s'y rapportent. Deux entrées de même titre et de même id mais de chemins
  // différents sont deux entrées distinctes : la clé suit le support.
  function keyOf(source) {
    if (!source) return '';
    if (source.src === 'local') return source.path ? 'local:' + source.path : '';
    if (!source.id) return '';
    return (source.src === 'sc' ? 'sc:' : 'yt:') + source.id;
  }

  function notify(deck) {
    if (typeof listener !== 'function') return;
    try { listener(deck); } catch (err) {
      if (window.console) console.warn('deck-runtime: notification impossible — ' + (err && err.message ? err.message : err));
    }
  }

  // Fusionne un état partiel. Une clé neuve efface la plage et le propriétaire
  // de l'ancienne source : ils décrivaient l'entrée précédente.
  function set(deck, patch) {
    if (!isDeck(deck) || !patch) return get(deck);
    var next = state[deck];
    if (patch.key !== undefined && patch.key !== next.key) {
      next = empty();
      next.key = String(patch.key || '');
    }
    if (patch.span !== undefined) next.span = patch.span || null;
    if (patch.owner !== undefined) next.owner = String(patch.owner || '');
    if (patch.next !== undefined) next.next = patch.next || null;
    state[deck] = next;
    notify(deck);
    return get(deck);
  }

  function get(deck) {
    if (!isDeck(deck)) return empty();
    var current = state[deck];
    return {
      key: current.key,
      span: current.span ? { from: current.span.from, to: current.span.to } : null,
      owner: current.owner,
      next: current.next ? Object.assign({}, current.next) : null,
    };
  }

  function find(key) {
    if (!key) return '';
    for (var i = 0; i < DECKS.length; i += 1) {
      if (state[DECKS[i]].key === key) return DECKS[i];
    }
    return '';
  }

  function ownerOf(deck) { return get(deck).owner; }

  function clear(deck) {
    if (!isDeck(deck)) return;
    state[deck] = empty();
    notify(deck);
  }

  // ===== Source d'une voie : un seul écrivain =====
  // Les cinq champs qui décrivent ce qu'une voie PORTE changent ici, nulle part
  // ailleurs :
  //   setSource('A', { kind: 'youtube',    id, info })
  //   setSource('A', { kind: 'soundcloud', id })      // id = URL du morceau
  //   setSource('A', { kind: 'local', file, path, name, info })
  // `updateNowPlaying` reste le seul à traduire ces champs en clé : ce module
  // ne devine jamais « qui joue quoi » à leur place.
  function setSource(deck, source) {
    var st = window.state;
    if (!isDeck(deck) || !st) return '';
    var src = source || {};
    var local = src.kind === 'local';
    var kind = local ? 'local' : (src.kind === 'soundcloud' ? 'soundcloud' : 'youtube');
    st.sourceKind[deck] = kind;
    st.videoIds[deck] = local ? '' : String(src.id || '');
    st.videoInfo[deck] = src.info
      ? Object.assign({ id: local ? '' : String(src.id || '') }, src.info)
      : null;
    st.localFiles[deck] = local
      ? (src.file || (src.name ? { name: String(src.name) } : null))
      : null;
    st.localQueuePaths[deck] = local && src.path ? String(src.path) : '';
    return kind;
  }

  function onChange(fn) { listener = typeof fn === 'function' ? fn : null; }

  window.DeckRuntime = {
    keyOf: keyOf,
    set: set,
    get: get,
    find: find,
    ownerOf: ownerOf,
    clear: clear,
    setSource: setSource,
    onChange: onChange,
  };
})();
