/* English summary: Create local API sessions and send authenticated backend requests. */
/* local-api.js — session et fetch authentifié vers le backend Express local */
(function () {
  'use strict';

  var tokenPromise = null;
  var healthPromise = null;

  function isHttp() {
    try { return window.location.protocol === 'http:' || window.location.protocol === 'https:'; }
    catch (_) { return false; }
  }

  function isLocalApiUrl(url) {
    if (!isHttp()) return false;
    try {
      var parsed = new URL(url, window.location.href);
      return parsed.origin === window.location.origin && parsed.pathname.indexOf('/api/') === 0;
    } catch (_) { return false; }
  }

  function getToken(force) {
    if (!isHttp()) return Promise.reject(new Error('Backend local indisponible en file://'));
    if (force) tokenPromise = null;
    if (!tokenPromise) {
      tokenPromise = window.fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' })
        .then(function (res) {
          if (!res.ok) throw new Error('Session locale HTTP ' + res.status);
          return res.json();
        })
        .then(function (data) {
          if (!data || !data.token) throw new Error('Jeton local absent');
          return String(data.token);
        })
        .catch(function (err) { tokenPromise = null; throw err; });
    }
    return tokenPromise;
  }

  function authorizedFetch(url, options) {
    options = Object.assign({}, options || {});
    if (!isLocalApiUrl(url) || /\/api\/(session|health|ready)(?:\/|$)/.test(new URL(url, window.location.href).pathname)) {
      return window.fetch(url, options);
    }
    return getToken(false).then(function (token) {
      var headers = new Headers(options.headers || {});
      headers.set('X-Local-Token', token);
      options.headers = headers;
      options.credentials = 'same-origin';
      return window.fetch(url, options).then(function (res) {
        if (res.status !== 403) return res;
        return getToken(true).then(function (fresh) {
          headers.set('X-Local-Token', fresh);
          return window.fetch(url, options);
        });
      });
    });
  }

  function getHealth(force) {
    if (!isHttp()) return Promise.resolve({ ok: false, ready: false, capabilities: { metadata: false, audio: false } });
    if (force) healthPromise = null;
    if (!healthPromise) {
      healthPromise = window.fetch('/api/health', { cache: 'no-store', credentials: 'same-origin' })
        .then(function (res) { return res.ok ? res.json() : Promise.reject(new Error('Health HTTP ' + res.status)); })
        .catch(function () { return { ok: false, ready: false, capabilities: { metadata: false, audio: false } }; });
    }
    return healthPromise;
  }

  // Enveloppe unique des appels d'API : un timeout dur, un seul retry sur un
  // échec rejouable (réseau, timeout, 5xx, 429) et un résultat TYPÉ. Elle ne
  // lève jamais : l'appelant décide de ce qu'il montre à l'utilisateur.
  var REQUEST_TIMEOUT_MS = 8000;
  var RETRYABLE_STATUS = [429, 500, 502, 503, 504];

  function readBody(res) {
    return res.text().then(function (text) {
      if (!text) return null;
      try { return JSON.parse(text); } catch (_) { return text; }
    }).catch(function () { return null; });
  }

  function requestOnce(url, options, timeoutMs) {
    var controller = typeof window.AbortController === 'function' ? new window.AbortController() : null;
    var timedOut = false;
    var timer = null;
    var send = Object.assign({}, options);
    if (controller) {
      send.signal = controller.signal;
      timer = setTimeout(function () {
        timedOut = true;
        try { controller.abort(); } catch (_) { /* déjà terminé */ }
      }, timeoutMs);
    }
    function clear() { if (timer) { clearTimeout(timer); timer = null; } }
    return authorizedFetch(url, send).then(function (res) {
      return readBody(res).then(function (data) {
        clear();
        return {
          ok: res.ok,
          status: res.status,
          data: data,
          code: res.ok ? '' : 'http',
          retryable: RETRYABLE_STATUS.indexOf(res.status) !== -1,
        };
      });
    }, function (err) {
      clear();
      var message = String((err && err.message) || '');
      return {
        ok: false,
        status: 0,
        data: null,
        // file://, session refusée, réseau coupé, délai : quatre causes, quatre
        // messages côté interface, jamais un texte d'exception.
        code: timedOut ? 'timeout' : (/file:|disponible en file:/.test(message) ? 'unavailable' : 'network'),
        retryable: true,
      };
    });
  }

  function request(url, options) {
    var opts = Object.assign({}, options || {});
    var timeoutMs = Number(opts.timeoutMs) || REQUEST_TIMEOUT_MS;
    var retries = opts.retries === undefined ? 1 : Math.max(0, Math.floor(Number(opts.retries) || 0));
    delete opts.timeoutMs;
    delete opts.retries;
    function attempt(left) {
      return requestOnce(url, opts, timeoutMs).then(function (result) {
        if (result.ok || !result.retryable || left <= 0) return result;
        return attempt(left - 1);
      });
    }
    return attempt(retries);
  }

  window.LocalAPI = {
    available: isHttp,
    fetch: authorizedFetch,
    request: request,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    getToken: getToken,
    getHealth: getHealth,
  };
})();
