/* English summary: Wire the deck message bars and the "send / add to playlist" modal. */
/* js/message-send.js — Barres de voie (playlist / messages DJ) et fenêtre d'envoi
 *
 * Surface extraite de `app.js` (étape 2 de `improve-app.js.md`) :
 *   - `initBars()` : barres `.deck-msg-bar` des deux voies — elles affichent
 *     l'entrée À VENIR de la playlist (`QueuePanel.upcoming()`), sinon la tête
 *     de la file de messages DJ, et chargent la piste sur clic (dépilement) ;
 *   - `initSendModal()` : fenêtre « + ajout » — curseurs de départ et de fin,
 *     envoi vers la messagerie DJ ou ajout direct à la playlist (fichier local,
 *     application Android) ;
 *   - conversions entrée de playlist ↔ message et chargement en pause au cue.
 *
 * Dépendances reçues une seule fois par `init(deps)` — elles restent dans
 * `app.js` tant que les étapes 3 à 5 ne les ont pas déplacées :
 *   formatTime, showDeckError, onSearchSelect, clearCueReadyBanner,
 *   startStopAtWatch.
 * Dépendances lues sur `window` à l'appel : `DeckMessages`, `QueuePanel`,
 * `I18n`, `LocalAPI`, `ReactNativeWebView`, `state`.
 *
 * Contrat : `window.MessageSend = { init, initBars, initSendModal,
 * applyToDeck, syncSendButton, renderBars, queueItemFromMessage,
 * queueTopToMessage }`.
 */

'use strict';

(function () {
  var deps = {};
  var msgSendDeck = null;
  var renderBarsFn = null;

  function state() { return window.state; }

  // Point d'entrée : les barres, la fenêtre d'envoi, dans cet ordre.
  function init(options) {
    deps = options || {};
    initBars();
    initSendModal();
  }

  // ===== Barres de voie =====

  function initBars() {
    var DM = window.DeckMessages;
    if (!DM || !DM.isEnabled()) return;

    function renderBar(deck, head, pending) {
      var bar = document.querySelector('.deck-msg-bar[data-deck="' + deck + '"]');
      if (!bar) return;
      var btn = bar.querySelector('.deck-msg-btn');
      var titleEl = bar.querySelector('.deck-msg-title');
      var cueEl = bar.querySelector('.deck-msg-cue');
      var countEl = bar.querySelector('.deck-msg-count');
      var queueEl = bar.querySelector('.deck-queue-btn');
      var labelEl = bar.querySelector('.deck-msg-label');

      // Le bandeau suit la playlist : il montre l'entrée À VENIR (celle que
      // joueront « >> » et le mix), pas la tête figée de la file. À défaut, un
      // message reçu. Rien à venir et aucun message : le bandeau disparaît.
      // Le libellé distingue les deux files, que le popup playlist ne mélange pas.
      var upcoming = window.QueuePanel && typeof window.QueuePanel.upcoming === 'function'
        ? window.QueuePanel.upcoming()
        : null;
      if (labelEl) labelEl.textContent = upcoming ? 'Playlist' : 'Message';
      if (!upcoming && !head) {
        bar.hidden = true;
        return;
      }
      bar.hidden = false;
      btn.hidden = false;
      btn.disabled = false;
      if (upcoming) {
        var tcue = Number(upcoming.cueAt) || 0;
        var tend = Number(upcoming.cueEndAt) || 0;
        titleEl.textContent = upcoming.title || '(piste)';
        cueEl.textContent = deps.formatTime(tcue)
          + (tend > tcue ? ' → ' + deps.formatTime(tend) : '')
          + (Number(upcoming.duration) > 0 ? ' / ' + deps.formatTime(upcoming.duration) : '');
        if (window.I18n) window.I18n.bindAttribute(btn, 'title', 'tooltips.playlist.loadCue', { deck: deck, cue: deps.formatTime(tcue) });
        countEl.hidden = true;
      } else {
        titleEl.textContent = head.track && head.track.title ? head.track.title : '(piste)';
        var cueTxt = deps.formatTime(head.cueAt || 0);
        var dur = head.track && Number(head.track.duration) > 0 ? ' / ' + deps.formatTime(head.track.duration) : '';
        cueEl.textContent = cueTxt + dur;
        if (window.I18n) window.I18n.bindAttribute(btn, 'title', 'tooltips.playlist.loadMessage', { deck: deck, cue: cueTxt });
        var others = Math.max(0, (pending || 0) - 1);
        countEl.hidden = others <= 0;
        countEl.textContent = '+' + others;
      }
      if (queueEl) {
        queueEl.hidden = false;
        var n = window.QueuePanel ? window.QueuePanel.count() : 0;
        if (window.I18n) window.I18n.bindAttribute(queueEl, 'title', n > 0 ? 'tooltips.playlist.openCount' : 'tooltips.playlist.open', n > 0 ? { count: n } : undefined);
      }
    }

    function renderAll(head, pending) {
      renderBar('A', head, pending);
      renderBar('B', head, pending);
    }
    renderBarsFn = function () { renderAll(DM.head(), DM.pending()); };

    ['A', 'B'].forEach(function (deck) {
      var bar = document.querySelector('.deck-msg-bar[data-deck="' + deck + '"]');
      if (!bar) return;
      var btn = bar.querySelector('.deck-msg-btn');

      btn.addEventListener('click', function () {
        var QP = window.QueuePanel;
        var entry = QP && typeof QP.upcoming === 'function' ? QP.upcoming() : null;
        if (entry) {
          // Charger l'entrée affichée (celle à venir) dans cette voie, en pause
          // au cue, puis la retirer de la file : l'entrée suivante monte.
          btn.setAttribute('aria-busy', 'true');
          btn.disabled = true;
          deps.loadQueueItemOnDeck(deck, entry).then(function (loaded) {
            if (!loaded) {
              btn.removeAttribute('aria-busy');
              btn.disabled = false;
              return;
            }
            var mirror = DM.head();
            if (mirror && mirror.track && mirror.track.id === entry.id) {
              DM.claim(mirror.id, deck).catch(function () { /* déjà pris ailleurs */ });
            }
            if (typeof QP.take === 'function') {
              return QP.take(entry.index).then(function () { btn.removeAttribute('aria-busy'); });
            }
            btn.removeAttribute('aria-busy');
          }).catch(function (err) {
            btn.removeAttribute('aria-busy');
            btn.disabled = false;
            deps.showDeckError(deck, (err && err.message) || 'Impossible de charger cette piste de la playlist.');
          });
          return;
        }

        var head = DM.head();
        if (!head) return;
        btn.setAttribute('aria-busy', 'true');
        btn.disabled = true;
        DM.claim(head.id, deck).then(function (res) {
          btn.removeAttribute('aria-busy');
          applyToDeck(deck, head);
          renderAll(res.next, DM.pending());
        }).catch(function (err) {
          btn.removeAttribute('aria-busy');
          btn.disabled = false;
          // File déjà avancée : on se resynchronise sans rien charger.
          if (err && err.status === 409) {
            DM.refresh().then(function () { renderAll(DM.head(), DM.pending()); });
            if (err.code === 'taken') deps.showDeckError(deck, 'Message déjà pris par une autre fenêtre.');
          } else {
            deps.showDeckError(deck, 'Message indisponible.');
          }
        });
      });
    });

    DM.start({
      onChange: function (head, pending) {
        renderAll(head, pending);
        // Toute fenêtre reçoit l'événement d'envoi : la file de la playlist a
        // pu changer, on relit pour mettre le badge à jour sans attendre.
        if (window.QueuePanel && typeof window.QueuePanel.refresh === 'function') {
          window.QueuePanel.refresh();
        }
      },
      onError: function () { /* SSE retente seul */ },
    });
  }

  // Redessine les barres (appelé par la popup playlist quand le compte change).
  function renderBars() {
    if (typeof renderBarsFn === 'function') renderBarsFn();
  }

  // Active le bouton « + ajout » d'un deck dès qu'une piste exploitable y est
  // chargée (le message ne transporte qu'une référence, pas l'audio).
  function syncSendButton(deck) {
    var btn = document.querySelector('.deck-msg-send[data-deck="' + deck + '"]');
    if (!btn) return;
    var s = state();
    var hasTrack = !!(s && (s.videoIds[deck] || s.localFiles[deck]));
    btn.disabled = !hasTrack;
  }

  // ===== Conversions message ↔ entrée de playlist =====

  // Message → entrée de playlist (/api/queue). Le cue est celui du slider de
  // la modale, pas la position courante du deck. SoundCloud n'expose que son
  // identifiant numérique dans l'URL de la piste.
  function queueItemFromMessage(info, track, cueAt, cueEndAt) {
    if (!track || !track.id) return null;
    var src = track.provider === 'soundcloud' ? 'sc' : 'yt';
    var id = String(track.id || '');
    if (src === 'sc') {
      var m = (id + ' ' + (track.url || '')).match(/(\d{6,})/);
      id = m ? m[1] : '';
    }
    if (!id) return null;
    var thumb = (info && info.thumbnailUrl) || '';
    if (!thumb && src === 'yt') thumb = 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg';
    return {
      id: id,
      src: src,
      title: (info && info.title) || track.title || '',
      uploader: (info && info.uploader) || '',
      duration: Number(track.duration) || 0,
      thumbnailUrl: thumb,
      cueAt: Math.max(0, Number(cueAt) || 0),
      cueEndAt: Math.max(0, Number(cueEndAt) || 0),
    };
  }

  // Entrée de playlist → message chargeable (miroir du chemin d'envoi).
  function queueTopToMessage(item) {
    return {
      track: {
        provider: item.src === 'sc' ? 'soundcloud' : 'youtube',
        id: item.id,
        url: '',
        title: item.title || '',
        duration: Number(item.duration) || null,
      },
      cueAt: Number(item.cueAt) || 0,
      cueEndAt: Number(item.cueEndAt) || 0,
    };
  }

  // Charge la piste d'un message dans un deck, EN PAUSE, positionnée au cue.
  function applyToDeck(deck, message) {
    var track = message && message.track;
    if (!track || !track.id) return;
    var info = {
      provider: track.provider,
      title: track.title,
      url: track.url,
      duration: track.duration,
    };
    var id = track.provider === 'soundcloud' ? (track.url || track.id) : track.id;
    deps.onSearchSelect(deck, id, info, { cueAt: message.cueAt });
    deps.clearCueReadyBanner(deck);
    // Cue de fin programmé dans la playlist : borne de lecture pour cette voie.
    var s = state();
    if (Number(message.cueEndAt) > Number(message.cueAt || 0)) {
      s.stopAt[deck] = Number(message.cueEndAt);
      deps.startStopAtWatch();
    }
  }

  // ===== Fenêtre « + ajout » =====

  function initSendModal() {
    var DM = window.DeckMessages;
    var modal = document.getElementById('msg-send-modal');
    if (!modal) return;

    var trackEl = document.getElementById('msg-send-track');
    var modalTitle = document.getElementById('msg-send-title');
    var slider = document.getElementById('msg-cue-slider');
    var valueEl = document.getElementById('msg-cue-value');
    var durEl = document.getElementById('msg-cue-duration');
    var endSlider = document.getElementById('msg-cue-end');
    var endValueEl = document.getElementById('msg-cue-end-value');
    var endHintEl = document.getElementById('msg-cue-end-hint');
    var statusEl = document.getElementById('msg-send-status');
    var confirmBtn = document.getElementById('msg-send-confirm');
    var durLabel = '';

    function currentCue() {
      return Math.max(0, Number(slider.value) || 0);
    }
    function cueMax() {
      return Math.max(0, Number(slider.max) || 0);
    }
    function currentCueEnd() {
      if (!endSlider) return cueMax();
      return Math.max(0, Number(endSlider.value) || 0);
    }
    // La fin ne peut pas précéder le départ : remonter la fin si besoin.
    function clampCueEnd() {
      if (!endSlider) return;
      var start = currentCue();
      if (Number(endSlider.value) < start) endSlider.value = String(start);
    }
    function syncReadout() {
      clampCueEnd();
      valueEl.textContent = deps.formatTime(currentCue());
      durEl.textContent = durLabel;
      if (endValueEl) endValueEl.textContent = deps.formatTime(currentCueEnd());
      if (endHintEl) {
        endHintEl.textContent = currentCueEnd() >= cueMax() ? 'fin du morceau' : durLabel;
      }
    }

    // Ouvre/réouvre la modale avec une durée exploitable. Appelée une fois avec
    // la durée locale (souvent 0 en Piped quand l'audio n'est pas décodé), puis
    // une seconde fois avec la durée renvoyée par le backend.
    function openSendModalWith(deck, durationSec, currentSec) {
      var dur = Math.max(1, Math.round(Number(durationSec) || 0));
      slider.max = String(dur);
      durLabel = dur > 1 ? '/ ' + deps.formatTime(dur) : '';
      slider.value = String(currentSec > 3 ? Math.min(dur - 1, Math.round(currentSec)) : 0);
      // Fin par défaut : le morceau entier.
      if (endSlider) {
        endSlider.max = String(dur);
        endSlider.value = String(dur);
      }
      syncReadout();
      statusEl.hidden = true;
      modal.hidden = false;
    }

    function closeModal() {
      modal.hidden = true;
      msgSendDeck = null;
      statusEl.hidden = true;
      statusEl.textContent = '';
    }
    modal.querySelectorAll('[data-close-modal="msg-send"]').forEach(function (el) {
      el.addEventListener('click', closeModal);
    });

    ['A', 'B'].forEach(function (deck) {
      var btn = document.querySelector('.deck-msg-send[data-deck="' + deck + '"]');
      if (!btn) return;
      btn.addEventListener('click', function () {
        var s = state();
        var info = s.videoInfo[deck];
        var isLocal = s.sourceKind[deck] === 'local' && !!s.localFiles[deck];
        var isMobile = !!window.ReactNativeWebView;
        var addToPlaylist = isLocal || isMobile;
        if (modalTitle) modalTitle.textContent = addToPlaylist ? '♫ Ajouter à la playlist' : '📨 Envoyer la piste';
        confirmBtn.textContent = addToPlaylist ? 'Ajouter à la playlist' : 'Envoyer';
        if (!isLocal && !isMobile && (!DM || !DM.isEnabled())) {
          deps.showDeckError(deck, 'Messagerie indisponible : serveur local requis.');
          return;
        }
        if (!s.videoIds[deck] && !s.localFiles[deck]) {
          deps.showDeckError(deck, 'Chargez d’abord une piste dans cette voie.');
          return;
        }
        msgSendDeck = deck;
        var player = s.players[deck];
        var dur = 0;
        if (player && typeof player.getDuration === 'function') dur = Number(player.getDuration()) || 0;
        if (!dur && info && Number(info.duration) > 0) dur = Number(info.duration);
        var pos = 0;
        if (player && typeof player.getCurrentTime === 'function') pos = Number(player.getCurrentTime()) || 0;
        trackEl.textContent = (info && info.title ? info.title : 'Piste en cours de la voie ' + deck);
        openSendModalWith(deck, dur, pos);

        // Durée inconnue (fichier pas encore décodé, ou piste chargée par URL
        // collée sans métadonnées) : on la demande au backend plutôt que
        // d'afficher un slider inutilisable. `/api/video-info` ne la fournit
        // pas — `/api/meta` oui.
        if (dur <= 0 && s.videoIds[deck] && (!info || info.provider !== 'soundcloud')
            && window.LocalAPI && window.LocalAPI.available()) {
          window.LocalAPI.fetch('/api/meta/' + encodeURIComponent(s.videoIds[deck]))
            .then(function (res) { return res.ok ? res.json() : null; })
            .then(function (data) {
              var fetched = data && Number(data.duration);
              if (msgSendDeck === deck && fetched > 0) openSendModalWith(deck, fetched, pos);
            })
            .catch(function () { /* slider reste au pas 1 s */ });
        }
      });
    });

    slider.addEventListener('input', syncReadout);
    if (endSlider) endSlider.addEventListener('input', syncReadout);
    modal.querySelectorAll('[data-cue-step]').forEach(function (el) {
      el.addEventListener('click', function () {
        var step = Number(el.dataset.cueStep) || 0;
        slider.value = String(Math.min(Number(slider.max), Math.max(0, currentCue() + step)));
        syncReadout();
      });
    });
    modal.querySelectorAll('[data-cue-start]').forEach(function (el) {
      el.addEventListener('click', function () {
        slider.value = '0';
        syncReadout();
      });
    });
    modal.querySelectorAll('[data-cue-end-step]').forEach(function (el) {
      el.addEventListener('click', function () {
        var step = Number(el.dataset.cueEndStep) || 0;
        endSlider.value = String(Math.min(cueMax(), Math.max(0, currentCueEnd() + step)));
        syncReadout();
      });
    });
    modal.querySelectorAll('[data-cue-end-fin]').forEach(function (el) {
      el.addEventListener('click', function () {
        endSlider.value = String(cueMax());
        syncReadout();
      });
    });

    confirmBtn.addEventListener('click', function () {
      if (!msgSendDeck) return;
      var deck = msgSendDeck;
      var s = state();
      var info = s.videoInfo[deck];
      var cueAt = currentCue();
      // Fin au maximum = aucune borne (jusqu'à la fin du morceau).
      var cueEndAt = currentCueEnd();
      if (cueEndAt >= cueMax() || cueEndAt <= cueAt) cueEndAt = 0;
      if (s.sourceKind[deck] === 'local') {
        var player = s.players[deck];
        var path = s.localQueuePaths[deck] || (player && player.lastLocalPath) || '';
        var file = s.localFiles[deck];
        var queue = window.QueuePanel;
        if (!path || !file || !queue || typeof queue.add !== 'function') {
          statusEl.textContent = 'Impossible d’ajouter ce fichier local : référence de playlist indisponible.';
          statusEl.hidden = false;
          return;
        }
        confirmBtn.disabled = true;
        var localTitle = (player && player.lastLocalTitle) || (file && file.name) || 'Fichier local';
        queue.add({
          id: path,
          src: 'local',
          path: path,
          size: Number(file.size) || 0,
          title: localTitle,
          uploader: (player && player.lastLocalArtist) || '',
          duration: Number(player && player.getDuration && player.getDuration()) || Number(slider.max) || 0,
          thumbnailUrl: '',
          cueAt: cueAt,
          cueEndAt: cueEndAt,
        }).then(function () {
          confirmBtn.disabled = false;
          closeModal();
        }).catch(function (err) {
          confirmBtn.disabled = false;
          statusEl.textContent = (err && err.message) ? err.message : 'Ajout à la playlist impossible.';
          statusEl.hidden = false;
        });
        return;
      }
      if (!DM) return;
      var npTitleEl = document.querySelector('.deck-nowplaying[data-deck="' + deck + '"] .np-title');
      var fallbackTitle = npTitleEl && npTitleEl.textContent !== '—' ? npTitleEl.textContent.trim() : '';
      var track = {
        provider: info && info.provider === 'soundcloud' ? 'soundcloud' : 'youtube',
        id: s.videoIds[msgSendDeck] || '',
        url: (info && info.url) || '',
        title: (info && info.title) || fallbackTitle || 'Piste ' + msgSendDeck,
        duration: Number(slider.max) || null,
      };
      if (!track.id) {
        statusEl.textContent = 'Piste sans identifiant exploitable.';
        statusEl.hidden = false;
        return;
      }
      if (window.ReactNativeWebView) {
        var mobileQueueItem = queueItemFromMessage(info, track, cueAt, cueEndAt);
        var mobileQueue = window.QueuePanel;
        if (!mobileQueueItem || !mobileQueue || typeof mobileQueue.add !== 'function') {
          statusEl.textContent = 'Ajout à la playlist impossible.';
          statusEl.hidden = false;
          return;
        }
        confirmBtn.disabled = true;
        mobileQueue.add(mobileQueueItem).then(function () {
          confirmBtn.disabled = false;
          closeModal();
        }).catch(function (err) {
          confirmBtn.disabled = false;
          statusEl.textContent = (err && err.message) ? err.message : 'Ajout à la playlist impossible.';
          statusEl.hidden = false;
        });
        return;
      }
      confirmBtn.disabled = true;
      DM.send({ track: track, cueAt: cueAt, cueEndAt: cueEndAt }).then(function () {
        // Le deck d'origine doit voir la file bouger : la piste envoyée entre
        // aussi dans la playlist, puis on relit immédiatement la file.
        var queueItem = queueItemFromMessage(info, track, cueAt, cueEndAt);
        if (queueItem && window.QueuePanel && typeof window.QueuePanel.add === 'function') {
          window.QueuePanel.add(queueItem).catch(function () {
            /* le message est déjà parti : une file indisponible ne le défait pas */
          });
        }
        confirmBtn.disabled = false;
        closeModal();
      }).catch(function (err) {
        confirmBtn.disabled = false;
        statusEl.textContent = (err && err.message) ? err.message : 'Envoi impossible.';
        statusEl.hidden = false;
      });
    });
  }

  window.MessageSend = {
    init: init,
    initBars: initBars,
    initSendModal: initSendModal,
    applyToDeck: applyToDeck,
    syncSendButton: syncSendButton,
    renderBars: renderBars,
    queueItemFromMessage: queueItemFromMessage,
    queueTopToMessage: queueTopToMessage,
  };
})();
