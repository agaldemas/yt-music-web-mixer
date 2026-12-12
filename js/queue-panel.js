/* queue-panel.js — Vue playlist (popup partagée)
 *
 * Source unique : GET /api/queue (server/routes/queue.js). Ce module ne
 * décide de rien côté serveur : il affiche les entrées dans l'ordre, montre
 * l'état du cache et retire une ligne par son index affiché (la position se
 * décale après chaque retrait, donc on relit la file après un DELETE).
 *
 * Aucune donnée serveur n'est injectée en HTML : titres, artistes et URL de
 * vignette passent par textContent / attributs, jamais par innerHTML.
 */
(function () {
  'use strict';

  var POLL_MS = 3000;
  var state = {
    items: [],
    count: 0,
    totals: null,
    open: false,
    loading: false,
    timer: null,
    inflight: null,
    pendingRefresh: false,
    listeners: [],
  };
  var els = { root: null, body: null, totals: null, openBtn: null, openCount: null };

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
  }

  function apply(data) {
    var items = data && Array.isArray(data.items) ? data.items : [];
    state.items = items;
    state.count = data && Number.isFinite(Number(data.count)) ? Number(data.count) : items.length;
    state.totals = (data && data.totals) || null;
    notify();
    if (state.open) render();
  }

  function setError() {
    // File illisible ou serveur absent : rien à afficher, pas de message
    // d'erreur dans la popup.
    state.items = [];
    state.count = 0;
    state.totals = null;
    notify();
    if (state.open) render();
  }

  function refresh() {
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
    state.inflight = api().fetch('/api/queue', { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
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

  function buildRow(item, position) {
    var row = el('div', 'queue-row');
    row.dataset.index = String(item.index);
    row.dataset.position = String(position);

    row.appendChild(el('span', 'queue-index', String(position + 1)));

    var thumbWrap = el('span', 'queue-thumb-wrap');
    if (item.thumbnailUrl) {
      var img = document.createElement('img');
      img.className = 'queue-thumb';
      img.src = item.thumbnailUrl;
      img.alt = '';
      img.loading = 'lazy';
      img.addEventListener('error', function () {
        if (img.parentNode) img.parentNode.replaceChild(el('span', 'queue-thumb queue-thumb-empty', '♪'), img);
      });
      thumbWrap.appendChild(img);
    } else {
      thumbWrap.appendChild(el('span', 'queue-thumb queue-thumb-empty', '♪'));
    }
    row.appendChild(thumbWrap);

    var main = el('span', 'queue-main');
    main.appendChild(el('span', 'queue-title', item.title || 'Titre indisponible'));
    main.appendChild(el('span', 'queue-artist', item.uploader || (item.src === 'local' ? (item.path || '') : '—')));
    row.appendChild(main);

    row.appendChild(el('span', 'queue-duration', item.duration > 0 ? fmtTime(item.duration) : '—'));

    // Extrait programmé : début → fin. Sans fin, un seul cue de départ.
    var cueStart = Number(item.cueAt) || 0;
    var cueEnd = Number(item.cueEndAt) || 0;
    var cue = el('span', 'queue-cue', fmtTime(cueStart) + (cueEnd > cueStart ? ' → ' + fmtTime(cueEnd) : ''));
    if (window.I18n) {
      window.I18n.bindAttribute(cue, 'title', cueEnd > cueStart ? 'tooltips.playlist.cueRange' : 'tooltips.playlist.cueStart',
        cueEnd > cueStart ? { start: fmtTime(cueStart), end: fmtTime(cueEnd) } : undefined);
    }
    row.appendChild(cue);

    var status = statusLabel(item);
    row.appendChild(el('span', 'queue-status ' + status.cls, status.text));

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

  function render() {
    if (!els.body) return;
    els.body.textContent = '';

    if (els.totals) {
      var totals = state.totals;
      els.totals.textContent = (totals && state.items.length)
        ? (state.count + (state.count > 1 ? ' morceaux · ' : ' morceau · ') + fmtTime(totals.durationSec || 0))
        : '';
    }

    // Aucune entrée : rien à afficher, pas de texte d'erreur ni d'état vide.
    if (!state.items.length) { renderMixUi(); return; }

    var list = el('div', 'queue-list');
    for (var i = 0; i < state.items.length; i++) {
      list.appendChild(buildRow(state.items[i], i));
    }
    els.body.appendChild(list);
    renderMixUi();
  }

  // ===== Mix automatique (js/playlist-mix.js) =====

  function mix() { return window.PlaylistMix; }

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
      els.mixToggle.disabled = !running && !state.items.length;
    }
    // Uniquement quand des MP3 de la liste ne sont pas résolubles : bouton
    // d'association d'un dossier, à un clic, sans toucher à la playlist.
    if (els.folderLink) els.folderLink.hidden = !(st && st.folderMissing && !running);
    if (els.mixStatus) {
      if (!running) {
        els.mixStatus.textContent = st && st.hint ? st.hint : '';
      } else {
        var line = 'Mix ' + (st.index + 1) + '/' + st.total + ' · ' + st.deck + ' · ' + (st.title || '—');
        if (st.next) line += ' — suite : ' + st.next;
        if (st.skipped) line += ' · ' + st.skipped + ' ignoré' + (st.skipped > 1 ? 's' : '');
        if (st.folderMissing) line += ' · dossier des MP3 non associé (📁 Depuis dossier)';
        els.mixStatus.textContent = line;
      }
    }
    var rows = els.body ? els.body.querySelectorAll('.queue-row') : [];
    for (var i = 0; i < rows.length; i++) {
      var pos = Number(rows[i].dataset.position);
      rows[i].classList.toggle('is-mixing', running && pos === st.index);
      rows[i].classList.toggle('is-next', running && pos === st.index + 1);
    }
  }

  // Ajout d'une entrée (bouton « Envoyer ») : doublons autorisés — une même
  // piste peut être programmée deux fois dans une setlist. Puis relecture pour
  // que le badge et la popup reflètent la file immédiatement.
  function add(item) {
    if (!available() || !item) return Promise.resolve(null);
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

  // Tête de playlist : jouée par le bouton de tête de chaque voie.
  function top() { return state.items.length ? state.items[0] : null; }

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

  function saveJson() {
    if (!available() || !state.items.length) return false;
    return download(JSON.stringify(serialize(), null, 2), jsonFileName());
  }

  // Vide la playlist persistée. Arrête d'abord le mix : sinon l'enchaînement
  // continuerait sur une liste qui n'existe plus.
  function clearAll() {
    if (!available()) return Promise.resolve(false);
    var M = window.PlaylistMix;
    if (M && typeof M.isRunning === 'function' && M.isRunning() && typeof M.stop === 'function') M.stop();
    return api().fetch('/api/queue', { method: 'DELETE' })
      .then(function (res) { return res.ok; })
      .then(function (ok) {
        return refresh().then(function () { return ok; });
      })
      .catch(function () { return false; });
  }

  function normalizeImportRow(row) {
    if (!row || typeof row !== 'object') return null;
    var id = typeof row.id === 'string' ? row.id.trim() : '';
    var src = row.src === 'sc' ? 'sc' : (row.src === 'local' ? 'local' : 'yt');
    var path = typeof row.path === 'string' ? row.path.trim() : '';
    // Une entrée locale est identifiée par son chemin relatif.
    if (src === 'local') {
      if (!path) path = id;
      if (!path || path.startsWith('/') || path.indexOf('..') !== -1) return null;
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
    };
  }

  // Le chargement AJOUTE à la playlist existante (doublons autorisés : une
  // même piste peut être jouée deux fois). Entrées invalides ignorées en
  // silence, aucun message d'erreur dans la popup.
  // La version du document n'est JAMAIS un filtre : v1, v2, tableau nu et
  // version future passent par le même chemin (champs inconnus ignorés).
  function importJson(text) {
    if (!available()) return Promise.resolve(null);
    var payload = null;
    try { payload = JSON.parse(text); } catch (_) { return Promise.resolve(null); }
    var raw = Array.isArray(payload) ? payload
      : (payload && Array.isArray(payload.items) ? payload.items : []);
    var items = [];
    for (var i = 0; i < raw.length; i++) {
      var item = normalizeImportRow(raw[i]);
      if (item) items.push(item);
    }
    if (!items.length) return Promise.resolve(null);
    return api().fetch('/api/queue?duplicates=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: items }),
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) { return refresh().then(function () { return data; }); })
      .catch(function () { return null; });
  }

  // ===== Playlist créée depuis un dossier de MP3 =====

  // Titre/artiste : en-tête ID3 seulement (512 Ko), jamais le fichier entier.
  function readTag(file) {
    var fallback = { title: String(file.name || '').replace(/\.[^.]+$/, ''), uploader: '' };
    var slice = file && typeof file.slice === 'function'
      ? file.slice(0, 512 * 1024)
      : file;
    if (!slice || typeof slice.arrayBuffer !== 'function' || typeof window.extractAudioMetadata !== 'function') {
      return Promise.resolve(fallback);
    }
    return Promise.resolve(slice.arrayBuffer())
      .then(function (buf) {
        var meta = window.extractAudioMetadata(buf, file.type || 'audio/mpeg', file.name) || {};
        return { title: meta.title || fallback.title, uploader: meta.artist || '' };
      })
      .catch(function () { return fallback; });
  }

  function localRow(scanned) {
    return readTag(scanned.file).then(function (tag) {
      return {
        id: scanned.path,
        src: 'local',
        path: scanned.path,
        url: '',
        size: Number(scanned.size) || 0,
        title: tag.title,
        uploader: tag.uploader,
        duration: 0,
        thumbnailUrl: '',
        cueAt: 0,
        cueEndAt: 0,
      };
    });
  }

  // Choisit un dossier, scanne les morceaux, ajoute les entrées à la playlist
  // et écrit playlist.json DANS ce dossier (repli : téléchargement).
  function createFromFolder() {
    var FL = window.FolderLibrary;
    if (!FL || !available()) return Promise.resolve(null);
    return FL.pick().then(function (handle) {
      if (!handle) return null;
      return FL.scan(handle).then(function (scanned) {
        if (!scanned.length) return null;
        var rows = [];
        return scanned.reduce(function (chain, entry) {
          return chain.then(function () {
            return localRow(entry).then(function (row) { rows.push(row); });
          });
        }, Promise.resolve()).then(function () {
          // Sans `duplicates=1` : rescanner le même dossier ne double plus la
          // playlist (l'id d'une entrée locale est son chemin relatif).
          return api().fetch('/api/queue', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items: rows }),
          });
        }).then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        }).then(function (data) {
          return refresh().then(function () {
            var doc = buildDoc(rows.map(function (row, i) {
              return Object.assign({ index: i }, row);
            }));
            return FL.writePlaylist(JSON.stringify(doc, null, 2), FL.PLAYLIST_FILE)
              .then(function (result) {
                if (result !== 'written') {
                  download(JSON.stringify(doc, null, 2),
                    String(handle.name || 'playlist').replace(/[^\w.-]+/g, '-') + '-playlist.json');
                }
                return data;
              });
          });
        });
      });
    }).catch(function (err) {
      if (window.console) console.warn('queue-panel: dossier ignoré — ' + (err && err.message ? err.message : err));
      return null;
    });
  }

  function onBodyClick(event) {
    var target = event.target;
    if (!target || !target.closest) return;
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
    render();
    refresh();
    startTimer();
  }

  function close() {
    if (!els.root) return;
    state.open = false;
    els.root.hidden = true;
    stopTimer();
  }

  function isOpen() { return state.open; }

  function init(options) {
    els.root = document.getElementById('queue-modal');
    els.body = document.getElementById('queue-body');
    els.totals = document.getElementById('queue-totals');
    els.openBtn = document.getElementById('queue-open-btn');
    els.openCount = document.getElementById('queue-open-count');
    els.mixToggle = document.getElementById('queue-mix-toggle');
    els.folderLink = document.getElementById('queue-folder-link');
    els.mixStatus = document.getElementById('queue-mix-status');
    state.listeners = [].concat((options && options.onCountChange) || []);

    // Mix automatique : le module ne touche pas au DOM, il publie un statut.
    if (window.PlaylistMix && typeof window.PlaylistMix.init === 'function') {
      window.PlaylistMix.init({ onChange: renderMixUi });
    }
    // Dossier musique du serveur : présence connue dès l'ouverture.
    if (window.MusicLibrary && typeof window.MusicLibrary.refresh === 'function') {
      window.MusicLibrary.refresh().then(renderMixUi, renderMixUi);
    }

    if (els.root) {
      els.root.querySelectorAll('[data-close-modal="queue"]').forEach(function (node) {
        node.addEventListener('click', close);
      });
      if (els.body) els.body.addEventListener('click', onBodyClick);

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
        if (event.key === 'Escape' && state.open) close();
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
    count: function () { return state.count; },
  };
})();
