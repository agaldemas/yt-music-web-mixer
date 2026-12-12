/* English summary: Manage cross-window DJ messages and expose claim, expiry, and playback actions. */
/* deck-messages.js — messagerie DJ inter-fenêtres (SSE + POST)
 *
 * Une file FIFO vit côté serveur (server/messages.js). Chaque fenêtre ouvre
 * un flux EventSource et reçoit l'état de la tête de file. Ce module ne
 * dessine rien : il expose l'état et les actions, app.js fait le rendu.
 *
 * Fenêtre = une identité (`clientId` en sessionStorage). Un reload garde la
 * même, ce qui rend le `claim` idempotent pour son auteur.
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'deck-msg-client-id';
  var clientId = readClientId();
  var state = { head: null, pending: 0, enabled: false, started: false };
  var handlers = { onChange: null, onError: null };
  var stream = null;

  function readClientId() {
    var id = '';
    try {
      id = window.sessionStorage.getItem(STORAGE_KEY) || '';
      if (!id) {
        id = (window.crypto && typeof window.crypto.randomUUID === 'function')
          ? window.crypto.randomUUID()
          : ('c' + Date.now() + Math.random().toString(36).slice(2));
        window.sessionStorage.setItem(STORAGE_KEY, id);
      }
    } catch (_) {
      // sessionStorage refusé : identité éphémère, suffisante pour la session.
      id = 'c' + Date.now() + Math.random().toString(36).slice(2);
    }
    return id;
  }

  function isEnabled() {
    return !!(window.LocalAPI && typeof window.LocalAPI.available === 'function'
      && window.LocalAPI.available());
  }

  function notify() {
    if (typeof handlers.onChange === 'function') {
      handlers.onChange(state.head, state.pending);
    }
  }

  function apply(payload) {
    if (!payload) return;
    state.head = payload.head || null;
    state.pending = Number(payload.pending) || 0;
    notify();
  }

  function refresh() {
    if (!isEnabled()) return Promise.resolve();
    return window.LocalAPI.fetch('/api/msg/list', { cache: 'no-store' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) { if (data) apply(data); })
      .catch(function (err) {
        if (typeof handlers.onError === 'function') handlers.onError(err);
      });
  }

  function start(opts) {
    handlers.onChange = (opts && opts.onChange) || null;
    handlers.onError = (opts && opts.onError) || null;
    if (!isEnabled()) { state.enabled = false; return; }
    state.enabled = true;
    if (state.started) { refresh(); return; }
    state.started = true;

    refresh();

    window.LocalAPI.getToken().then(function (token) {
      if (stream) return;
      stream = new EventSource('/api/msg/events?t=' + encodeURIComponent(token));
      stream.addEventListener('update', function (event) {
        var data = null;
        try { data = JSON.parse(event.data); } catch (_) { return; }
        apply(data);
      });
      // Reconnexion : EventSource retente seul, mais les événements manqués ne
      // sont pas rejoués — on relit l'état complet.
      stream.onopen = function () { refresh(); };
      stream.onerror = function () {
        if (typeof handlers.onError === 'function') handlers.onError(new Error('Flux de messages interrompu'));
      };
    }).catch(function (err) {
      if (typeof handlers.onError === 'function') handlers.onError(err);
    });
  }

  function postJson(url, body, extraHeaders) {
    var headers = { 'Content-Type': 'application/json' };
    if (extraHeaders) {
      for (var key in extraHeaders) {
        if (Object.prototype.hasOwnProperty.call(extraHeaders, key)) headers[key] = extraHeaders[key];
      }
    }
    return window.LocalAPI.fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(body),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        var err = new Error(data && data.error ? data.error : 'Requête refusée');
        err.status = res.status;
        err.code = data && data.code ? data.code : '';
        if (data && data.by) err.by = data.by;
        throw err;
      });
    });
  }

  function send(payload) {
    payload = payload || {};
    return postJson('/api/msg/send', {
      from: { clientId: clientId },
      track: payload.track,
      cueAt: payload.cueAt,
    });
  }

  function claim(id, deck) {
    return postJson('/api/msg/claim', { id: id, deck: deck }, { 'X-Msg-Client': clientId })
      .then(function (data) {
        apply({ head: data.next, pending: null === data.next ? 0 : state.pending });
        return data;
      });
  }

  function expire(id) {
    return postJson('/api/msg/expire', { id: id }).then(function (data) {
      apply({ head: data.next, pending: null === data.next ? 0 : state.pending });
      return data;
    });
  }

  window.DeckMessages = {
    start: start,
    send: send,
    claim: claim,
    expire: expire,
    refresh: refresh,
    head: function () { return state.head; },
    pending: function () { return state.pending; },
    isEnabled: isEnabled,
    clientId: clientId,
  };
})();
