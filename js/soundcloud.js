/* English summary: Wrap the SoundCloud Widget API behind the shared player interface. */
/* soundcloud.js — wrapper SoundCloud Widget API
 *
 * Remplace YTWrapper en mode « SoundCloud » : même interface que
 * YTWrapper.createPlayer / AudioPlayer.createAudioPlayer, mais le son est
 * joué par le widget officiel dans une iframe cross-origin.
 *
 * Conséquences assumées (cf. contrainte #1 de CLAUDE.md) :
 *   - aucun accès Web Audio (pas d'EQ, pas de BPM, pas de scratch) ;
 *   - crossfade uniquement via setVolume() ;
 *   - précision de position limitée à ce que le widget veut bien publier.
 *
 * Deux pièges évités :
 *   - `single_active=false` à l'embed ET à chaque load(), sinon les deux
 *     widgets se mettent en pause mutuellement (mix A/B impossible) ;
 *   - tous les getters du widget sont asynchrones (postMessage) : la position
 *     et la durée sont mises en cache depuis PLAY_PROGRESS / SEEK / READY.
 */
(function () {
  'use strict';

  var CFG = window.YT_CONFIG || {};
  var API_URL = 'https://w.soundcloud.com/player/api.js';
  var API_TIMEOUT_MS = CFG.API_LOAD_TIMEOUT_MS || 10000;
  var EMBED_BASE = 'https://w.soundcloud.com/player/';
  var DEFAULT_COLOR = '#3b82f6';
  var RE_TRACK_ID = /^\d{1,20}$/;

  // Mêmes constantes que YTWrapper : le reste de l'app ne connaît que celles-là.
  var STATE = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };

  var _ready = false;
  var _loading = false;
  var _queue = [];
  var _apiError = null;

  function clampVolume(v) {
    var n = Number(v);
    if (!isFinite(n)) return 100;
    return Math.max(0, Math.min(100, n));
  }

  function toSeconds(ms) {
    var n = Number(ms);
    return isFinite(n) && n > 0 ? n / 1000 : 0;
  }

  function toMillis(sec) {
    var n = Number(sec);
    return isFinite(n) && n > 0 ? Math.round(n * 1000) : 0;
  }

  // Accepte un ID numérique, une URL api.soundcloud.com ou un permalink.
  // Toute autre origine est refusée : on ne transmet jamais une URL arbitraire
  // au widget.
  function buildTrackUrl(input) {
    var raw = String(input == null ? '' : input).trim();
    if (!raw) return '';
    if (RE_TRACK_ID.test(raw)) return 'https://api.soundcloud.com/tracks/' + raw;
    try {
      var u = new URL(raw, 'https://soundcloud.com');
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
      if (u.hostname !== 'soundcloud.com' && !/\.soundcloud\.com$/.test(u.hostname)) return '';
      if (!/\/tracks\/|\/[^/]+\/[^/]+/.test(u.pathname)) return '';
      return u.href;
    } catch (_) {
      return '';
    }
  }

  function buildEmbedUrl(trackUrl, color) {
    return EMBED_BASE + '?url=' + encodeURIComponent(trackUrl)
      + '&color=' + encodeURIComponent(color || DEFAULT_COLOR)
      + '&auto_play=false&hide_related=true&show_comments=false'
      + '&show_user=true&show_teaser=false&show_artwork=true'
      + '&visual=false&single_active=false';
  }

  // Options passées à widget.load() : on repasse single_active=false à chaque
  // piste, sinon le widget revient à son comportement « un seul actif ».
  function loadOptions(callback) {
    return {
      callback: callback,
      auto_play: false,
      hide_related: true,
      show_comments: false,
      show_user: true,
      show_teaser: false,
      show_artwork: true,
      visual: false,
      single_active: false,
    };
  }

  function flushQueue() {
    var q = _queue;
    _queue = [];
    q.forEach(function (fn) {
      try { fn(); } catch (_) { /* une erreur individuelle ne bloque pas les autres */ }
    });
  }

  function loadApi() {
    if (window.SC && window.SC.Widget) {
      _ready = true;
      flushQueue();
      return;
    }
    if (_loading) return;
    _loading = true;

    var tag = document.createElement('script');
    function finish(message) {
      if (!_loading) return;
      _loading = false;
      clearTimeout(timer);
      _ready = !message;
      _apiError = message || null;
      flushQueue();
    }
    var timer = setTimeout(function () { finish('Délai de chargement du SDK SoundCloud dépassé.'); }, API_TIMEOUT_MS);
    tag.src = API_URL;
    tag.onload = function () {
      finish(window.SC && window.SC.Widget ? null : 'SDK SoundCloud indisponible.');
    };
    tag.onerror = function () {
      finish('Impossible de charger le SDK SoundCloud.');
    };
    document.head.appendChild(tag);

  }

  function init(onApiError) {
    if (onApiError) _queue.push(function () { if (_apiError) onApiError(_apiError); });
    loadApi();
  }

  // createPlayer(container, { trackId|trackUrl, color, onReady, onStateChange, onError })
  // `container` : élément DOM ou son id. L'iframe n'est créée qu'à la première
  // piste, puis réutilisée via widget.load().
  function createPlayer(container, opts) {
    opts = opts || {};
    var containerEl = typeof container === 'string' ? document.getElementById(container) : container;
    var onReady = opts.onReady || function () {};
    var onStateChange = opts.onStateChange || function () {};
    var onError = opts.onError || function () {};

    var iframe = null;
    var widget = null;
    var bound = [];
    var disposed = false;
    var seq = 0;
    var positionMs = 0;
    var durationMs = 0;
    var playerState = STATE.UNSTARTED;
    var volume = 100;
    var muted = true;
    var ready = false;
    var loadingTrack = false;
    var nextTrack = null;
    var trackTimer = null;
    var loadingToken = null;
    var positionVersion = 0;
    var pendingPlay = false;
    var meta = opts.meta || null;

    function report(next) {
      playerState = next;
      try { onStateChange({ data: next }); } catch (_) {}
    }

    function isCurrent(token) {
      return !disposed && token === seq;
    }

    function bindEvent(name, handler) {
      try {
        var owner = widget;
        owner.bind(name, function (event) { if (widget === owner) handler(event); });
        bound.push(name);
      } catch (_) {}
    }

    function refreshMeta(token) {
      // Les getters du widget sont asynchrones : on rafraîchit le cache et on
      // ignore la réponse si la piste a changé entre-temps.
      widget.getDuration(function (ms) {
        if (isCurrent(token)) durationMs = toMillis(toSeconds(ms));
      });
      var revision = positionVersion;
      widget.getPosition(function (ms) {
        if (isCurrent(token) && revision === positionVersion) positionMs = toMillis(toSeconds(ms));
      });
    }

    function trackReady(token) {
      if (disposed || loadingToken !== token) return;
      loadingToken = null;
      clearTimeout(trackTimer);
      loadingTrack = false;
      if (nextTrack) {
        var next = nextTrack;
        nextTrack = null;
        startTrack(next.url, next.token);
        return;
      }
      if (!isCurrent(token)) return;
      ready = true;
      widget.setVolume(muted ? 0 : volume);
      refreshMeta(token);
      report(STATE.CUED);
      onReady({ target: api, track: meta });
      if (isCurrent(token) && pendingPlay) {
        pendingPlay = false;
        widget.play();
      }
    }

    function wireWidget(token) {
      var E = window.SC.Widget.Events;

      bindEvent(E.READY, function () { trackReady(token); });

      bindEvent(E.PLAY, function () {
        if (ready && !disposed) report(STATE.PLAYING);
      });

      bindEvent(E.PAUSE, function () {
        if (ready && !disposed) report(STATE.PAUSED);
      });

      bindEvent(E.FINISH, function () {
        if (disposed || !ready) return;
        positionMs = durationMs;
        report(STATE.ENDED);
      });

      bindEvent(E.PLAY_PROGRESS, function (data) {
        if (disposed || !ready || !data) return;
        positionMs = toMillis(toSeconds(data.currentPosition));
      });

      bindEvent(E.SEEK, function (data) {
        if (disposed || !ready || !data) return;
        positionMs = toMillis(toSeconds(data.currentPosition));
      });

      bindEvent(E.ERROR, function (data) {
        if (disposed || !ready) return;
        report(STATE.PAUSED);
        try {
          onError({
            code: 'sc-widget',
            message: 'SoundCloud n’a pas pu lire cette piste.',
            originalEvent: data,
          });
        } catch (_) {}
      });
    }

    function ensureIframe(trackUrl, token) {
      if (!containerEl) {
        try { onError({ code: 'sc-container', message: 'Conteneur SoundCloud introuvable.' }); } catch (_) {}
        return false;
      }
      containerEl.innerHTML = '';
      iframe = document.createElement('iframe');
      iframe.className = 'sc-widget-frame';
      iframe.setAttribute('allow', 'autoplay; encrypted-media');
      iframe.setAttribute('scrolling', 'no');
      iframe.setAttribute('frameborder', 'no');
      if (window.I18n) window.I18n.bindAttribute(iframe, 'title', 'tooltips.nowPlaying.soundcloudPlayer');
      iframe.src = buildEmbedUrl(trackUrl, opts.color);
      containerEl.appendChild(iframe);
      widget = window.SC.Widget(iframe);
      wireWidget(token);
      return true;
    }

    function startTrack(url, token) {
      if (!isCurrent(token)) return;
      if (loadingTrack) {
        nextTrack = { url: url, token: token };
        return;
      }
      loadingTrack = true;
      loadingToken = token;
      trackTimer = setTimeout(function () { failTrack(token); }, API_TIMEOUT_MS);
      try {
        if (widget) widget.load(url, loadOptions(function () { trackReady(token); }));
        else if (!ensureIframe(url, token)) failTrack(token);
      } catch (_) {
        failTrack(token);
      }
    }

    function releaseWidget() {
      clearTimeout(trackTimer);
      loadingToken = null;
      if (widget) bound.forEach(function (name) { try { widget.unbind(name); } catch (_) {} });
      bound = [];
      widget = null;
      if (iframe) {
        iframe.onload = null;
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
      }
      iframe = null;
    }

    function failTrack(token) {
      if (disposed) return;
      ready = false;
      releaseWidget();
      loadingTrack = false;
      if (nextTrack) {
        var next = nextTrack;
        nextTrack = null;
        startTrack(next.url, next.token);
      } else if (isCurrent(token)) {
        report(STATE.UNSTARTED);
        onError({ code: 'sc-load', message: 'Chargement SoundCloud impossible.' });
      }
    }

    function load(input, autoPlay) {
      if (disposed) return Promise.resolve(false);
      var url = buildTrackUrl(input);
      if (!url) {
        try { onError({ code: 'invalid-track', message: 'Piste SoundCloud invalide.' }); } catch (_) {}
        return Promise.resolve(false);
      }

      var token = ++seq;
      ready = false;
      positionMs = 0;
      durationMs = 0;
      pendingPlay = !!autoPlay;
      report(STATE.UNSTARTED);

      if (window.SC && window.SC.Widget) startTrack(url, token);
      else {
        _queue.push(function () {
          if (!isCurrent(token)) return;
          if (_apiError) onError({ code: 'sc-sdk', message: _apiError });
          else startTrack(url, token);
        });
        loadApi();
      }
      return Promise.resolve(true);
    }

    var api = {
      // "videoId" reste le nom d'interface historique : on accepte un ID
      // SoundCloud numérique ou une URL de piste.
      loadVideoById: function (id) { return load(id, true); },
      cueVideoById: function (id) { return load(id, false); },
      playVideo: function () {
        if (disposed) return Promise.resolve(false);
        if (!ready) {
          pendingPlay = true;
          return Promise.resolve(false);
        }
        try { widget.play(); } catch (_) { return Promise.resolve(false); }
        // play() ne confirme pas le démarrage : c'est l'événement PLAY qui fait foi.
        return Promise.resolve(true);
      },
      pauseVideo: function () {
        pendingPlay = false;
        if (!disposed && widget) { try { widget.pause(); } catch (_) {} }
      },
      seekTo: function (sec) {
        if (disposed || !ready) return;
        var ms = toMillis(sec);
        positionVersion += 1;
        positionMs = ms;
        try { widget.seekTo(ms); } catch (_) {}
      },
      setVolume: function (v) {
        volume = clampVolume(v);
        if (disposed || !ready) return;
        try { widget.setVolume(muted ? 0 : volume); } catch (_) {}
      },
      mute: function () {
        muted = true;
        if (!disposed && ready) { try { widget.setVolume(0); } catch (_) {} }
      },
      unMute: function () {
        muted = false;
        if (!disposed && ready) { try { widget.setVolume(volume); } catch (_) {} }
      },
      getCurrentTime: function () { return toSeconds(positionMs); },
      getDuration: function () { return toSeconds(durationMs); },
      getPlayerState: function () { return disposed ? STATE.UNSTARTED : playerState; },
      getVideoData: function () { return meta; },
      setMeta: function (info) { meta = info || null; },
      isMuted: function () { return muted; },
      dispose: function () {
        if (disposed) return;
        disposed = true;
        pendingPlay = false;
        releaseWidget();
      },
    };

    if (opts.trackId || opts.trackUrl) load(opts.trackId || opts.trackUrl, false);
    return api;
  }

  window.SCWrapper = {
    init: init,
    createPlayer: createPlayer,
    isReady: function () { return _ready; },
    buildTrackUrl: buildTrackUrl,
    buildEmbedUrl: buildEmbedUrl,
    STATE: STATE,
  };
})();
