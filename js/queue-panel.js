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
  var els = { root: null, body: null, totals: null };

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
    if (item.cached) return { text: 'MP3', cls: 'is-cached' };
    var pct = item.progress && Number(item.progress.percent);
    if (Number.isFinite(pct)) return { text: '⬇ ' + Math.round(pct) + ' %', cls: 'is-downloading' };
    if (item.status === 'downloading') return { text: '⬇', cls: 'is-downloading' };
    return { text: '—', cls: 'is-queued' };
  }

  function buildRow(item, position) {
    var row = el('div', 'queue-row');
    row.dataset.index = String(item.index);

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
    main.appendChild(el('span', 'queue-artist', item.uploader || '—'));
    row.appendChild(main);

    row.appendChild(el('span', 'queue-duration', item.duration > 0 ? fmtTime(item.duration) : '—'));

    var cue = el('span', 'queue-cue', fmtTime(item.cueAt || 0));
    cue.title = 'Cue : position de départ dans le morceau';
    row.appendChild(cue);

    var status = statusLabel(item);
    row.appendChild(el('span', 'queue-status ' + status.cls, status.text));

    var del = el('button', 'queue-del', '🗑');
    del.type = 'button';
    del.title = 'Retirer de la playlist';
    del.setAttribute('aria-label', 'Retirer « ' + (item.title || 'cette entrée') + ' » de la playlist');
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
    if (!state.items.length) return;

    var list = el('div', 'queue-list');
    for (var i = 0; i < state.items.length; i++) {
      list.appendChild(buildRow(state.items[i], i));
    }
    els.body.appendChild(list);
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
    state.listeners = [].concat((options && options.onCountChange) || []);

    if (els.root) {
      els.root.querySelectorAll('[data-close-modal="queue"]').forEach(function (node) {
        node.addEventListener('click', close);
      });
      if (els.body) els.body.addEventListener('click', onBodyClick);
      document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && state.open) close();
      });
    }

    var buttons = document.querySelectorAll('.deck-queue-btn');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].addEventListener('click', open);
    }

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
    isOpen: isOpen,
    count: function () { return state.count; },
  };
})();
