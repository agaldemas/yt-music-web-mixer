/* English summary: Play/pause the decks from a hardware media key (Bluetooth headset, lock screen). */
/* media-buttons.js — play/pause depuis un casque Bluetooth (ou l'écran verrouillé).
 *
 * La WebView ne reçoit jamais une touche média : c'est le service natif
 * (PlaybackService.kt) qui reçoit l'AVRCP du casque et le transmet ici via
 * App.tsx. Ce module est l'entrée unique des commandes de transport externes.
 *
 * Trois règles, rien d'autre :
 *
 *   pause()  : tout ce qui produit du son s'arrête (mix automatique compris).
 *   play()   : les voies arrêtées par ce pause() repartent, au point exact.
 *   toggle() : pause si quelque chose joue, play sinon.
 *
 * La seule mémoire est `stopped`: les voies que pause() vient d'arrêter. Elle
 * vient d'une action réelle, donc la reprise n'a pas à deviner l'état d'un
 * lecteur qui, après une pause, rapporte souvent n'importe quoi.
 *
 * Conventions : IIFE, vanilla JS, camelCase, window.MediaButtons exposé.
 */

(function () {
  'use strict';

  var DECKS = ['A', 'B'];
  // États unifiés (YoutubeWrapper.STATE / AudioPlayer.STATE).
  var STATE = { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };

  // Une seule bascule par appui : la même touche peut être livrée deux fois
  // (callback de session + broadcast du receiver) et deux bascules s'annulent.
  var TOGGLE_DEBOUNCE_MS = 200;

  var lastToggleAt = 0;
  // Voies arrêtées par le dernier pause().
  var stopped = [];
  // Dernière action appliquée par la touche : 'play' | 'pause' | null.
  // Indispensable en arrière-plan, où l'iframe YouTube cache son état et
  // rapporte « en pause » alors que le son continue : s'y fier relançait une
  // voie déjà en lecture, donc la pause devenait inatteignable.
  var lastAction = null;

  function log(message) {
    if (window.MobileLog && typeof window.MobileLog.add === 'function') window.MobileLog.add(message);
  }

  function state() {
    return window.state || null;
  }

  function playerFor(deck) {
    var s = state();
    return s && s.players ? s.players[deck] || null : null;
  }

  function call(deck, method) {
    var p = playerFor(deck);
    if (!p || typeof p[method] !== 'function') return false;
    try {
      p[method]();
      return true;
    } catch (e) {
      return false;
    }
  }

  function playerNumber(deck, method) {
    var p = playerFor(deck);
    if (!p || typeof p[method] !== 'function') return 0;
    try {
      var v = p[method]();
      return typeof v === 'number' && isFinite(v) ? v : 0;
    } catch (e) {
      return 0;
    }
  }

  function deckState(deck) {
    var p = playerFor(deck);
    if (!p || typeof p.getPlayerState !== 'function') return STATE.ENDED;
    try {
      var st = p.getPlayerState();
      return typeof st === 'number' ? st : STATE.ENDED;
    } catch (e) {
      return STATE.ENDED;
    }
  }

  /** La voie produit-elle du son en ce moment ? */
  function isAudible(deck) {
    var st = deckState(deck);
    return st === STATE.PLAYING || st === STATE.BUFFERING;
  }

  /** Un morceau est chargé sur cette voie, quelle que soit la source. */
  function hasTrack(deck) {
    var s = state();
    if (s && s.videoIds && s.videoIds[deck]) return true;
    if (s && s.localQueuePaths && s.localQueuePaths[deck]) return true;
    var p = playerFor(deck);
    if (!p) return false;
    if (p.lastLocalPath || p.lastLocalFileName) return true;
    return playerNumber(deck, 'getDuration') > 0 || playerNumber(deck, 'getCurrentTime') > 0;
  }

  function mix() {
    return window.PlaylistMix || null;
  }

  function mixRunning() {
    var m = mix();
    return !!(m && typeof m.isRunning === 'function' && m.isRunning());
  }

  /** Arrête tout ce qui produit du son. */
  function pause() {
    // Le mix automatique d'abord : horloge gelée, aucun fondu ne partira vers
    // la piste suivante pendant la pause.
    var m = mix();
    try {
      if (mixRunning() && typeof m.pause === 'function') m.pause();
    } catch (e) { /* mix indisponible */ }

    var targets = DECKS.filter(isAudible);
    // Aucune voie ne se dit audible alors qu'un morceau est chargé : le
    // lecteur ment (iframe cachée). On arrête quand même, sinon l'appui ne
    // coupe rien et la reprise n'a plus de sens.
    if (!targets.length) targets = DECKS.filter(hasTrack);
    targets.forEach(function (deck) { call(deck, 'pauseVideo'); });
    if (targets.length) stopped = targets;
    log('pause · ' + (targets.join(',') || 'rien ne jouait'));
    return targets;
  }

  /** Relance les voies arrêtées par pause(), au point où elles en étaient. */
  function play() {
    // Contexte Web Audio suspendu (page en arrière-plan) : sans ce réveil, le
    // <audio> du mode DJ avance sans produire de son.
    var engine = window.AudioEngine;
    if (engine && typeof engine.resume === 'function') {
      try { engine.resume(); } catch (e) { /* politique autoplay */ }
    }

    // Mix en pause : c'est lui qui reprend sa voie et réarme sa bascule.
    var m = mix();
    try {
      if (mixRunning() && typeof m.isPaused === 'function' && m.isPaused()) {
        if (typeof m.resume === 'function') m.resume();
        log('reprise · mix');
        stopped = [];
        return DECKS.slice();
      }
    } catch (e) { /* mix indisponible */ }

    var targets = stopped.slice();
    stopped = [];
    // Aucune mémoire (premier appui, page rechargée) : on repart sur une voie
    // qui tient un morceau sans jouer.
    if (!targets.length) {
      targets = DECKS.filter(function (deck) {
        return !isAudible(deck) && hasTrack(deck);
      });
    }
    targets.forEach(function (deck) { call(deck, 'playVideo'); });
    log('reprise · ' + (targets.join(',') || 'aucune voie'));
    return targets;
  }

  /**
   * Un appui : l'inverse de la fois précédente, sinon l'état réel.
   *
   * L'alternance stricte est ce qu'on attend d'un bouton de casque, et c'est
   * la seule règle qui tienne quand le lecteur ne sait plus décrire son état.
   * Une action à l'écran remet la mémoire à zéro (`forget()`), pour que la
   * touche reparte de l'état réel après une pause faite à la main.
   */
  function toggle() {
    var now = Date.now();
    if (now - lastToggleAt < TOGGLE_DEBOUNCE_MS) return [];
    lastToggleAt = now;
    var willPause = lastAction === 'play' ? true : lastAction === 'pause' ? false : isPlaying();
    log('appui · ' + describe() + ' → ' + (willPause ? 'pause' : 'reprise'));
    var result = willPause ? pause() : play();
    lastAction = willPause ? 'pause' : 'play';
    return result;
  }

  /** Une action à l'écran rend la main à l'état réel. */
  function forget() {
    lastAction = null;
  }

  function isPlaying() {
    return DECKS.some(isAudible);
  }

  /** Résumé lisible : `A▶ B⏸ · iframe`. */
  function describe() {
    var decks = DECKS.map(function (deck) {
      if (!hasTrack(deck)) return deck + '·';
      return deck + (isAudible(deck) ? '▶' : '⏸');
    }).join(' ');
    var s = state();
    return decks + ' · ' + (s && s.resolvedMode ? s.resolvedMode : '?');
  }

  window.MediaButtons = {
    play: play,
    pause: pause,
    toggle: toggle,
    isPlaying: isPlaying,
    hasTrack: hasTrack,
    forget: forget,
    describe: describe,
  };
})();
