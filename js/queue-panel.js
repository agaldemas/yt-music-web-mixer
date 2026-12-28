/* English summary: Render server queues and scan folder playlists in the browser before replacement. */
/* queue-panel.js — Vue playlist (popup partagée)
 *
 * Source habituelle : GET /api/queue. `📁 Depuis dossier` construit d'abord les
 * entrées en mémoire dans le navigateur, puis remplace la playlist serveur une
 * fois le scan terminé. `⬇ Save` reste un export JSON distinct.
 *
 * Aucune donnée n'est injectée en HTML : titres, artistes et URL de vignette
 * passent par textContent / attributs, jamais par innerHTML.
 */
(function () {
  'use strict';

  var POLL_MS = 3000;
  var MOBILE_QUEUE_STORAGE_KEY = 'ytwm.mobileQueue.v1';
  // Le filtre de recherche survit à la fermeture de la popup : il est relu à
  // l'initialisation puis à chaque ouverture, et n'est jamais remis à zéro
  // sans que l'utilisateur efface lui-même le champ (✕ ou Échap).
  var QUERY_STORAGE_KEY = 'ytwm.queueQuery.v1';
  // Ordre aléatoire : mode + graine du tirage. Persisté pour qu'un rechargement
  // de la page ne change pas la « suite » annoncée par « >> » et les bandeaux.
  var SHUFFLE_STORAGE_KEY = 'ytwm.queueShuffle.v1';
  var state = {
    items: [],
    count: 0,
    totals: null,
    ephemeral: false,
    open: false,
    loading: false,
    timer: null,
    inflight: null,
    pendingRefresh: false,
    folderOperation: null,
    onPlayItem: null,
    // Recherche : filtre d'affichage seulement (state.items n'est jamais modifié).
    query: '',
    // Ordre aléatoire (bouton 🔀) : ne trie jamais `state.items`, seulement
    // l'ordre de lecture des entrées jouables. La graine rend le tirage stable
    // tant que le mode n'est pas relancé.
    shuffle: false,
    shuffleSeed: 0,
    keys: [],
    totalsBase: '',
    // Clé de l'entrée chargée sur chaque voie : sert à surligner sa ligne.
    nowPlaying: { A: null, B: null },
    // Ligne déjà amenée à l'écran : « position:alignement ». Évite de replacer
    // la liste à chaque tick du mix ; la clé garde l'alignement pour qu'une
    // ouverture puisse rejouer la même ligne en tête de liste.
    followKey: '',
    // Champ de recherche verrouillé : vrai tant que le mix tourne (son
    // périmètre est un instantané pris au démarrage).
    searchLocked: false,
    // Fenêtre réellement construite dans le DOM [windowStart, rendered) sur les
    // positions qui passent le filtre. Une playlist de 1 500 entrées ne doit
    // jamais produire 21 000 nœuds d'un coup : le navigateur y perd la main.
    windowStart: 0,
    rendered: 0,
    // Minuteur de l'avis affiché dans la popup (dossier) : un seul à la fois.
    noticeTimer: null,
    matchCount: 0,
    positions: [],
    signature: null,
    listeners: [],
  };
  var els = { root: null, body: null, totals: null, openBtn: null, openCount: null,
    search: null, searchClear: null, searchCount: null, includeVisible: null,
    next: null, shuffle: null,
    infoModal: null, infoList: null, infoMore: null, infoArtwork: null,
    infoSubtitle: null, infoDescription: null, infoDescriptionBody: null,
    infoIdentify: null };
  var infoState = { token: 0, item: null };

  // Rendu par tranches. 1 500 entrées = 21 000 nœuds et ~440 ms de thread
  // principal sur une machine rapide ; sur un poste modeste c'est la page qui
  // ne répond plus. On construit ROW_CHUNK lignes, et la sentinelle de fin de
  // liste en ajoute ROW_CHUNK de plus quand elle entre dans la zone visible.
  var ROW_CHUNK = 120;

  // Formats audio locaux qui ouvrent le popup d'identification. La liste vit
  // dans `js/audio-info.js` ; sans ce module, on retombe sur le MP3.
  function isLocalAudio(name) {
    if (window.AudioInfo && typeof window.AudioInfo.isAudioFile === 'function') return window.AudioInfo.isAudioFile(name);
    return /\.mp3$/i.test(String(name || ''));
  }

  function api() { return window.LocalAPI; }

  function available() {
    return !!(api() && typeof api().available === 'function' && api().available());
  }

  // Même format que le transport DJ : M:SS, H:MM:SS au-delà d'une heure.
  function fmtTime(sec) {
    var s = Number(sec);
    if (!isFinite(s) || s < 0) s = 0;
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var ss = String(Math.floor(s % 60)).padStart(2, '0');
    var mm = h > 0 ? String(m).padStart(2, '0') : String(m);
    return h > 0 ? (h + ':' + mm + ':' + ss) : (mm + ':' + ss);
  }

  // ===== Recherche (filtre de périmètre) =====
  // Une entrée est trouvée par son titre, son artiste/uploader, son nom de
  // fichier, son chemin relatif ou son identifiant (ID YouTube / SoundCloud).
  // Chaque terme saisi doit apparaître (ET) ; insensible à la casse et aux
  // accents. `state.items` n'est jamais tronqué : l'export JSON, le badge et
  // les index de suppression restent ceux de la playlist complète. En revanche
  // le filtre définit ce qui est joué — mix automatique, bouton « >> » et
  // bandeaux Playlist ne sortent jamais des lignes affichées.

  function normalizeSearch(text) {
    var value = String(text === undefined || text === null ? '' : text).toLowerCase();
    if (typeof value.normalize === 'function') {
      value = value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    }
    return value;
  }

  // Nom du fichier audio d'une entrée locale (« CD1/01 - Intro.mp3 » → « 01 - Intro.mp3 »).
  // Le chemin relatif complet n'est affiché que dans la fiche du morceau.
  function fileNameOf(item) {
    var source = item && (item.path || item.fileName || item.id);
    var value = String(source === undefined || source === null ? '' : source);
    if (!value) return '';
    return value.split('/').pop();
  }

  // Ressource fork macOS (._morceau.mp3) : extension audio, contenu jamais
  // lisible. Le serveur les écarte déjà (server/queue-store.js) ; ce filtre
  // couvre le cas d'un serveur lancé avant cette règle.
  function isAppleDoublePath(value) {
    var base = String(value || '').split('/').pop();
    return base.indexOf('._') === 0;
  }

  function isAppleDoubleItem(item) {
    return !!item && item.src === 'local' && isAppleDoublePath(item.path || item.id);
  }

  function searchKey(item) {
    var parts = [item.title, item.uploader, item.path, item.id];
    if (item.path) parts.push(String(item.path).split('/').pop());
    return normalizeSearch(parts.filter(Boolean).join(' '));
  }

  function queryTerms() {
    var q = normalizeSearch(state.query).trim();
    return q ? q.split(/\s+/).filter(Boolean) : [];
  }

  function matchesKey(key, terms) {
    for (var i = 0; i < terms.length; i++) {
      if (key.indexOf(terms[i]) === -1) return false;
    }
    return true;
  }

  // Entrée retenue par le filtre de la popup. Le filtre ne masque pas
  // seulement des lignes : c'est le périmètre de travail, donc celui du mix
  // (« Lancer le mix »), du bouton « >> » et des bandeaux Playlist. Sans
  // requête, toute la playlist est retenue.
  function matchesQuery(item) {
    if (!item) return false;
    var terms = queryTerms();
    return !terms.length || matchesKey(searchKey(item), terms);
  }

  function currentQuery() {
    return String(state.query === undefined || state.query === null ? '' : state.query).trim();
  }

  // ===== Ordre aléatoire (bouton 🔀) ======================================
  // Le mode ne touche jamais `state.items` : il ne change que l'ordre de
  // lecture des entrées jouables (mix automatique, « >> », bandeaux Playlist).
  // Le tirage est déterministe — graine persistée + rang calculé par clé — donc
  // deux appels successifs annoncent la même « suite », et l'ajout d'un morceau
  // ne remélange pas toute la liste.

  function readStoredShuffle() {
    try {
      var raw = window.localStorage.getItem(SHUFFLE_STORAGE_KEY);
      if (!raw) return null;
      var saved = JSON.parse(raw);
      if (!saved || typeof saved !== 'object') return null;
      var seed = Number(saved.seed);
      return { on: saved.on === true, seed: Number.isFinite(seed) ? (seed >>> 0) : 0 };
    } catch (_) { return null; }
  }

  function storeShuffle() {
    try {
      window.localStorage.setItem(SHUFFLE_STORAGE_KEY,
        JSON.stringify({ on: state.shuffle, seed: state.shuffleSeed }));
    } catch (_) { /* stockage refusé ou plein : le mode reste en mémoire */ }
  }

  // FNV-1a 32 bits : un rang stable pour une graine et une clé données.
  function shuffleRank(key, occurrence) {
    var text = state.shuffleSeed + '|' + key + '|' + occurrence;
    var hash = 2166136261;
    for (var i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = (hash * 16777619) >>> 0;
    }
    return hash;
  }

  function isShuffled() { return state.shuffle === true; }

  // Entrées jouables (cochées ET retenues par le filtre), positions croissantes.
  function playablePositions(items) {
    var pool = items || state.items;
    var list = [];
    for (var i = 0; i < pool.length; i += 1) {
      var item = pool[i];
      if (item && item.included !== false && matchesQuery(item)) list.push(i);
    }
    return list;
  }

  // Ordre de lecture des positions fournies : aléatoire stabilisé quand le mode
  // est actif, croissant sinon. Partagé avec `PlaylistMix.plan()`, pour que le
  // mix automatique lise exactement dans le même ordre que « >> ».
  function orderPositions(positions, items) {
    var list = (positions || []).slice();
    if (!state.shuffle || list.length < 2) return list;
    var pool = items || state.items;
    var seen = Object.create(null);
    var ranked = [];
    for (var i = 0; i < list.length; i += 1) {
      var key = itemKey(pool[list[i]]);
      // Doublons autorisés dans la playlist : l'occurrence départage sans
      // dépendre des positions voisines (un retrait ne retourne pas la liste).
      seen[key] = (seen[key] || 0) + 1;
      ranked.push({ position: list[i], rank: shuffleRank(key, seen[key]) });
    }
    ranked.sort(function (a, b) { return a.rank - b.rank || a.position - b.position; });
    return ranked.map(function (entry) { return entry.position; });
  }

  function newShuffleSeed() {
    var seed = Math.floor(Math.random() * 4294967295) >>> 0;
    return seed || 1;
  }

  // Un clic active l'ordre aléatoire avec un nouveau tirage ; le clic suivant
  // rend la playlist à son ordre normal.
  function toggleShuffle() {
    state.shuffle = !state.shuffle;
    if (state.shuffle) state.shuffleSeed = newShuffleSeed();
    storeShuffle();
    notify();
    return state.shuffle;
  }

  function syncShuffleButton() {
    if (!els.shuffle) return;
    els.shuffle.setAttribute('aria-pressed', state.shuffle ? 'true' : 'false');
    var key = state.shuffle ? 'tooltips.playlist.shuffleOn' : 'tooltips.playlist.shuffle';
    if (window.I18n) {
      window.I18n.bindAttribute(els.shuffle, 'title', key);
      window.I18n.bindAttribute(els.shuffle, 'aria-label', key);
    }
  }

  function visiblePositions() {
    if (!els.body) return [];
    return Array.prototype.slice.call(els.body.querySelectorAll('.queue-row:not([hidden])'))
      .map(function (row) { return Number(row.dataset.position); })
      .filter(function (position) { return Number.isInteger(position) && position >= 0; });
  }

  function syncIncludeVisible() {
    if (!els.includeVisible) return;
    var positions = visiblePositions();
    var included = positions.filter(function (position) {
      return state.items[position] && state.items[position].included !== false;
    }).length;
    els.includeVisible.disabled = !positions.length;
    els.includeVisible.indeterminate = included > 0 && included < positions.length;
    els.includeVisible.checked = positions.length > 0 && included === positions.length;
  }

  // Parcourt les lignes déjà rendues : pas de reconstruction, le focus du champ
  // et l'état des boutons restent intacts pendant le rafraîchissement 3 s.
  function applyFilter() {
    if (!els.body) return 0;
    var terms = queryTerms();
    var rows = els.body.querySelectorAll('.queue-row');
    var seen = 0;
    for (var i = 0; i < rows.length; i++) {
      var key = state.keys[Number(rows[i].dataset.position)] || '';
      var match = !terms.length || matchesKey(key, terms);
      rows[i].hidden = !match;
      if (match) seen++;
    }
    // Seules les lignes construites sont comptées ici (rendu par tranches) :
    // le nombre annoncé est celui des entrées qui correspondent réellement.
    var shown = terms.length ? Math.max(seen, state.matchCount || 0) : seen;
    if (els.searchClear) els.searchClear.hidden = !state.query;
    // Nombre d'entrées trouvées, à droite du champ : « 12 / 1274 » pendant un
    // filtre, total seul sans requête. L'en-tête garde le total + la durée.
    if (els.searchCount) {
      var total = state.count || state.items.length;
      els.searchCount.textContent = !state.items.length ? ''
        : (terms.length ? shown + ' / ' + total : String(total));
    }
    if (els.totals) els.totals.textContent = state.items.length ? state.totalsBase : '';
    syncIncludeVisible();
    return shown;
  }

  // Le mix tourne-t-il ? Son périmètre est alors figé : la recherche ne doit
  // plus bouger (voir `syncSearchLock` / `setQuery`).
  function mixRunning() {
    var M = mix();
    var st = M && typeof M.status === 'function' ? M.status() : null;
    return !!(st && st.running);
  }

  // Verrouille le champ de recherche pendant un mix : l'instantané du mix a
  // retenu la liste filtrée au démarrage, et changer le filtre ferait annoncer
  // par « >> » et les bandeaux Playlist une suite que le mix ne jouera pas.
  // Le champ garde sa valeur (le périmètre du mix) et redevient actif à l'arrêt.
  function syncSearchLock(locked) {
    if (state.searchLocked === locked) return;
    state.searchLocked = locked;
    if (els.search) {
      els.search.disabled = locked;
      if (window.I18n) {
        if (locked) window.I18n.bindAttribute(els.search, 'title', 'tooltips.playlist.searchLocked');
        else {
          els.search.removeAttribute('title');
          els.search.removeAttribute('data-i18n-title');
        }
      }
    }
    if (els.searchClear) els.searchClear.disabled = locked;
  }

  // Filtre mémorisé : une chaîne vide est une absence de filtre, pas une valeur
  // à conserver — la clé est donc supprimée plutôt que stockée vide.
  function readStoredQuery() {
    try {
      var raw = window.localStorage.getItem(QUERY_STORAGE_KEY);
      return raw === null ? '' : String(raw);
    } catch (_) { return ''; }
  }

  function storeQuery(value) {
    try {
      if (value) window.localStorage.setItem(QUERY_STORAGE_KEY, value);
      else window.localStorage.removeItem(QUERY_STORAGE_KEY);
    } catch (_) { /* stockage refusé ou plein : le filtre reste en mémoire */ }
  }

  // `persist: false` réapplique un filtre déjà mémorisé sans le réécrire.
  function setQuery(value, options) {
    var next = String(value === undefined || value === null ? '' : value);
    // Mix en cours : son périmètre est un instantané figé au démarrage, la
    // recherche est donc verrouillée (voir `syncSearchLock`) — sinon « >> » et
    // les bandeaux Playlist annonceraient une autre suite que le mix qui tourne.
    // Une réapplication à l'identique (ouverture de la popup) reste permise.
    if (next !== state.query && mixRunning()) {
      if (els.search && els.search.value !== state.query) els.search.value = state.query;
      return filteredCount();
    }
    var changed = next !== state.query;
    state.query = next;
    if (els.search && els.search.value !== next) els.search.value = next;
    if (!options || options.persist !== false) storeQuery(next);
    // Le filtre change ce qui doit être construit : la liste est re-rendue par
    // tranches sur les seules correspondances (coût borné, la popup reste
    // ouverte sur les mêmes entrées).
    if (changed && state.open && els.body) {
      render();
    } else {
      applyFilter();
    }
    var shown = queryTerms().length ? (state.matchCount || 0) : state.items.length;
    // Le filtre définit « la suite » : « >> », bandeaux Playlist et périmètre
    // du mix changent à chaque frappe.
    if (changed) notify();
    return shown;
  }

  function filteredCount() {
    if (!queryTerms().length) return state.items.length;
    return state.matchCount || visiblePositions().length;
  }

  function notify() {
    for (var i = 0; i < state.listeners.length; i++) {
      try { state.listeners[i](state.count); } catch (_) { /* UI seulement */ }
    }
    var badges = document.querySelectorAll('.deck-queue-badge');
    for (var j = 0; j < badges.length; j++) badges[j].textContent = String(state.count);
    if (els.openCount) {
      els.openCount.hidden = state.count <= 0;
      els.openCount.textContent = String(state.count);
    }
    // Le bouton « >> » et le bandeau des decks dépendent de l'entrée à venir :
    // une lecture en cours change, la liste aussi (rechargement du popup fermé).
    syncNextButton();
    // Le mode aléatoire ne s'affiche pas seulement quand la popup est ouverte.
    syncShuffleButton();
  }

  function signatureOf(items) {
    var parts = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      // `path`, `uploader` et `thumbnailUrl` changent lors d'une identification
      // (renommage, tags) : ils font partie de la signature, sinon la ligne
      // garde l'ancien titre, l'ancien artiste et l'ancienne vignette.
      parts.push(item.index + ':' + item.id + ':' + item.src + ':' + item.status + ':'
        + (item.progress && item.progress.percent) + ':' + item.ready + ':'
        + item.cueAt + ':' + item.cueEndAt + ':' + item.title + ':'
        + (item.included === false ? 0 : 1) + ':' + (item.cueFit === true ? 1 : 0) + ':'
        + (item.path || '') + ':' + (item.uploader || '') + ':' + (item.thumbnailUrl || '') + ':'
        + (Number(item.duration) || 0));
    }
    return parts.join('|');
  }

  function apply(data) {
    if (state.ephemeral) return;
    var raw = data && Array.isArray(data.items) ? data.items : [];
    var items = raw.filter(function (item) { return !isAppleDoubleItem(item); });
    var dropped = raw.length - items.length;
    state.items = items;
    var announced = data && Number.isFinite(Number(data.count)) ? Number(data.count) : raw.length;
    state.count = Math.max(items.length, announced - dropped);
    state.totals = (data && data.totals) || null;
    notify();
    // Rien n'a changé : la liste garde ses lignes (et donc les pochettes déjà
    // chargées). Le rafraîchissement de 3 s ne reconstruit plus 1 274 lignes.
    if (state.open && signatureOf(items) !== state.signature) render();
  }

  function persistMobileQueue() {
    if (!window.ReactNativeWebView) return true;
    try {
      var storage = window.localStorage;
      if (!state.items.length) {
        storage.removeItem(MOBILE_QUEUE_STORAGE_KEY);
        return true;
      }
      storage.setItem(MOBILE_QUEUE_STORAGE_KEY, JSON.stringify(buildDoc(state.items)));
      return true;
    } catch (_) { return false; }
  }

  function restoreMobileQueue() {
    try {
      var saved = window.localStorage.getItem(MOBILE_QUEUE_STORAGE_KEY);
      return saved ? parseImportItems(saved) : null;
    } catch (_) { return null; }
  }

  // Playlist créée depuis un dossier ou modifiée dans l'app Android.
  function setLocalItems(items, append) {
    var incoming = (items || []).filter(function (item) { return !isAppleDoubleItem(item); });
    var source = append ? state.items.concat(incoming) : incoming;
    state.ephemeral = true;
    state.items = source.map(function (item, index) {
      return Object.assign({
        addedAt: Date.now(), src: 'yt', path: '', url: '', size: 0,
        title: '', uploader: '', duration: 0, thumbnailUrl: '', cueAt: 0,
        cueEndAt: 0, cueFit: false, included: true, cached: false, status: 'queued', ready: false,
        resolved: true, progress: null, file: '',
      }, item, { index: index });
    });
    state.count = state.items.length;
    state.totals = { durationSec: state.items.reduce(function (sum, item) {
      return sum + (Number(item.duration) || 0);
    }, 0) };
    persistMobileQueue();
    notify();
    if (state.open) render();
    return { ok: true, count: state.count };
  }

  function setError() {
    if (state.ephemeral) return;
    // File illisible ou serveur absent : rien à afficher, pas de message
    // d'erreur dans la popup.
    state.items = [];
    state.count = 0;
    state.totals = null;
    notify();
    if (state.open) render();
  }

  function fetchQueueData() {
    return api().fetch('/api/queue', { cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }

  function refresh() {
    if (state.ephemeral) return Promise.resolve();
    if (!available()) {
      setError('Serveur local requis pour afficher la playlist.');
      return Promise.resolve();
    }
    // Un rafraîchissement en vol : on en redemande un à la fin plutôt que de
    // perdre la demande (un DELETE pendant le polling ne serait pas affiché).
    if (state.loading) {
      state.pendingRefresh = true;
      return state.inflight || Promise.resolve();
    }
    state.loading = true;
    state.inflight = fetchQueueData()
      .then(apply)
      .catch(function (err) {
        setError('Lecture de la playlist impossible : ' + (err && err.message ? err.message : 'erreur réseau'));
      })
      .then(function () {
        state.loading = false;
        state.inflight = null;
        if (state.pendingRefresh) {
          state.pendingRefresh = false;
          return refresh();
        }
      });
    return state.inflight;
  }

  // Relit la playlist et force le rendu : un fichier réécrit (tags, pochette)
  // peut avoir les mêmes champs visibles mais d'autres octets — la ligne doit
  // être reconstruite pour relire la vignette.
  function invalidate() {
    state.signature = null;
    state.followKey = '';
    // Android : la playlist vit dans la WebView (aucune route /api/queue), il
    // n'y a rien à relire — le rendu est simplement forcé.
    if (state.ephemeral) {
      if (state.open) render();
      return Promise.resolve();
    }
    return refresh();
  }

  // Renommage d'un fichier local (identification) : une playlist Android vit
  // dans la WebView, le chemin se réécrit donc sur place ; la playlist serveur
  // du desktop passe par `/api/queue/local-path`.
  function renameLocal(oldPath, newPath, patch) {
    var from = String(oldPath || '');
    var to = String(newPath || '');
    if (!from || !to) return Promise.resolve(false);
    if (from === to) return Promise.resolve(true);
    var values = patch || {};
    if (state.ephemeral) {
      var changed = false;
      state.items.forEach(function (item) {
        if (!item || item.src !== 'local' || item.path !== from) return;
        item.path = to;
        item.id = to;
        if (values.title) item.title = String(values.title);
        if (values.uploader) item.uploader = String(values.uploader);
        if (Number(values.size) > 0) item.size = Number(values.size);
        // Le fichier réécrit garde son cache de vignette : la ligne est
        // reconstruite pour relire la pochette.
        changed = true;
      });
      if (changed) {
        state.signature = null;
        persistMobileQueue();
        notify();
        if (state.open) render();
      }
      return Promise.resolve(changed);
    }
    if (!available()) return Promise.resolve(false);
    return api().fetch('/api/queue/local-path', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        oldPath: from, newPath: to,
        title: values.title, uploader: values.uploader, size: values.size,
      }),
    }).then(function (res) { return res.ok; }).catch(function () { return false; });
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function statusLabel(item) {
    if (item.src === 'local') {
      var FL = window.FolderLibrary;
      var known = !!(FL && typeof FL.hasFolder === 'function' && FL.hasFolder());
      return known
        ? { text: 'Dossier', cls: 'is-local' }
        : { text: 'Dossier', cls: 'is-local is-missing' };
    }
    if (item.cached) return { text: 'MP3', cls: 'is-cached' };
    var pct = item.progress && Number(item.progress.percent);
    if (Number.isFinite(pct)) return { text: '⬇ ' + Math.round(pct) + ' %', cls: 'is-downloading' };
    if (item.status === 'downloading') return { text: '⬇', cls: 'is-downloading' };
    return { text: '—', cls: 'is-queued' };
  }

  // ===== Morceau chargé sur une voie (surlignage de sa ligne) =====

  // Identité stable d'une entrée : le chemin relatif pour un MP3 local, l'id
  // pour une référence distante. C'est la même clé pour la playlist et pour
  // ce que les decks chargent, donc aucun rapprochement par titre.
  function entryKey(src, id, path) {
    if (src === 'local') return path ? 'local:' + path : '';
    if (!id) return '';
    return (src === 'sc' ? 'sc:' : 'yt:') + id;
  }

  function itemKey(item) {
    return entryKey(item && item.src, item && item.id, item && item.path);
  }

  // Appelée par app.js à chaque changement de morceau d'une voie.
  function setNowPlaying(deck, track) {
    if (deck !== 'A' && deck !== 'B') return;
    var key = track ? entryKey(track.src, track.id, track.path) : '';
    state.nowPlaying[deck] = key ? { key: key } : null;
    applyNowPlaying();
    // La piste en cours change l'entrée « à venir » : le bandeau Playlist des
    // decks se rafraîchit par le même canal que le compteur.
    notify();
  }

  // Suit le morceau en cours : la ligne mise en avant est amenée dans la zone
  // visible quand elle change, jamais à chaque passage (re-rendu, tick du mix).
  // `align` vaut `'start'` à l'ouverture de la popup — le morceau en cours se
  // place alors en tête de liste — et `'nearest'` le reste du temps, pour ne pas
  // déplacer la liste sous la main de celui qui la parcourt.
  // `-1` = aucune piste de la playlist en cours. Renvoie `true` quand la fenêtre
  // a été reconstruite autour de la ligne : les lignes neuves sont alors à
  // repeindre par l'appelant.
  function followPlayingRow(position, align) {
    var pos = Number.isInteger(position) ? position : -1;
    var block = align === 'start' ? 'start' : 'nearest';
    var key = pos + ':' + block;
    if (state.followKey === key) return false;
    state.followKey = key;
    if (pos < 0 || !state.open || !els.body) return false;
    var row = els.body.querySelector('.queue-row[data-position="' + pos + '"]');
    var rebuilt = false;
    if (!row) {
      // Ligne hors de la fenêtre construite : on ouvre la fenêtre autour d'elle
      // au lieu de construire toutes les lignes qui la précèdent.
      var at = state.positions.indexOf(pos);
      if (at < 0) return false;
      renderAt(Math.max(0, at - 5));
      rebuilt = true;
      row = els.body.querySelector('.queue-row[data-position="' + pos + '"]');
    }
    // Une ligne filtrée par la recherche n'est pas amenée à l'écran.
    if (row && !row.hidden && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: block });
    }
    return rebuilt;
  }

  // Passe légère sur les lignes déjà rendues : pas de re-rendu complet (une
  // playlist de 1 278 entrées ne doit pas être reconstruite à chaque morceau).
  // Réutilise la teinte `.is-mixing` (morceau courant de la liste) : aucune
  // règle CSS nouvelle. Pendant le mix, c'est `renderMixUi()` qui commande.
  // Peint la teinte `.is-mixing` sur les lignes déjà construites d'après la clé
  // des pistes chargées sur les voies. Renvoie la position de la première ligne
  // marquée, `-1` si aucune.
  function paintDeckRows() {
    var rows = els.body ? els.body.querySelectorAll('.queue-row') : [];
    var shown = -1;
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var item = state.items[Number(row.dataset.position)];
      if (!item) continue;
      var key = itemKey(item);
      var onDeck = !!(key && ((state.nowPlaying.A && state.nowPlaying.A.key === key)
        || (state.nowPlaying.B && state.nowPlaying.B.key === key)));
      row.classList.toggle('is-mixing', onDeck);
      if (onDeck && shown < 0) shown = Number(row.dataset.position);
    }
    return shown;
  }

  function applyNowPlaying() {
    if (!els.body) return;
    syncNextButton();
    var M = mix();
    var st = M && typeof M.status === 'function' ? M.status() : null;
    if (st && st.running) return;
    var shown = paintDeckRows();
    if (shown < 0) {
      // La piste en cours peut tomber hors des lignes déjà construites (rendu
      // par tranches) : sa position se déduit de la liste, jamais du DOM.
      var keys = [state.nowPlaying.A && state.nowPlaying.A.key, state.nowPlaying.B && state.nowPlaying.B.key];
      for (var k = 0; k < keys.length && shown < 0; k += 1) {
        if (!keys[k]) continue;
        for (var j = 0; j < state.items.length; j += 1) {
          if (itemKey(state.items[j]) === keys[k]) { shown = j; break; }
        }
      }
    }
    // Fenêtre reconstruite autour de la ligne : les lignes neuves sont repeintes.
    if (followPlayingRow(shown)) paintDeckRows();
  }

  // ===== Vignettes des MP3 locaux (js/playlist-covers.js) =====

  function applyCover(wrap, url) {
    if (!url || !wrap.parentNode) return;
    var img = document.createElement('img');
    img.className = 'queue-thumb';
    img.src = url;
    img.alt = '';
    // Une pochette ID3 est un object URL déjà en mémoire : `loading="lazy"`
    // n'économise rien et ne fait que retarder son apparition.
    if (url.indexOf('blob:') !== 0) img.loading = 'lazy';
    img.addEventListener('error', function () {
      if (img.parentNode) img.parentNode.replaceChild(el('span', 'queue-thumb queue-thumb-empty', '♪'), img);
    });
    wrap.textContent = '';
    wrap.appendChild(img);
  }

  function loadCover(wrap) {
    var path = wrap.dataset.coverPath;
    if (!path || !window.PlaylistCovers) return;
    window.PlaylistCovers.get(path).then(function (url) { applyCover(wrap, url); })
      .catch(function () { /* la note ♪ reste */ });
  }

  // Le dossier choisi par l'utilisateur vit en mémoire : après un rechargement,
  // le handle rangé dans IndexedDB n'est repris qu'à la lecture d'une piste ou
  // au lancement du mix. Sans ce rappel, toutes les vignettes locales et toutes
  // les fiches techniques retombent sur ♪ alors que le dossier est retrouvable.
  // `open()` vient du clic sur « ♫ Playlist » (geste utilisateur), donc il peut
  // redemander l'accès ; `allowPrompt: false` sert au démarrage.
  function ensureFolderAccess(allowPrompt) {
    var FL = window.FolderLibrary;
    if (!FL || typeof FL.ensureAccess !== 'function') return Promise.resolve(false);
    return Promise.resolve(FL.ensureAccess({ allowPrompt: allowPrompt }))
      .then(function (ok) {
        if (ok) refreshLocalCovers();
        return !!ok;
      })
      .catch(function () { return false; });
  }

  // Accès au dossier retrouvé : les verdicts négatifs de `PlaylistCovers` ne
  // valent plus, et chaque ligne construite relit sa pochette.
  function refreshLocalCovers() {
    if (window.PlaylistCovers && typeof window.PlaylistCovers.retryMisses === 'function') {
      window.PlaylistCovers.retryMisses();
    }
    var wraps = els.body ? els.body.querySelectorAll('.queue-thumb-wrap[data-cover-path]') : [];
    Array.prototype.forEach.call(wraps, function (wrap) {
      if (!wrap.querySelector('img')) loadCover(wrap);
    });
  }

  // La pochette se lit dès la construction de la ligne, avec le titre : la
  // fenêtre est bornée à 120 lignes, donc « toutes les lignes construites » est
  // déjà « celles qu'on peut voir ». Attendre qu'une ligne soit peinte pour
  // demander son image (IntersectionObserver) faisait arriver les pochettes au
  // fil du défilement, alors qu'une lecture ID3 de 256 Ko coûte ~1 ms en local.
  function startCover(wrap, path) {
    wrap.dataset.coverPath = path;
    loadCover(wrap);
  }

  // Extrait programmé d'une entrée : « début → fin », ou début seul. Une entrée
  // dont les bornes viennent de la mesure du mix (`cueFit`) le dit dans son
  // infobulle : aucune colonne, aucun badge supplémentaire.
  function cueText(item) {
    var cueStart = Number(item.cueAt) || 0;
    var cueEnd = Number(item.cueEndAt) || 0;
    return fmtTime(cueStart) + (cueEnd > cueStart ? ' → ' + fmtTime(cueEnd) : '');
  }

  function bindCueTitle(node, item) {
    if (!window.I18n || !node) return;
    var cueStart = Number(item.cueAt) || 0;
    var cueEnd = Number(item.cueEndAt) || 0;
    if (item.cueFit === true) {
      window.I18n.bindAttribute(node, 'title', 'tooltips.playlist.cueFit');
    } else if (cueEnd > cueStart) {
      window.I18n.bindAttribute(node, 'title', 'tooltips.playlist.cueRange',
        { start: fmtTime(cueStart), end: fmtTime(cueEnd) });
    } else {
      window.I18n.bindAttribute(node, 'title', 'tooltips.playlist.cueStart');
    }
  }

  // ===== Fiche d'un élément (clic sur la vignette ou le titre) =====
  // Les métadonnées de l'entrée (titre, artiste, extrait, source) sont toujours
  // affichées ; la fiche technique vient de l'en-tête du fichier lu par
  // `js/audio-info.js` — MP3 local, ou MP3 en cache d'un flux distant.
  // Aucune donnée n'est injectée en HTML : textContent uniquement.
  var infoState = { token: 0, item: null };

  function tr(key, params) {
    return window.I18n && typeof window.I18n.t === 'function' ? window.I18n.t(key, params) : key;
  }

  function infoOpen() {
    return !!(els.infoModal && !els.infoModal.hidden);
  }

  function closeInfo() {
    infoState.token += 1;
    infoState.item = null;
    if (els.infoModal) els.infoModal.hidden = true;
    if (els.infoDescription) els.infoDescription.hidden = true;
    if (els.infoMore) els.infoMore.hidden = true;
    setInfoArtwork('');
    if (els.infoIdentify) els.infoIdentify.hidden = true;
    if (window.IdentifySong && typeof window.IdentifySong.close === 'function') window.IdentifySong.close();
  }

  // Vignette de la fiche : pochette ID3 d'un fichier local, miniature d'un flux.
  // `null` masque l'emplacement (colonne de droite laissée vide, sans cadre).
  function setInfoArtwork(url) {
    var img = els.infoArtwork;
    if (!img) return;
    if (!url) {
      img.hidden = true;
      img.removeAttribute('src');
      return;
    }
    img.hidden = false;
    img.src = url;
  }

  // Identité de l'entrée : chemin relatif d'un MP3 local, source + id d'un flux.
  function infoIdentity(item) {
    if (item.src === 'local') return tr('playlist.infoSourceLocal') + (item.path || item.fileName || item.title ? ' · ' + (item.path || item.fileName || item.title) : '');
    return (item.src === 'sc' ? 'SoundCloud' : 'YouTube') + (item.id ? ' · ' + item.id : '');
  }

  // Ce que la playlist sait déjà de l'entrée, sans lire aucun fichier. La durée
  // du fichier remplace celle annoncée dès que l'en-tête est lisible : deux
  // lignes « Durée » (annoncée / réelle) se liraient comme un doublon.
  function infoEntryRows(item, meta, hasFileDuration) {
    var known = Object.assign({}, item || {}, meta || {});
    var rows = [[tr('identify.fieldTitle'), known.title || '—']];
    if (known.uploader) rows.push([tr('identify.fieldArtist'), known.uploader]);
    if (known.id) rows.push([tr(item.src === 'sc' ? 'playlist.infoSource' : 'playlist.infoVideoId'), String(known.id)]);
    if (known.url) rows.push([tr('playlist.infoUrl'), String(known.url)]);
    if (Number(known.views) > 0) rows.push([tr('identify.infoViews'), String(known.views)]);
    if (known.uploadDate || known.uploadDateLabel) rows.push([tr('identify.fieldDate'), String(known.uploadDateLabel || known.uploadDate)]);
    if ((Number(item.cueAt) || 0) || (Number(item.cueEndAt) || 0)) rows.push([tr('playlist.infoCue'), cueText(item)]);
    if (!hasFileDuration && Number(known.duration) > 0) rows.push([tr('identify.infoDuration'), fmtTime(known.duration)]);
    return rows;
  }

  function localAudioInfo(item, sourceOverride) {
    if (!window.AudioInfo || typeof window.AudioInfo.inspect !== 'function') return Promise.resolve(null);
    var source = sourceOverride || (item.path ? { kind: 'path', path: item.path, name: item.path } : null);
    if (!source) return Promise.resolve(null);
    return window.AudioInfo.inspect(source).then(function (info) {
      return info ? { info: info, fileName: String(item.path || item.fileName || info.name || '').split('/').pop() } : null;
    }).catch(function () { return null; });
  }

  function remoteMetaInfo(item) {
    if (!available() || !item.id) return Promise.resolve(item);
    var url = item.src === 'yt'
      ? '/api/meta/' + encodeURIComponent(item.id)
      : '/api/sc/resolve?url=' + encodeURIComponent(item.url || item.id);
    return api().fetch(url, { cache: 'no-store' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (payload) {
        var meta = item.src === 'sc' && payload && payload.track ? payload.track : payload;
        return Object.assign({}, item || {}, meta || {});
      })
      .catch(function () { return item; });
  }

  function remoteAudioInfo(item) {
    if (!available() || !item.id) return Promise.resolve(null);
    var src = item.src === 'sc' ? 'sc' : 'yt';
    return api().fetch('/api/audio-info/' + encodeURIComponent(item.id) + '?src=' + src, { cache: 'no-store' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (data && data.cached && data.info) return { info: data.info, fileName: data.fileName || '' };
        // Le serveur répond : le MP3 n'est pas encore extrait, rien à lire.
        if (data) return null;
        // Route absente (serveur embarqué de l'application Android) : l'en-tête
        // du MP3 déjà en cache est lu par plage, avec le même parseur.
        return cachedMp3Info(item, src);
      })
      .catch(function () { return cachedMp3Info(item, src); });
  }

  function cachedMp3Info(item, src) {
    if (!window.AudioInfo || typeof window.AudioInfo.inspect !== 'function' || !item.id) {
      return Promise.resolve(null);
    }
    var name = String(item.id) + '.mp3';
    return api().fetch('/api/download-ready/' + encodeURIComponent(item.id) + '?src=' + src,
      { method: 'HEAD', cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) return null;
        return window.AudioInfo.inspect({
          kind: 'url',
          url: '/api/audio/' + encodeURIComponent(item.id) + '?src=' + src,
          name: name,
        });
      })
      .then(function (info) { return info ? { info: info, fileName: name } : null; })
      .catch(function () { return null; });
  }

  function paintInfoRows(rows, list) {
    if (!window.AudioInfo || typeof window.AudioInfo.renderRows !== 'function') return;
    var target = list === undefined ? els.infoList : list;
    if (!target) return;
    window.AudioInfo.renderRows(target, rows);
  }

  // Deux blocs dans la fiche : la colonne de gauche garde l'identité et la
  // technique jusqu'à la piste ; description, commentaires, métadonnées libres
  // et pochette passent sous les deux colonnes, sur toute la largeur.
  function splitInfoRows(rows) {
    var tail = ['infoDescription', 'infoComment', 'infoUserText', 'infoOtherMetadata', 'infoArtwork']
      .map(function (key) { return tr('identify.' + key); });
    function isTail(label) {
      var text = String(label || '');
      return tail.some(function (prefix) { return !!prefix && text.indexOf(prefix) === 0; });
    }
    for (var i = 0; i < rows.length; i++) {
      if (isTail(rows[i][0])) return [rows.slice(0, i), rows.slice(i)];
    }
    return [rows, []];
  }

  function renderInfo(item, data) {
    var remote = data && data.meta ? data.meta : item;
    var audioData = data && data.audio ? data.audio : null;
    var rows = infoEntryRows(item, remote, !!(audioData && audioData.info && audioData.info.duration));
    var formatted = null;
    if (audioData && audioData.info && window.AudioInfo && typeof window.AudioInfo.format === 'function') {
      formatted = window.AudioInfo.format(audioData.info, function (key) { return tr('identify.' + key); });
    }
    if (audioData && audioData.fileName) rows.push([tr('playlist.infoFile'), audioData.fileName]);
    if (formatted && formatted.rows.length) {
      rows = rows.concat(formatted.rows);
    } else if (!audioData || !audioData.info) {
      if (Number(item.duration) > 0 && !rows.some(function (row) { return row[0] === tr('identify.infoDuration'); })) {
        rows.push([tr('identify.infoDuration'), fmtTime(item.duration)]);
      }
      rows.push([tr('identify.audioInfo'), tr(item.src === 'local' ? 'deck.streamInfoUnavailable' : 'deck.streamInfoNotCached')]);
    }
    var split = splitInfoRows(rows);
    paintInfoRows(split[0], els.infoList);
    paintInfoRows(split[1], els.infoMore);
    if (els.infoMore) els.infoMore.hidden = split[1].length === 0;
    paintInfoArtwork(item, remote);
    var description = String(remote.description || remote.comment || item.description || item.comment || '');
    if (els.infoDescriptionBody) els.infoDescriptionBody.textContent = description;
    if (els.infoDescription) els.infoDescription.hidden = !description;
    if (els.infoIdentify) els.infoIdentify.hidden = false;
  }

  // Pochette d'un fichier local lue à la demande (`PlaylistCovers`, déjà en
  // cache pour les lignes visibles) ; miniature annoncée par la source pour un
  // flux. Une réponse tardive ne repeint pas une fiche refermée ou remplacée.
  function paintInfoArtwork(item, remote) {
    var fallback = (remote && remote.thumbnailUrl) || item.thumbnailUrl || '';
    var path = item.path || item.fileName || '';
    if (item.src !== 'local' || !path || !window.PlaylistCovers
      || typeof window.PlaylistCovers.get !== 'function') {
      setInfoArtwork(fallback);
      return;
    }
    var token = infoState.token;
    window.PlaylistCovers.get(path).then(function (url) {
      if (token !== infoState.token || !infoOpen()) return;
      setInfoArtwork(url || fallback);
    }).catch(function () {
      if (token !== infoState.token || !infoOpen()) return;
      setInfoArtwork(fallback);
    });
  }

  // Ouvre la fiche partagée pour une entrée de playlist OU un morceau de deck.
  function openTrackInfo(item, sourceOverride) {
    if (!item || !els.infoModal) return Promise.resolve(null);
    if (window.IdentifySong && typeof window.IdentifySong.close === 'function') window.IdentifySong.close();
    item = Object.assign({ cueAt: 0, cueEndAt: 0 }, item);
    if (sourceOverride) item.infoSource = sourceOverride;
    infoState.token += 1;
    var token = infoState.token;
    infoState.item = item;
    if (els.infoSubtitle) els.infoSubtitle.textContent = infoIdentity(item);
    paintInfoRows([[tr('identify.audioInfo'), tr('deck.streamInfoLoading')]]);
    if (els.infoMore) {
      els.infoMore.textContent = '';
      els.infoMore.hidden = true;
    }
    setInfoArtwork(item.thumbnailUrl || '');
    if (els.infoDescription) els.infoDescription.hidden = true;
    if (els.infoIdentify) els.infoIdentify.hidden = false;
    els.infoModal.hidden = false;
    var audioTask = item.src === 'local' ? localAudioInfo(item, sourceOverride) : remoteAudioInfo(item);
    var metaTask = item.src === 'yt' ? remoteMetaInfo(item) : Promise.resolve(item);
    return Promise.all([audioTask, metaTask]).then(function (result) {
      if (token !== infoState.token || !infoOpen()) return null;
      renderInfo(item, { audio: result[0], meta: result[1] });
      return result;
    });
  }

  function openInfo(position) {
    return openTrackInfo(state.items[Number(position)]);
  }

  function buildRow(item, position) {
    var row = el('div', 'queue-row');
    row.dataset.index = String(item.index);
    row.dataset.position = String(position);
    if (item.included === false) row.classList.add('is-excluded');

    // Inclusion dans la lecture de la playlist : cochée par défaut. La ligne
    // reste dans la liste ; seuls le mix et la tête de playlist l'ignorent.
    var include = document.createElement('input');
    include.type = 'checkbox';
    include.className = 'queue-include';
    include.checked = item.included !== false;
    include.dataset.position = String(position);
    if (window.I18n) {
      window.I18n.bindAttribute(include, 'title', 'tooltips.playlist.includeEntry');
      window.I18n.bindAttribute(include, 'aria-label', item.title
        ? 'tooltips.playlist.includeEntryAria'
        : 'tooltips.playlist.includeEntry', item.title ? { track: item.title } : undefined);
    }
    row.appendChild(include);

    row.appendChild(el('span', 'queue-index', String(position + 1)));

    var thumbWrap = el('span', 'queue-thumb-wrap');
    // Vignette et titre ouvrent la fiche du fichier (voir onBodyClick).
    if (window.I18n) {
      window.I18n.bindAttribute(thumbWrap, 'title', 'tooltips.playlist.showInfo',
        item.title ? { track: item.title } : undefined);
    }
    // Vignette de la ligne : celle de l'entrée (YouTube, SoundCloud, fichier
    // importé), sinon la miniature YouTube déduite de l'id, sinon la pochette
    // ID3 du fichier local, sinon la note ♪.
    var thumb = item.thumbnailUrl
      || (item.src === 'yt' && item.id ? 'https://i.ytimg.com/vi/' + encodeURIComponent(item.id) + '/mqdefault.jpg' : '');
    if (thumb) {
      var img = document.createElement('img');
      img.className = 'queue-thumb';
      img.src = thumb;
      img.alt = '';
      img.loading = 'lazy';
      img.addEventListener('error', function () {
        if (img.parentNode) img.parentNode.replaceChild(el('span', 'queue-thumb queue-thumb-empty', '♪'), img);
      });
      thumbWrap.appendChild(img);
    } else {
      thumbWrap.appendChild(el('span', 'queue-thumb queue-thumb-empty', '♪'));
      // MP3 local : la pochette ID3 remplace la note dès que la ligne est
      // construite (js/playlist-covers.js). Sans pochette, la note reste.
      if (item.src === 'local' && item.path) startCover(thumbWrap, item.path);
    }
    row.appendChild(thumbWrap);

    var main = el('span', 'queue-main');
    var title = el('span', 'queue-title', item.title || fileNameOf(item) || 'Titre indisponible');
    if (window.I18n) {
      window.I18n.bindAttribute(title, 'title', 'tooltips.playlist.showInfo',
        item.title ? { track: item.title } : undefined);
    }
    main.appendChild(title);
    // Un fichier local affiche son nom, jamais son chemin relatif : le chemin
    // complet ne sert qu'à la fiche du morceau (fenêtre information).
    main.appendChild(el('span', 'queue-artist', item.uploader || (item.src === 'local' ? fileNameOf(item) : '—')));
    row.appendChild(main);

    row.appendChild(el('span', 'queue-duration', item.duration > 0 ? fmtTime(item.duration) : '—'));

    // Extrait programmé : début → fin. Sans fin, un seul cue de départ.
    var cue = el('span', 'queue-cue', cueText(item));
    bindCueTitle(cue, item);
    row.appendChild(cue);

    var status = statusLabel(item);
    row.appendChild(el('span', 'queue-status ' + status.cls, status.text));

    var infoBtn = el('button', 'queue-info-btn', '!');
    infoBtn.type = 'button';
    infoBtn.dataset.position = String(position);
    infoBtn.setAttribute('aria-haspopup', 'dialog');
    if (window.I18n) {
      window.I18n.bindAttribute(infoBtn, 'title', 'tooltips.playlist.showInfo', item.title ? { track: item.title } : undefined);
      window.I18n.bindAttribute(infoBtn, 'aria-label', 'tooltips.playlist.showInfoAria', item.title ? { track: item.title } : undefined);
    }
    row.appendChild(infoBtn);

    var play = el('button', 'queue-play', '▶');
    play.type = 'button';
    if (window.I18n) {
      window.I18n.bindAttribute(play, 'title', 'tooltips.playlist.playEntry', { track: item.title || '' });
      window.I18n.bindAttribute(play, 'aria-label', 'tooltips.playlist.playEntryAria', { track: item.title || '' });
    }
    play.dataset.index = String(item.index);
    row.appendChild(play);

    var del = el('button', 'queue-del', '🗑');
    del.type = 'button';
    if (window.I18n) {
      window.I18n.bindAttribute(del, 'title', 'tooltips.playlist.removeEntry');
      window.I18n.bindAttribute(del, 'aria-label', item.title ? 'tooltips.playlist.removeEntryAria' : 'tooltips.playlist.removeEntry',
        item.title ? { track: item.title } : undefined);
    }
    del.dataset.index = String(item.index);
    row.appendChild(del);

    return row;
  }

  // Positions (indices d'entrée) qui passent le filtre courant, calculées sur
  // `state.keys` — jamais sur le DOM : une liste de 1 500 entrées ne doit pas
  // être entièrement construite pour savoir ce qui correspond.
  function visiblePositions() {
    var terms = queryTerms();
    var out = [];
    for (var i = 0; i < state.items.length; i++) {
      if (!terms.length || matchesKey(state.keys[i] || '', terms)) out.push(i);
    }
    return out;
  }

  // Construit les lignes de `from` à `from + count` (indices dans `positions`)
  // et met à jour la fenêtre [state.windowStart, state.rendered).
  function appendRows(list, positions, from, count) {
    var end = Math.min(positions.length, from + count);
    for (var i = from; i < end; i++) {
      list.appendChild(buildRow(state.items[positions[i]], positions[i]));
    }
    state.rendered = end;
    syncMoreSentinel(list, positions, end);
    return end;
  }

  // Sentinelle de bas de liste : un simple repère, l'extension est déclenchée
  // par le défilement (voir extendOnScroll).
  function syncMoreSentinel(list, positions, end) {
    var old = els.body.querySelector('.queue-more');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    if (end >= positions.length) return;
    var sentinel = el('div', 'queue-more');
    sentinel.setAttribute('aria-hidden', 'true');
    list.appendChild(sentinel);
  }

  // Reconstruit la liste à partir de `start` (index dans `positions`) : sert
  // quand la piste en cours est loin du haut — on ne construit pas 1 500 lignes
  // pour en afficher une, on ouvre la fenêtre autour d'elle.
  function renderAt(start) {
    if (!els.body) return;
    var list = els.body.querySelector('.queue-list');
    if (!list) return;
    list.textContent = '';
    state.windowStart = Math.max(0, Math.min(start, Math.max(0, state.positions.length - 1)));
    state.rendered = state.windowStart;
    appendRows(list, state.positions, state.windowStart, ROW_CHUNK);
  }

  // Prépare une tranche précédente avant la première ligne construite, en
  // conservant la position de lecture (sinon le contenu sauterait sous le doigt).
  function prependRows() {
    var body = els.body;
    var list = body && body.querySelector('.queue-list');
    if (!list || state.windowStart <= 0) return false;
    var from = Math.max(0, state.windowStart - ROW_CHUNK);
    var first = list.firstChild;
    var before = body.scrollHeight;
    for (var i = from; i < state.windowStart; i += 1) {
      list.insertBefore(buildRow(state.items[state.positions[i]], state.positions[i]), first);
    }
    state.windowStart = from;
    body.scrollTop += body.scrollHeight - before;
    return true;
  }

  // Défilement : une tranche de plus en bas, une tranche de moins en haut.
  function extendOnScroll() {
    var body = els.body;
    if (!state.open || !body || !state.positions.length) return;
    if (body.scrollTop < 400) prependRows();
    if (body.scrollHeight - body.scrollTop - body.clientHeight > 400) return;
    if (state.rendered >= state.positions.length) return;
    var list = body.querySelector('.queue-list');
    if (!list) return;
    appendRows(list, state.positions, state.rendered, ROW_CHUNK);
  }

  function render() {
    if (!els.body) return;
    els.body.textContent = '';

    state.signature = signatureOf(state.items);
    state.keys = state.items.map(searchKey);
    // Liste neuve : la piste en cours doit être ramenée à l'écran une fois.
    state.followKey = '';

    var totals = state.totals;
    state.totalsBase = (totals && state.items.length)
      ? (state.count + (state.count > 1 ? ' morceaux · ' : ' morceau · ') + fmtTime(totals.durationSec || 0))
      : '';

    // Aucune entrée : rien à afficher, pas de texte d'erreur ni d'état vide.
    if (!state.items.length) { state.positions = []; state.matchCount = 0; state.rendered = 0; applyFilter(); renderMixUi(); return; }

    state.positions = visiblePositions();
    state.matchCount = state.positions.length;
    state.rendered = 0;
    state.windowStart = 0;
    var list = el('div', 'queue-list');
    els.body.appendChild(list);
    appendRows(list, state.positions, 0, ROW_CHUNK);
    applyFilter();
    renderMixUi();
  }

  // ===== Morceau suivant (bouton « >> ») =====

  // Une voie joue-t-elle ? 1 = PLAYING, même valeur pour le lecteur YouTube et
  // pour l'élément <audio> (js/audio-player.js expose la même API).
  function isPlaying(deck) {
    var players = window.state && window.state.players ? window.state.players : null;
    var p = players ? players[deck] : null;
    return !!(p && typeof p.getPlayerState === 'function' && Number(p.getPlayerState()) === 1);
  }

  // Position dans la playlist du morceau réellement en cours : la tête du mix
  // quand il tourne, sinon l'entrée chargée sur une voie (une voie qui joue
  // passe avant une voie en pause). -1 quand rien n'est chargé.
  function playingPosition() {
    var M = mix();
    var st = M && typeof M.status === 'function' ? M.status() : null;
    if (st && st.running) return currentPosition(st);
    var decks = ['A', 'B'];
    var paused = -1;
    for (var d = 0; d < decks.length; d += 1) {
      var info = state.nowPlaying[decks[d]];
      if (!info || !info.key) continue;
      var position = -1;
      for (var i = 0; i < state.items.length; i += 1) {
        if (itemKey(state.items[i]) === info.key) { position = i; break; }
      }
      if (position < 0) continue;
      if (isPlaying(decks[d])) return position;
      if (paused < 0) paused = position;
    }
    return paused;
  }

  // Première entrée cochée et affichée qui suit `position` dans l'ordre de
  // lecture — croissant, ou tiré au sort quand 🔀 est actif. Aucune position
  // connue : la lecture démarre sur la tête de cet ordre. Le filtre de la popup
  // est respecté.
  function nextPosition(position) {
    var ordered = orderPositions(playablePositions());
    if (!ordered.length) return -1;
    var at = Number.isInteger(position) ? ordered.indexOf(position) : -1;
    if (at >= 0) return at + 1 < ordered.length ? ordered[at + 1] : -1;
    // Position hors périmètre (décochée ou écartée par le filtre) : à l'ordre
    // normal on reprend après elle, en aléatoire on repart de la tête tirée.
    if (!state.shuffle && Number.isInteger(position)) {
      for (var i = position + 1; i < state.items.length; i += 1) {
        var item = state.items[i];
        if (item && item.included !== false && matchesQuery(item)) return i;
      }
      return -1;
    }
    return ordered[0];
  }

  // Même chemin que ▶ sur une ligne (`onPlayItem`) : la voie libre est chargée,
  // le crossfader glisse sur la durée du fondu, la piste sortante est mise en
  // pause. Aucun enchaînement parallèle n'est écrit ici.
  function playNext() {
    var index = nextPosition(playingPosition());
    if (index < 0 || typeof state.onPlayItem !== 'function') return Promise.resolve(false);
    var item = state.items[index];
    if (!item) return Promise.resolve(false);
    var result;
    try { result = state.onPlayItem(item); } catch (err) { result = Promise.reject(err); }
    return Promise.resolve(result).catch(function (err) {
      if (window.console) console.warn('queue-panel: morceau suivant impossible — ' + (err && err.message ? err.message : err));
      return false;
    });
  }

  // Inactif quand il n'y a plus rien après la piste en cours.
  function syncNextButton() {
    if (!els.next) return;
    els.next.disabled = nextPosition(playingPosition()) < 0;
  }

  // Entrée à venir de la playlist : la prochaine piste cochée après celle qui
  // joue (mix ou voie), sinon la première cochée. C'est ce que montre le
  // bandeau Playlist des decks ; `null` quand la liste est vide ou terminée.
  function upcoming() {
    var index = nextPosition(playingPosition());
    return index < 0 ? null : state.items[index] || null;
  }

  // ===== Mix automatique (js/playlist-mix.js) =====

  function mix() { return window.PlaylistMix; }

  // Position dans la playlist complète de la piste jouée par le mix (repli sur
  // l'index du mix quand le module ne fournit pas `position`).
  function currentPosition(st) {
    return Number.isInteger(st.position) ? st.position : st.index;
  }

  // Peint les lignes déjà construites : tête et suite du mix quand il tourne,
  // aucune teinte de mix sinon (`applyNowPlaying` peint alors les voies).
  // Renvoie la position de la tête du mix dans la playlist complète, `-1` quand
  // le mix est arrêté.
  function paintMixRows(st) {
    var running = !!(st && st.running);
    var current = running ? currentPosition(st) : -1;
    var next = running && Number.isInteger(st.nextPosition) ? st.nextPosition : -1;
    var rows = els.body ? els.body.querySelectorAll('.queue-row') : [];
    for (var i = 0; i < rows.length; i++) {
      var pos = Number(rows[i].dataset.position);
      // `position` / `nextPosition` = position dans la playlist complète ;
      // `index` compte les seules entrées cochées.
      rows[i].classList.toggle('is-mixing', pos === current);
      rows[i].classList.toggle('is-next', pos === next);
    }
    return current;
  }

  // État du mix : un seul bouton marche/arrêt (aria-pressed), deux classes sur
  // les lignes concernées, une ligne de texte. Aucun bouton par ligne.
  function renderMixUi() {
    var M = mix();
    var st = M && typeof M.status === 'function' ? M.status() : null;
    var running = !!(st && st.running);
    if (els.mixToggle) {
      var mixIcon = els.mixToggle.querySelector('.queue-mix-icon');
      var mixLabel = els.mixToggle.querySelector('.queue-mix-label');
      var mixLabelKey = running ? 'playlist.mixStop' : 'playlist.mixStart';
      if (mixIcon) mixIcon.textContent = running ? '■' : '▶';
      if (mixLabel && window.I18n) window.I18n.bindText(mixLabel, mixLabelKey);
      els.mixToggle.setAttribute('aria-pressed', running ? 'true' : 'false');
      var mixTooltipKey = running ? 'tooltips.playlist.mixStop' : 'tooltips.playlist.mixStart';
      if (window.I18n) {
        window.I18n.bindAttribute(els.mixToggle, 'aria-label', mixTooltipKey);
        window.I18n.bindAttribute(els.mixToggle, 'title', mixTooltipKey);
      }
      els.mixToggle.disabled = !running && !mixableCount();
    }
    // Bouton global de playlist de l'en-tête : rouge tant que le mix tourne,
    // même popup fermée — c'est le seul repère de l'état de lecture du mix.
    syncSearchLock(running);
    if (els.openBtn) {
      els.openBtn.classList.toggle('is-mixing', running);
      var openTitleKey = running ? 'header.playlistOpenMixing' : 'header.playlistOpenTitle';
      if (window.I18n) {
        window.I18n.bindAttribute(els.openBtn, 'aria-label', openTitleKey);
        window.I18n.bindAttribute(els.openBtn, 'title', openTitleKey);
      }
    }
    // Uniquement quand des MP3 de la liste ne sont pas résolubles : bouton
    // d'association d'un dossier, à un clic, sans toucher à la playlist.
    if (els.folderLink) els.folderLink.hidden = !(st && st.folderMissing && !running);
    if (els.mixStatus) {
      if (!running) {
        els.mixStatus.textContent = st && st.hint ? st.hint : '';
      } else {
        var line = 'Mix ' + (st.index + 1) + '/' + st.total + (st.query ? ' filtrés « ' + st.query + ' »' : '')
          + ' · ' + st.deck + ' · ' + (st.title || '—');
        if (st.next) line += ' — suite : ' + st.next;
        if (st.skipped) line += ' · ' + st.skipped + ' ignoré' + (st.skipped > 1 ? 's' : '');
        if (st.folderMissing) line += ' · dossier des MP3 non associé (📁 Depuis dossier)';
        els.mixStatus.textContent = line;
      }
    }
    var current = paintMixRows(st);
    // La tête du mix peut tomber hors de la fenêtre construite (playlist de
    // 1 500 entrées) : sa ligne est ramenée à l'écran, et la fenêtre ouverte
    // autour d'elle. La boucle de `paintMixRows` ne voit que les lignes déjà
    // présentes dans le DOM, d'où la seconde passe.
    if (current >= 0 && followPlayingRow(current)) paintMixRows(st);
    // Mix arrêté : c'est le morceau chargé sur une voie qui est surligné.
    applyNowPlaying();
    // La tête du mix avance sans toujours changer la piste d'une voie : le
    // bandeau Playlist des decks doit suivre la même position.
    notify();
  }

  // Ajout d'une entrée (bouton « Envoyer ») : doublons autorisés — une même
  // piste peut être programmée deux fois dans une setlist. Puis relecture pour
  // que le badge et la popup reflètent la file immédiatement.
  function add(item) {
    if (!item) return Promise.resolve(null);
    if (state.ephemeral) return Promise.resolve(setLocalItems([item], true));
    if (!available()) return Promise.resolve(null);
    return api().fetch('/api/queue?duplicates=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [item] }),
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        return refresh().then(function () { return data; });
      });
  }

  function removeAt(index, button) {
    if (state.ephemeral) {
      if (!Number.isInteger(index) || index < 0 || index >= state.items.length) return Promise.resolve();
      var remaining = state.items.slice();
      remaining.splice(index, 1);
      setLocalItems(remaining);
      return Promise.resolve();
    }
    if (!available()) return Promise.resolve();
    if (button) {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
    }
    return api().fetch('/api/queue/' + encodeURIComponent(index), { method: 'DELETE' })
      .then(function (res) {
        // 404 = un autre client a déjà retiré la ligne : on resynchronise.
        if (!res.ok && res.status !== 404) throw new Error('HTTP ' + res.status);
        return refresh();
      })
      .catch(function (err) {
        if (button) {
          button.disabled = false;
          button.removeAttribute('aria-busy');
        }
        render();
      });
  }

  // Tête de playlist : jouée par le bouton de tête de chaque voie. Une entrée
  // décochée ou écartée par le filtre n'est pas « la suivante » : on ne la
  // propose pas. En ordre aléatoire, la tête est la première du tirage.
  function top() {
    var ordered = orderPositions(playablePositions());
    return ordered.length ? state.items[ordered[0]] || null : null;
  }

  // ===== Inclusion dans la lecture (case à cocher) =======================

  function includedCount() {
    return state.items.filter(function (item) { return item.included !== false; }).length;
  }

  // Entrées que le mix peut réellement jouer : cochées ET affichées.
  function mixableCount() {
    return state.items.filter(function (item) {
      return item && item.included !== false && matchesQuery(item);
    }).length;
  }

  // La case est déjà à sa nouvelle valeur dans le DOM : on ne repeint que la
  // teinte de la ligne, sans reconstruire la liste (1 274 entrées intouchées).
  function paintIncluded(position, value) {
    if (!els.body) return;
    var row = els.body.querySelector('.queue-row[data-position="' + position + '"]');
    if (!row) return;
    row.classList.toggle('is-excluded', !value);
    var box = row.querySelector('.queue-include');
    if (box && box.checked !== value) box.checked = value;
  }

  // Cocher/décocher : état local immédiat, puis enregistrement serveur. Un
  // échec remet la case et la ligne dans leur état précédent — jamais de
  // playlist silencieusement différente de ce qui est affiché.
  function setIncludedAt(position, value) {
    var item = state.items[position];
    if (!item) return Promise.resolve(false);
    var previous = item.included !== false;
    var next = !!value;
    item.included = next;
    paintIncluded(position, next);
    renderMixUi();
    syncIncludeVisible();
    if (state.ephemeral || !available()) {
      if (state.ephemeral) persistMobileQueue();
      return Promise.resolve(true);
    }
    return api().fetch('/api/queue/' + encodeURIComponent(Number(item.index)), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ included: next }),
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return true;
      })
      .catch(function (err) {
        item.included = previous;
        paintIncluded(position, previous);
        renderMixUi();
        syncIncludeVisible();
        if (window.console) console.warn('queue-panel: inclusion non enregistrée — ' + (err && err.message ? err.message : err));
        return false;
      });
  }

  // Bornes réécrites par le mix automatique (silence de tête sauté, fin réelle
  // détectée). Même logique que l'inclusion : état local immédiat, écriture
  // ciblée de la ligne, retour arrière si le serveur refuse.
  function paintCue(position) {
    if (!els.body) return;
    var row = els.body.querySelector('.queue-row[data-position="' + position + '"]');
    var item = state.items[position];
    if (!row || !item) return;
    var cue = row.querySelector('.queue-cue');
    if (!cue) return;
    cue.textContent = cueText(item);
    bindCueTitle(cue, item);
  }

  function setCues(position, cues) {
    var item = state.items[position];
    if (!item || !cues) return Promise.resolve(false);
    var previous = {
      cueAt: Number(item.cueAt) || 0,
      cueEndAt: Number(item.cueEndAt) || 0,
      cueFit: item.cueFit === true,
    };
    var next = {
      cueAt: cues.cueAt === undefined ? previous.cueAt : Math.max(0, Number(cues.cueAt) || 0),
      cueEndAt: cues.cueEndAt === undefined ? previous.cueEndAt : Math.max(0, Number(cues.cueEndAt) || 0),
      cueFit: cues.cueFit === undefined ? previous.cueFit : cues.cueFit === true,
    };
    item.cueAt = next.cueAt;
    item.cueEndAt = next.cueEndAt;
    item.cueFit = next.cueFit;
    paintCue(position);
    if (state.ephemeral || !available()) {
      if (state.ephemeral) persistMobileQueue();
      return Promise.resolve(true);
    }
    return api().fetch('/api/queue/' + encodeURIComponent(Number(item.index)), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next),
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return true;
      })
      .catch(function (err) {
        item.cueAt = previous.cueAt;
        item.cueEndAt = previous.cueEndAt;
        item.cueFit = previous.cueFit;
        paintCue(position);
        if (window.console) console.warn('queue-panel: bornes non enregistrées — ' + (err && err.message ? err.message : err));
        return false;
      });
  }

  function setIncludedVisible() {
    var positions = visiblePositions();
    if (!positions.length) return Promise.resolve(false);
    var allIncluded = positions.every(function (position) {
      return state.items[position] && state.items[position].included !== false;
    });
    var next = !allIncluded;
    var changes = positions.map(function (position) {
      return { position: position, included: state.items[position].included !== false };
    });
    var indices = positions.map(function (position) { return Number(state.items[position].index); });
    if (els.includeVisible) els.includeVisible.disabled = true;
    changes.forEach(function (change) {
      state.items[change.position].included = next;
      paintIncluded(change.position, next);
    });
    renderMixUi();
    if (state.ephemeral || !available()) {
      if (state.ephemeral) persistMobileQueue();
      syncIncludeVisible();
      return Promise.resolve(true);
    }
    return api().fetch('/api/queue/included', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ indices: indices, included: next }),
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return refresh().then(function () { return true; });
      })
      .catch(function (err) {
        changes.forEach(function (change) {
          state.items[change.position].included = change.included;
          paintIncluded(change.position, change.included);
        });
        renderMixUi();
        if (window.console) console.warn('queue-panel: inclusion groupée non enregistrée — ' + (err && err.message ? err.message : err));
        return false;
      })
      .then(function (result) {
        syncIncludeVisible();
        return result;
      });
  }

  function onBodyChange(event) {
    var target = event.target;
    if (!target || !target.classList || !target.classList.contains('queue-include')) return;
    var position = Number(target.dataset.position);
    if (!Number.isInteger(position) || position < 0) return;
    setIncludedAt(position, target.checked);
  }

  function take(index) { return removeAt(index); }

  // ===== Sauvegarde / chargement JSON =====
  // Même méthode que la sauvegarde MP3 (§19.4) : Blob + lien <a download>;
  // le navigateur écrit le fichier, l'app ne touche pas au système de fichiers.
  //
  // Format v2 : chaque entrée porte sa provenance (`path`, `url`, `size`).
  // Une playlist v1 (sans ces champs) reste lisible : c'est un sous-ensemble
  // strict du v2, l'import ne filtre jamais sur `version`.
  function exportRow(item) {
    return {
      id: item.id,
      src: item.src,
      path: item.path || '',
      url: item.url || '',
      size: Number(item.size) || 0,
      title: item.title || '',
      uploader: item.uploader || '',
      duration: Number(item.duration) || 0,
      thumbnailUrl: item.thumbnailUrl || '',
      cueAt: Number(item.cueAt) || 0,
      cueEndAt: Number(item.cueEndAt) || 0,
      // Bornes calculées par la mesure du mix : l'information voyage avec la
      // setlist, sinon une autre machine les prendrait pour des bornes saisies.
      cueFit: item.cueFit === true,
      included: item.included !== false,
    };
  }

  function folderLabel() {
    var FL = window.FolderLibrary;
    return FL && typeof FL.folderLabel === 'function' ? FL.folderLabel() : '';
  }

  function buildDoc(items) {
    var rows = items.map(exportRow);
    var doc = {
      format: 'ytwm-playlist',
      version: 2,
      savedAt: new Date().toISOString(),
      items: rows,
    };
    var folder = folderLabel();
    var hasLocal = rows.some(function (r) { return r.src === 'local'; });
    if (hasLocal && folder) doc.folder = { name: folder };
    return doc;
  }

  function serialize() { return buildDoc(state.items); }

  function jsonFileName() {
    var d = new Date();
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return 'playlist-' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
      + '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.json';
  }

  function download(text, name) {
    if (typeof window.Blob !== 'function' || !window.URL
      || typeof window.URL.createObjectURL !== 'function') return false;
    var blob = new window.Blob([text], { type: 'application/json' });
    var url = window.URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () { window.URL.revokeObjectURL(url); }, 1000);
    return true;
  }

  // Android : `<a download>` n'écrit rien dans une WebView. Les octets partent
  // au serveur local, qui dépose le fichier daté dans le dossier associé (ou
  // Téléchargements) ; le playlist.json du dossier est réécrit dans la même
  // passe, pour que le fichier relu par le desktop suive la playlist exportée.
  function saveJsonMobile(text, name) {
    var save = window.MobileSave;
    if (!save || typeof save.available !== 'function' || !save.available()
      || typeof save.save !== 'function') return Promise.resolve(false);
    var FL = window.FolderLibrary;
    var folderWrite = FL && typeof FL.hasDirectory === 'function' && FL.hasDirectory()
      && typeof FL.writePlaylist === 'function'
      ? Promise.resolve().then(function () { return FL.writePlaylist(text); }).catch(function () { return false; })
      : Promise.resolve(null);
    return save.save(new window.Blob([text], { type: 'application/json' }), name)
      .then(function (result) {
        var where = typeof save.label === 'function' ? save.label(result) : '';
        folderNotice('playlist.exportSaved', { path: where || name });
        return folderWrite.then(function () { return true; });
      })
      .catch(function () {
        folderNotice('playlist.exportFailed');
        return folderWrite.then(function () { return false; });
      });
  }

  function saveJson() {
    if (!state.items.length) return false;
    var text = JSON.stringify(serialize(), null, 2);
    var name = jsonFileName();
    if (window.ReactNativeWebView) return saveJsonMobile(text, name);
    return download(text, name);
  }

  // Vider la liste affichée. Une playlist locale n'est vidée qu'en mémoire ;
  // la playlist serveur garde son comportement existant.
  function clearAll() {
    // Vider la playlist n'est pas une commande de transport : le morceau en
    // cours continue, comme pour toute autre modification de la liste. Seuls
    // ▶ sur une ligne et « >> » changent ce qui est joué.
    stopMixKeepingPlayback();
    if (state.ephemeral) {
      setLocalItems([]);
      return Promise.resolve(true);
    }
    if (!available()) return Promise.resolve(false);
    return api().fetch('/api/queue', { method: 'DELETE' })
      .then(function (res) { return res.ok; })
      .then(function (ok) {
        return refresh().then(function () { return ok; });
      })
      .catch(function () { return false; });
  }

  // Le mix automatique suit la playlist : la liste vidée le désarme. Sans
  // `keepPlaying`, PlaylistMix.stop() mettrait les deux voies en pause et
  // couperait net le morceau que l'utilisateur écoute.
  function stopMixKeepingPlayback() {
    var M = window.PlaylistMix;
    if (M && typeof M.isRunning === 'function' && M.isRunning() && typeof M.stop === 'function') {
      M.stop({ keepPlaying: true });
    }
  }

  function normalizeImportRow(row) {
    if (!row || typeof row !== 'object') return null;
    var id = typeof row.id === 'string' ? row.id.trim() : '';
    var src = row.src === 'sc' ? 'sc' : (row.src === 'local' ? 'local' : 'yt');
    var path = typeof row.path === 'string' ? row.path.trim() : '';
    // Une entrée locale est identifiée par son chemin relatif.
    if (src === 'local') {
      if (!path) path = id;
      if (!path || path.startsWith('/') || path.indexOf(String.fromCharCode(92)) !== -1 || /^[A-Za-z]:/.test(path)
        || path.split('/').some(function (part) { return !part || part === '.' || part === '..'; })) return null;
      id = path;
    } else if (src === 'yt' && !/^[A-Za-z0-9_-]{11}$/.test(id)) {
      return null;
    } else if (src === 'sc' && !/^\d{6,}$/.test(id)) {
      return null;
    }
    return {
      id: id,
      src: src,
      path: path,
      url: typeof row.url === 'string' ? row.url : '',
      size: Number(row.size) || 0,
      title: typeof row.title === 'string' ? row.title : '',
      uploader: typeof row.uploader === 'string' ? row.uploader : '',
      duration: Number(row.duration) || 0,
      thumbnailUrl: typeof row.thumbnailUrl === 'string' ? row.thumbnailUrl : '',
      cueAt: Number(row.cueAt) || 0,
      cueEndAt: Number(row.cueEndAt) || 0,
      // Absent d'une playlist v1/v2 antérieure : bornes saisies.
      cueFit: row.cueFit === true,
      // Une playlist v1/v2 sans ce champ reste entièrement incluse.
      included: row.included !== false,
    };
  }

  function parseImportItems(text) {
    var payload = null;
    try { payload = JSON.parse(text); } catch (_) { return null; }
    var raw = Array.isArray(payload) ? payload
      : (payload && Array.isArray(payload.items) ? payload.items : null);
    if (!raw) return null;
    var items = [];
    for (var i = 0; i < raw.length; i++) {
      var item = normalizeImportRow(raw[i]);
      if (item) items.push(item);
    }
    return raw.length && !items.length ? null : items;
  }

  function postItems(items, allowDuplicates, skipRefresh, throwOnError) {
    return api().fetch('/api/queue' + (allowDuplicates ? '?duplicates=1' : ''), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: items }),
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        return skipRefresh ? data : refresh().then(function () { return data; });
      })
      .catch(function (err) {
        if (throwOnError) throw err;
        return null;
      });
  }

  function utf8Length(text) {
    if (typeof window.TextEncoder === 'function') return new window.TextEncoder().encode(text).length;
    return window.unescape(encodeURIComponent(text)).length;
  }

  // POST the folder list in bounded chunks; the Express JSON parser is capped at 256 KiB.
  function chunkItems(items) {
    var maxBytes = 192 * 1024;
    var fixedBytes = utf8Length('{"items":[') + utf8Length(']}');
    var batches = [];
    var batch = [];
    var bytes = fixedBytes;
    items.forEach(function (item) {
      var itemBytes = utf8Length(JSON.stringify(item));
      var separator = batch.length ? 1 : 0;
      if (batch.length && bytes + separator + itemBytes > maxBytes) {
        batches.push(batch);
        batch = [];
        bytes = fixedBytes;
        separator = 0;
      }
      if (bytes + separator + itemBytes > maxBytes) throw new Error('playlist-entry-too-large');
      batch.push(item);
      bytes += separator + itemBytes;
    });
    if (batch.length) batches.push(batch);
    return batches;
  }

  function persistedItemsMatch(data, items) {
    if (!data || Number(data.count) !== items.length || !Array.isArray(data.items)
      || data.items.length !== items.length) return false;
    for (var i = 0; i < items.length; i += 1) {
      if (!data.items[i] || JSON.stringify(exportRow(data.items[i])) !== JSON.stringify(exportRow(items[i]))) return false;
    }
    return true;
  }

  function persistFolderItems(items, allowDuplicates) {
    // The Android shell intentionally has no persisted /api/queue store. Keep
    // SAF-built entries in the WebView state and only write playlist.json there.
    if (window.ReactNativeWebView) {
      return Promise.resolve({ ok: true, count: items.length, localOnly: true });
    }
    if (!available()) return Promise.resolve(null);
    var batches;
    try { batches = chunkItems(items); } catch (_) { return Promise.resolve(null); }
    return api().fetch('/api/queue', { method: 'DELETE' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
      })
      .then(function () {
        return batches.reduce(function (chain, batch) {
          return chain.then(function () {
            return postItems(batch, allowDuplicates, true, true).then(function (data) {
              if (!data || Number(data.added) !== batch.length) throw new Error('playlist-entry-rejected');
            });
          });
        }, Promise.resolve());
      })
      .then(function () {
        return fetchQueueData().then(function (data) {
          if (!persistedItemsMatch(data, items)) throw new Error('playlist-verification-failed');
          state.ephemeral = false;
          apply(data);
          return { ok: true, count: items.length };
        });
      })
      .catch(function (err) {
        if (window.console) console.warn('queue-panel: playlist locale non synchronisée — ' + (err && err.message ? err.message : err));
        return null;
      });
  }

  function commitFolderItems(items, successKey, allowDuplicates, FL) {
    // A new folder scan starts a fresh playlist; previous exclusions must not
    // leak into it through any caller or persisted mobile snapshot.
    items = (items || []).map(function (item) {
      return Object.assign({}, item, { included: true });
    });
    setLocalItems(items);
    var folderWrite = FL && typeof FL.writePlaylist === 'function'
      ? Promise.resolve().then(function () { return FL.writePlaylist(JSON.stringify(serialize(), null, 2)); })
        .catch(function () { return false; })
      : Promise.resolve(null);
    return Promise.all([persistFolderItems(items, allowDuplicates), folderWrite]).then(function (results) {
      var data = results[0];
      var written = results[1];
      if (written === false) folderNotice('playlist.folderWriteFailed');
      else folderNotice(data ? successKey : 'playlist.folderServerFailed', { count: items.length });
      return data;
    });
  }

  // Le contrôle Load ajoute ; après création locale, il ajoute en mémoire.
  function importJson(text) {
    var items = parseImportItems(text);
    if (!items || !items.length) return Promise.resolve(null);
    if (state.ephemeral) return Promise.resolve(setLocalItems(items, true));
    if (!available()) return Promise.resolve(null);
    return postItems(items, true);
  }

  // ===== Playlist créée depuis un dossier de MP3 =====

  function localRow(scanned) {
    var name = String(scanned.name || scanned.path || '').split('/').pop();
    return {
      id: scanned.path,
      src: 'local',
      path: scanned.path,
      url: '',
      size: Number(scanned.size) || 0,
      title: name.replace(/\.[^.]+$/, ''),
      uploader: '',
      duration: 0,
      thumbnailUrl: '',
      cueAt: 0,
      cueEndAt: 0,
      included: true,
    };
  }

  // Avis du dossier : ligne de statut dans la popup, jamais une alerte
  // bloquante — elle exigeait un clic pour « Playlist reconstruite : 269
  // pistes », alors que le résultat est déjà visible dans la liste.
  var NOTICE_MS = 6000;

  function hideNotice() {
    if (state.noticeTimer) { clearTimeout(state.noticeTimer); state.noticeTimer = null; }
    if (els.notice) { els.notice.hidden = true; els.notice.textContent = ''; }
  }

  function folderNotice(key, params) {
    var messages = {
      'playlist.folderTracksReplaced': 'Playlist reconstruite depuis le dossier : {{count}} pistes, playlist.json mis à jour.',
      'playlist.folderNoAudio': 'Aucun morceau audio : playlist et playlist.json mis à jour, avec 0 piste.',
      'playlist.folderWriteFailed': 'Playlist créée depuis le dossier, mais impossible de mettre à jour playlist.json.',
      'playlist.folderServerFailed': 'Playlist et playlist.json mises à jour localement, mais la synchronisation du serveur n’a pas pu être confirmée.',
      'playlist.exportSaved': 'Playlist exportée : {{path}}',
      'playlist.exportFailed': 'Export de la playlist impossible.',
      'playlist.folderOperationFailed': 'Impossible de lire le dossier sélectionné.',
    };
    var message = window.I18n && typeof window.I18n.t === 'function'
      ? window.I18n.t(key, params)
      : String(messages[key] || messages['playlist.folderOperationFailed'])
        .replace(/\{\{(\w+)\}\}/g, function (match, name) {
          return params && params[name] !== undefined ? String(params[name]) : match;
        });
    if (!els.notice) return;
    if (state.noticeTimer) clearTimeout(state.noticeTimer);
    // Vider d'abord : deux avis de même texte se succèdent (deux dossiers
    // enchaînés), et le second doit réapparaître comme un avis neuf.
    els.notice.textContent = '';
    els.notice.textContent = message;
    els.notice.hidden = false;
    state.noticeTimer = setTimeout(hideNotice, NOTICE_MS);
  }

  function addFolderRows(FL) {
    return FL.scan().then(function (scanned) {
      var items = scanned.map(localRow);
      return commitFolderItems(items,
        items.length ? 'playlist.folderTracksReplaced' : 'playlist.folderNoAudio', true, FL);
    });
  }

  // Re-scan the selected folder every time, then rebuild playlist.json from the
  // folder's actual audio files. An existing playlist.json is output, not input.
  function createFromFolder() {
    if (state.folderOperation) return state.folderOperation;
    var folderButton = document.getElementById('queue-folder-json');
    var wasDisabled = !!(folderButton && folderButton.disabled);
    if (folderButton) {
      folderButton.disabled = true;
      folderButton.setAttribute('aria-busy', 'true');
    }
    var operation = createFromFolderOnce();
    state.folderOperation = operation;
    operation.finally(function () {
      if (state.folderOperation !== operation) return;
      state.folderOperation = null;
      if (folderButton) {
        folderButton.disabled = wasDisabled;
        folderButton.removeAttribute('aria-busy');
      }
    });
    return operation;
  }

  function createFromFolderOnce() {
    var FL = window.FolderLibrary;
    if (!FL) return Promise.resolve(null);
    // The button always opens a fresh directory picker; a cached handle is not a selection.
    var selection;
    try { selection = FL.pick(); } catch (err) { selection = Promise.reject(err); }
    return Promise.resolve(selection).then(function (folder) {
      if (!folder) return null;
      return addFolderRows(FL);
    }).catch(function (err) {
      if (window.console) console.warn('queue-panel: dossier ignoré — ' + (err && err.message ? err.message : err));
      folderNotice('playlist.folderOperationFailed');
      return null;
    });
  }

  function onBodyClick(event) {
    var target = event.target;
    if (!target || !target.closest) return;
    // Vignette ou titre : fiche du fichier de l'entrée.
    var infoTarget = target.closest('.queue-thumb-wrap, .queue-title');
    if (infoTarget && els.body.contains(infoTarget)) {
      var infoRow = infoTarget.closest('.queue-row');
      var infoPosition = infoRow ? Number(infoRow.dataset.position) : NaN;
      if (Number.isInteger(infoPosition) && infoPosition >= 0) openInfo(infoPosition);
      return;
    }
    var infoBtn = target.closest('.queue-info-btn');
    if (infoBtn && els.body.contains(infoBtn)) {
      var infoPosition = Number(infoBtn.dataset.position);
      if (Number.isInteger(infoPosition) && infoPosition >= 0) openInfo(infoPosition);
      return;
    }
    var play = target.closest('.queue-play');
    if (play && els.body.contains(play)) {
      var playIndex = Number(play.dataset.index);
      var item = state.items[playIndex];
      if (!item || !Number.isInteger(playIndex) || playIndex < 0
        || typeof state.onPlayItem !== 'function') return;
      // Aucun verrou : un nouveau clic remplace la piste en cours de
      // chargement (l'application garde la dernière sélection).
      var result;
      try { result = state.onPlayItem(item); } catch (err) { result = Promise.reject(err); }
      Promise.resolve(result).catch(function (err) {
        if (window.console) console.warn('queue-panel: lecture de la piste impossible — ' + (err && err.message ? err.message : err));
      });
      return;
    }
    var button = target.closest('.queue-del');
    if (!button || !els.body.contains(button)) return;
    var index = Number(button.dataset.index);
    if (!Number.isInteger(index) || index < 0) return;
    removeAt(index, button);
  }

  function startTimer() {
    stopTimer();
    state.timer = window.setInterval(refresh, POLL_MS);
  }

  function stopTimer() {
    if (state.timer) {
      window.clearInterval(state.timer);
      state.timer = null;
    }
  }

  function open() {
    if (!els.root) return;
    state.open = true;
    els.root.hidden = false;
    // Le filtre de la dernière visite est réappliqué tel quel.
    setQuery(state.query, { persist: false });
    render();
    // À l'ouverture, le morceau en cours (tête du mix ou piste chargée sur une
    // voie) vient en tête de liste ; `render()` ne l'a que rendu visible. Si la
    // fenêtre a dû être reconstruite autour de sa ligne, on repeint l'état.
    if (followPlayingRow(playingPosition(), 'start')) renderMixUi();
    // Geste utilisateur : moment autorisé pour retrouver le dossier et donc les
    // pochettes locales, perdues au rechargement de la page.
    ensureFolderAccess(true);
    refresh();
    startTimer();
  }

  function close() {
    if (!els.root) return;
    state.open = false;
    els.root.hidden = true;
    // La fiche du fichier ne survit pas à la popup qui l'a ouverte.
    closeInfo();
    stopTimer();
  }

  function showFolderAssociation() {
    if (els.folderLink) els.folderLink.hidden = false;
  }

  function isOpen() { return state.open; }

  function init(options) {
    // The Android shell intentionally has no persistent /api/queue backend;
    // keep its playlist in this WebView so deck adds and folder mixes work.
    if (window.ReactNativeWebView) state.ephemeral = true;
    els.root = document.getElementById('queue-modal');
    els.body = document.getElementById('queue-body');
    els.totals = document.getElementById('queue-totals');
    els.openBtn = document.getElementById('queue-open-btn');
    els.openCount = document.getElementById('queue-open-count');
    els.mixToggle = document.getElementById('queue-mix-toggle');
    els.folderLink = document.getElementById('queue-folder-link');
    els.mixStatus = document.getElementById('queue-mix-status');
    els.notice = document.getElementById('queue-notice');
    els.search = document.getElementById('queue-search-input');
    els.searchClear = document.getElementById('queue-search-clear');
    els.searchCount = document.getElementById('queue-search-count');
    els.includeVisible = document.getElementById('queue-include-visible');
    els.next = document.getElementById('queue-next');
    els.shuffle = document.getElementById('queue-shuffle');
    // Ordre aléatoire restauré avant le premier rendu : les bandeaux des decks
    // et « >> » doivent annoncer la même suite qu'avant le rechargement.
    var storedShuffle = readStoredShuffle();
    if (storedShuffle) {
      state.shuffle = storedShuffle.on;
      state.shuffleSeed = storedShuffle.seed;
    }
    // Filtre de recherche restauré dès l'initialisation : la popup rouverte
    // montre la liste filtrée de la fois précédente.
    var storedQuery = readStoredQuery();
    if (storedQuery) {
      state.query = storedQuery;
      if (els.search) els.search.value = storedQuery;
    }
    els.infoModal = document.getElementById('queue-info-modal');
    els.infoList = document.getElementById('queue-info-list');
    els.infoMore = document.getElementById('queue-info-more');
    els.infoArtwork = document.getElementById('queue-info-artwork');
    if (els.infoArtwork) {
      // Une pochette illisible masque l'emplacement plutôt que d'afficher un
      // cadre cassé à côté des champs.
      els.infoArtwork.addEventListener('error', function () { els.infoArtwork.hidden = true; });
    }
    els.infoSubtitle = document.getElementById('queue-info-subtitle');
    els.infoDescription = document.getElementById('queue-info-description');
    els.infoDescriptionBody = document.getElementById('queue-info-description-body');
    els.infoIdentify = document.getElementById('queue-info-identify');
    state.listeners = [].concat((options && options.onCountChange) || []);
    state.onPlayItem = options && typeof options.onPlayItem === 'function' ? options.onPlayItem : null;
    if (window.ReactNativeWebView) {
      var restoredItems = restoreMobileQueue();
      if (restoredItems) setLocalItems(restoredItems);
    }

    // Mix automatique : le module ne touche pas au DOM, il publie un statut.
    if (window.PlaylistMix && typeof window.PlaylistMix.init === 'function') {
      window.PlaylistMix.init({ onChange: renderMixUi });
    }
    // Dossier musique du serveur : présence connue dès l'ouverture.
    if (window.MusicLibrary && typeof window.MusicLibrary.refresh === 'function') {
      window.MusicLibrary.refresh().then(renderMixUi, renderMixUi);
    }
    // Handle du dossier déjà autorisé : on le reprend sans rien demander, pour
    // que les vignettes locales soient là dès le premier rendu.
    ensureFolderAccess(false);

    if (els.root) {
      // Avis du dossier : clic pour le faire disparaître avant les 6 s.
      if (els.notice) els.notice.addEventListener('click', hideNotice);
      els.root.querySelectorAll('[data-close-modal="queue"]').forEach(function (node) {
        node.addEventListener('click', close);
      });
      if (els.body) {
        // Rendu par tranches : la fin de la liste en réclame une autre.
        els.body.addEventListener('scroll', extendOnScroll, { passive: true });
        els.body.addEventListener('click', onBodyClick);
        // Case d'inclusion : événement `change` (coche/décoche), pas `click`.
        els.body.addEventListener('change', onBodyChange);
      }

      // Champ de recherche : filtre d'affichage. Une requête non vide est
      // effacée par ✕ ou Échap sans fermer la popup.
      if (els.search) {
        els.search.addEventListener('input', function () { setQuery(els.search.value); });
        els.search.addEventListener('keydown', function (event) {
          if (event.key !== 'Escape' || !state.query) return;
          event.preventDefault();
          event.stopPropagation();
          setQuery('');
          els.search.focus();
        });
      }
      if (els.searchClear) {
        els.searchClear.addEventListener('click', function () {
          setQuery('');
          if (els.search) els.search.focus();
        });
      }
      if (els.includeVisible) {
        els.includeVisible.addEventListener('change', function () { setIncludedVisible(); });
      }
      // Fiche du fichier : croix et fond, comme les autres popups de l'app
      // (`data-close-modal`). Une réponse en vol est invalidée par closeInfo.
      if (els.infoModal) {
        els.infoModal.querySelectorAll('[data-close-modal="queue-info"]').forEach(function (node) {
          node.addEventListener('click', closeInfo);
        });
        if (els.infoIdentify) els.infoIdentify.addEventListener('click', function () {
          if (!infoState.item || !window.IdentifySong || typeof window.IdentifySong.identifyTrack !== 'function') return;
          window.IdentifySong.identifyTrack(infoState.item);
        });
      }

      var saveBtn = document.getElementById('queue-save-json');
      var loadBtn = document.getElementById('queue-load-json');
      var fileInput = document.getElementById('queue-load-input');
      var folderBtn = document.getElementById('queue-folder-json');
      if (saveBtn) saveBtn.addEventListener('click', function () { saveJson(); });
      var clearBtn = document.getElementById('queue-clear');
      if (clearBtn) clearBtn.addEventListener('click', function () { clearAll(); });
      if (folderBtn) folderBtn.addEventListener('click', function () { createFromFolder(); });
      if (els.folderLink) {
        // Association seule : aucun scan, aucune entrée ajoutée, aucune
        // écriture. Sert uniquement à rendre jouables les MP3 déjà en liste.
        els.folderLink.addEventListener('click', function () {
          var FL = window.FolderLibrary;
          if (!FL || typeof FL.pick !== 'function') return;
          FL.pick().then(function (handle) {
            if (!handle) return;
            renderMixUi();
            render();
          });
        });
      }
      if (els.mixToggle) {
        els.mixToggle.addEventListener('click', function () {
          var M = window.PlaylistMix;
          if (!M) return;
          if (M.isRunning()) M.stop(); else M.start();
        });
      }
      if (els.next) els.next.addEventListener('click', function () { playNext(); });
      if (els.shuffle) els.shuffle.addEventListener('click', function () { toggleShuffle(); });
      if (loadBtn && fileInput) {
        loadBtn.addEventListener('click', function () {
          fileInput.value = '';
          fileInput.click();
        });
        fileInput.addEventListener('change', function () {
          var file = fileInput.files && fileInput.files[0];
          if (!file) return;
          if (typeof file.text === 'function') {
            file.text().then(function (txt) { importJson(txt); });
          } else {
            var reader = new window.FileReader();
            reader.onload = function () { importJson(String(reader.result || '')); };
            reader.readAsText(file);
          }
        });
      }
      document.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape') return;
        // La fiche du fichier se ferme d'abord : la popup playlist reste ouverte.
        if (infoOpen()) { closeInfo(); return; }
        if (state.open) close();
      });
    }

    var buttons = document.querySelectorAll('.deck-queue-btn');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].addEventListener('click', open);
    }
    if (els.openBtn) els.openBtn.addEventListener('click', open);

    refresh();
  }

  window.QueuePanel = {
    init: init,
    open: open,
    close: close,
    refresh: refresh,
    invalidate: invalidate,
    add: add,
    top: top,
    take: take,
    serialize: serialize,
    saveJson: saveJson,
    clearAll: clearAll,
    importJson: importJson,
    createFromFolder: createFromFolder,
    items: function () {
      return state.items.map(function (item) { return Object.assign({}, item); });
    },
    isOpen: isOpen,
    openTrackInfo: openTrackInfo,
    showFolderAssociation: showFolderAssociation,
    setNowPlaying: setNowPlaying,
    upcoming: upcoming,
    setCues: setCues,
    setQuery: setQuery,
    normalizeSearch: normalizeSearch,
    // Renommage d'un fichier local : chemin réécrit dans la playlist.
    renameLocal: renameLocal,
    // Périmètre de lecture : le mix et « >> » ne sortent jamais du filtre.
    matchesQuery: matchesQuery,
    query: currentQuery,
    // Ordre de lecture partagé avec le mix : aléatoire (🔀) ou croissant.
    orderPositions: orderPositions,
    isShuffled: isShuffled,
    filteredCount: filteredCount,
    count: function () { return state.count; },
  };
})();
