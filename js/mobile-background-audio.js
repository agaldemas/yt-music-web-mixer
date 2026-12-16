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
 * embedded server caches the MP3). When the page is hidden, the companion takes
 * over at the current position and the embed is muted; when the page becomes
 * visible again the embed is seeked back to the companion's position and the
 * companion stops. Nothing changes in DJ mode, which already behaves.
 */
(function () {
  'use strict';

  // Android shell only (ReactNativeWebView is injected by react-native-webview).
  if (!window.ReactNativeWebView) return;

  var DECKS = ['A', 'B'];
  var PREPARE_INTERVAL_MS = 4000; // keep a companion ready while playing
  var HANDOFF_LEAD_S = 0.2;       // start the companion slightly before the embed position

  var companions = { A: null, B: null }; // { el, videoId }
  var handedOff = false;

  function getState() {
    return window.state || null;
  }

  function playerFor(deck) {
    var s = getState();
    return s && s.players ? s.players[deck] : null;
  }

  function isPlaying(player) {
    if (!player || typeof player.getPlayerState !== 'function') return false;
    try {
      return player.getPlayerState() === 1; // YT.PlayerState.PLAYING
    } catch (e) {
      return false;
    }
  }

  // Only IFrame decks need a companion: DJ decks already stream locally.
  function needsCompanion(deck) {
    var s = getState();
    if (!s) return false;
    if (s.resolvedMode !== 'iframe') return false;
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

  /** Creates (or reuses) the hidden <audio> element relaying the deck's video. */
  function ensureCompanion(deck) {
    var s = getState();
    var videoId = s && s.videoIds ? s.videoIds[deck] : '';
    if (!videoId) return null;
    var current = companions[deck];
    if (current && current.videoId === videoId) return current;

    if (current) {
      try { current.el.pause(); } catch (e) { /* ignore */ }
      current.el.removeAttribute('src');
    }

    var el = new Audio();
    el.preload = 'auto';
    el.src = '/api/audio/' + encodeURIComponent(videoId);
    companions[deck] = { el: el, videoId: videoId };
    return companions[deck];
  }

  /** Silences the embed and starts the companion at the embed position. */
  function handOffDeck(deck) {
    var player = playerFor(deck);
    if (!isPlaying(player) || !needsCompanion(deck)) return;
    var companion = ensureCompanion(deck);
    if (!companion) return;

    var position = 0;
    try { position = player.getCurrentTime() || 0; } catch (e) { /* ignore */ }
    var el = companion.el;
    el.volume = Math.max(0, Math.min(1, playerVolume(player) / 100));
    try { el.currentTime = Math.max(0, position - HANDOFF_LEAD_S); } catch (e) { /* metadata not loaded yet */ }
    var started = el.play();
    if (started && typeof started.catch === 'function') {
      started.catch(function () { /* autoplay refused: the embed keeps its own audio */ });
    }
    if (player && typeof player.mute === 'function') player.mute();
  }

  /** Stops the companion and gives the sound back to the embed, in sync. */
  function handBackDeck(deck) {
    var companion = companions[deck];
    var player = playerFor(deck);
    if (!companion) return;
    var el = companion.el;
    if (el.paused) {
      // Companion never started (or already stopped): just unmute the embed.
      if (player && typeof player.unMute === 'function') player.unMute();
      return;
    }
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
      var player = playerFor(deck);
      if (!isPlaying(player) || !needsCompanion(deck)) continue;
      var companion = ensureCompanion(deck);
      if (companion && companion.el.preload !== 'auto') companion.el.preload = 'auto';
    }
  }

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) handOff();
    else handBack();
  });

  setInterval(prepareAhead, PREPARE_INTERVAL_MS);
  prepareAhead();

  // Exposed for diagnostics (and the Android smoke test): driving the handoff
  // by hand is the only way to check it without leaving the app.
  window.MobileBackgroundAudio = { handOff: handOff, handBack: handBack, companions: companions };
})();
