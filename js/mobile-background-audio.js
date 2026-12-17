/**
 * mobile-background-audio.js — YouTube (IFrame) decks keep playing in the background on Android.
 *
 * In the Android shell the mixer stays in the DOM, but a YouTube embed pauses
 * itself (and Chromium drops its audio focus) as soon as the page becomes
 * hidden, so the music stops when the user switches app. The DJ decks do not
 * have that problem: they play a same-origin <audio> element served by the
 * embedded backend, which keeps running.
 *
 * This module bridges the gap for IFrame mode: while a YouTube deck plays, an
 * <audio> companion for the same video is prepared from /api/audio/:id (the
 * embedded server converts and caches the MP3). When the page is hidden the
 * companion takes over at the current position and the embed is muted — but
 * only once the companion can actually play, so a slow conversion never leaves
 * the user in silence. When the page becomes visible again the embed is seeked
 * back to the companion's position and the companion stops.
 *
 * Nothing changes in DJ mode, which already behaves.
 */
(function () {
  'use strict';

  // Android shell only (ReactNativeWebView is injected by react-native-webview).
  if (!window.ReactNativeWebView) return;

  var DECKS = ['A', 'B'];
  var PREPARE_INTERVAL_MS = 4000; // keep a companion ready while playing
  var HANDOFF_LEAD_S = 0.2;       // start the companion slightly before the embed position
  var HANDOFF_WAIT_MS = 45000;    // give up on a companion that never becomes playable

  var companions = { A: null, B: null }; // { el, videoId, prepared, relaying }
  var handedOff = false;

  function getState() {
    return window.state || null;
  }

  function playerFor(deck) {
    var s = getState();
    return s && s.players ? s.players[deck] : null;
  }

  function isPlayingInternal(player) {
    if (!player || typeof player.getPlayerState !== 'function') return false;
    try {
      return player.getPlayerState() === 1; // YT.PlayerState.PLAYING
    } catch (e) {
      return false;
    }
  }

  // IFrame and SoundCloud-widget decks need a companion: DJ decks already
  // stream locally, and any deck playing a local file has nothing to relay.
  function needsCompanion(deck) {
    var s = getState();
    if (!s) return false;
    if (s.resolvedMode !== 'iframe' && s.resolvedMode !== 'soundcloud') return false;
    if (s.muted && s.muted[deck]) return false;      // deck muted: nothing to relay
    if (s.sourceKind && s.sourceKind[deck] === 'local') return false;
    return !!(s.videoIds && s.videoIds[deck]);
  }

  function playerVolume(player) {
    if (player && typeof player.getVolume === 'function') {
      try {
        var v = player.getVolume();
        if (typeof v === 'number') return v;
      } catch (e) { /* player not ready */ }
    }
    return 80;
  }

  function videoIdOf(deck) {
    var s = getState();
    return s && s.videoIds ? s.videoIds[deck] : '';
  }

  /** SoundCloud ids are numeric and must be fetched with `?src=sc`. */
  function isSoundcloudDeck(deck) {
    var s = getState();
    if (!s) return false;
    if (s.resolvedMode === 'soundcloud') return true;
    return !!(s.sourceKind && s.sourceKind[deck] === 'soundcloud');
  }

  function audioUrl(deck) {
    var url = '/api/audio/' + encodeURIComponent(videoIdOf(deck));
    return isSoundcloudDeck(deck) ? url + '?src=sc' : url;
  }

  /** Creates (or reuses) the hidden <audio> element relaying the deck's video. */
  function ensureCompanion(deck) {
    var videoId = videoIdOf(deck);
    if (!videoId) return null;
    var current = companions[deck];
    if (current && current.videoId === videoId) return current;

    if (current) {
      try { current.el.pause(); } catch (e) { /* ignore */ }
      current.el.removeAttribute('src');
    }

    var el = new Audio();
    el.preload = 'auto';
    el.src = audioUrl(deck);
    companions[deck] = { el: el, videoId: videoId, prepared: false, relaying: false };
    return companions[deck];
  }

  /**
   * Asks the embedded server to convert the MP3 ahead of time and starts
   * buffering. Without this the first handoff waits for yt-dlp + ffmpeg.
   */
  function prepareCompanion(deck) {
    var companion = ensureCompanion(deck);
    if (!companion) return null;
    if (!companion.prepared) {
      companion.prepared = true;
      try {
        fetch('/api/prepare/' + encodeURIComponent(companion.videoId) + (isSoundcloudDeck(deck) ? '?src=sc' : ''),
          { method: 'POST' })
          .catch(function () { /* best effort */ });
      } catch (e) { /* ignore */ }
      try { companion.el.load(); } catch (e) { /* ignore */ }
    }
    return companion;
  }

  /** Silences the embed and starts the companion at the embed position. */
  function handOffDeck(deck) {
    var player = playerFor(deck);
    if (!isPlayingInternal(player) || !needsCompanion(deck)) return;
    var companion = prepareCompanion(deck);
    if (!companion) return;

    var el = companion.el;
    el.volume = Math.max(0, Math.min(1, playerVolume(player) / 100));
    var capturedPosition = 0;
    try { capturedPosition = player.getCurrentTime() || 0; } catch (e) { /* ignore */ }

    var started = false;

    function startRelay() {
      if (started) return;
      started = true;
      var position = capturedPosition;
      try {
        var now = player.getCurrentTime();
        if (typeof now === 'number' && now > position) position = now;
      } catch (e) { /* ignore */ }
      try { el.currentTime = Math.max(0, position - HANDOFF_LEAD_S); } catch (e) { /* ignore */ }
      var started = el.play();
      if (started && typeof started.catch === 'function') {
        started.catch(function () { /* autoplay refused: keep the embed audible */ });
      }
      // The embed is muted only once the relay is actually running, so a slow
      // server conversion never results in silence.
      companion.relaying = true;
      if (player && typeof player.mute === 'function') player.mute();
      console.debug('[background-audio:' + deck + '] relais actif à ' + position.toFixed(1) + 's');
    }

    // readyState 3 (HAVE_FUTURE_DATA) : le relais peut démarrer tout de suite.
    if (el.readyState >= 3) {
      startRelay();
      return;
    }

    // Une conversion à froid peut durer une dizaine de secondes : on garde le
    // relais armé, même après le délai, pour qu'il prenne la main dès que le
    // MP3 est prêt (l'embed reste audible entre-temps).
    var timer = null;
    function onReady() {
      if (timer) clearTimeout(timer);
      el.removeEventListener('canplay', onReady);
      el.removeEventListener('loadeddata', onReady);
      startRelay();
    }
    el.addEventListener('canplay', onReady);
    el.addEventListener('loadeddata', onReady);
    timer = setTimeout(function () {
      console.warn('[background-audio:' + deck + '] relais toujours pas prêt après '
        + HANDOFF_WAIT_MS + 'ms — on garde l\'écoute pour la suite');
    }, HANDOFF_WAIT_MS);
  }

  /** Stops the companion and gives the sound back to the embed, in sync. */
  function handBackDeck(deck) {
    var companion = companions[deck];
    var player = playerFor(deck);
    if (!companion) return;
    var el = companion.el;
    if (!companion.relaying) {
      // Jamais basculé : on s'assure simplement que l'embed n'est pas muet.
      if (player && typeof player.unMute === 'function') player.unMute();
      return;
    }
    companion.relaying = false;
    var position = el.currentTime || 0;
    el.pause();
    if (!player) return;
    if (typeof player.seekTo === 'function') {
      try { player.seekTo(position); } catch (e) { /* ignore */ }
    }
    if (typeof player.unMute === 'function') player.unMute();
    if (typeof player.playVideo === 'function') {
      try { player.playVideo(); } catch (e) { /* ignore */ }
    }
    console.debug('[background-audio:' + deck + '] retour à l\'embed à ' + position.toFixed(1) + 's');
  }

  function handOff() {
    if (handedOff) return;
    handedOff = true;
    for (var i = 0; i < DECKS.length; i++) handOffDeck(DECKS[i]);
  }

  function handBack() {
    if (!handedOff) return;
    handedOff = false;
    for (var i = 0; i < DECKS.length; i++) handBackDeck(DECKS[i]);
  }

  /** Keeps the MP3 cached while in the foreground, so the switch is seamless. */
  function prepareAhead() {
    if (document.hidden) return;
    for (var i = 0; i < DECKS.length; i++) {
      var deck = DECKS[i];
      if (!isPlayingInternal(playerFor(deck)) || !needsCompanion(deck)) continue;
      prepareCompanion(deck);
    }
  }

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) handOff();
    else handBack();
  });

  setInterval(prepareAhead, PREPARE_INTERVAL_MS);
  prepareAhead();

  /**
   * True while a deck is really producing sound — relaying through a companion,
   * or an IFrame player reporting PLAYING. The native hook polls this so the
   * foreground service starts even when no <audio> element of the page is
   * playing (YouTube embeds live in a cross-origin frame).
   */
  function isPlaying() {
    for (var i = 0; i < DECKS.length; i++) {
      var companion = companions[DECKS[i]];
      if (companion && companion.relaying && !companion.el.paused) return true;
    }
    for (var j = 0; j < DECKS.length; j++) {
      if (isPlayingPlayer(playerFor(DECKS[j]))) return true;
    }
    return false;
  }

  function isPlayingPlayer(player) {
    return !!player && isPlayingInternal(player);
  }

  // Exposed for diagnostics (and the Android smoke test): driving the handoff
  // by hand is the only way to check it without leaving the app.
  window.MobileBackgroundAudio = {
    handOff: handOff,
    handBack: handBack,
    companions: companions,
    isPlaying: isPlaying,
  };
})();
