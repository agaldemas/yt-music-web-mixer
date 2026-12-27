/* English summary: Keeps the WebView page alive in the background so media keys keep working. */
/* mobile-keepalive.js — empêche Android de geler la page (app mobile uniquement).
 *
 * Constat mesuré : en arrière-plan, Chromium gèle le moteur de la WebView dès
 * qu'aucun média n'y joue. Plus aucun script ne tourne, donc `MediaButtons` ne
 * reçoit plus rien et la touche du casque ne fait rien — alors que le service
 * natif, lui, garde bien la session.
 *
 * Le remède tient en une ligne de principe : une page qui joue de l'audio
 * n'est pas gelée. D'où ce lecteur silencieux, bouclé, actif dès qu'un morceau
 * est chargé sur une voie. Rien d'autre : pas de lecteur natif, donc le graphe
 * Web Audio (EQ, filtre, crossfade, pitch) continue de traiter le son comme au
 * premier plan, et `play()`/`pause()` agissent sur exactement les mêmes objets.
 */

(function () {
  'use strict';

  if (!window.ReactNativeWebView) return;

  var TICK_MS = 2000;
  var el = null;
  var running = false;

  function log(message) {
    if (window.MobileLog && typeof window.MobileLog.add === 'function') window.MobileLog.add(message);
  }

  /** WAV 8 bits d'une seconde de silence (128 = zéro en PCM non signé). */
  function silentSource() {
    var rate = 8000;
    var samples = rate;
    var buffer = new ArrayBuffer(44 + samples);
    var view = new DataView(buffer);
    function text(offset, value) {
      for (var i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
    }
    text(0, 'RIFF');
    view.setUint32(4, 36 + samples, true);
    text(8, 'WAVE');
    text(12, 'fmt ');
    view.setUint32(16, 16, true);   // taille du bloc fmt
    view.setUint16(20, 1, true);    // PCM
    view.setUint16(22, 1, true);    // mono
    view.setUint32(24, rate, true);
    view.setUint32(28, rate, true); // octets par seconde
    view.setUint16(32, 1, true);    // alignement
    view.setUint16(34, 8, true);    // 8 bits
    text(36, 'data');
    view.setUint32(40, samples, true);
    for (var i = 0; i < samples; i++) view.setUint8(44 + i, 128);
    return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
  }

  function ensureElement() {
    if (el) return el;
    el = document.createElement('audio');
    el.src = silentSource();
    el.loop = true;
    el.preload = 'auto';
    el.setAttribute('aria-hidden', 'true');
    el.style.display = 'none';
    document.body.appendChild(el);
    return el;
  }

  /**
   * Une voie tient-elle un morceau ? Une seule règle, celle de `MediaButtons`
   * (`hasTrack`) : id YouTube, chemin de playlist ou dernier chargement de la
   * voie. Un fichier local servi par le serveur — playlist du dossier, mix,
   * clé USB — n'a ni id ni chemin de queue : seule la voie se souvient de son
   * `lastLocalPath`/`lastLocalFileName`. Tester `videoIds` seul laissait donc
   * la veille s'arrêter au démarrage du mix, et la page gelée au bout de
   * quelques minutes emportait la touche du casque avec elle.
   */
  function hasLoadedTrack() {
    var buttons = window.MediaButtons;
    if (buttons && typeof buttons.hasTrack === 'function') {
      try {
        if (buttons.hasTrack('A') || buttons.hasTrack('B')) return true;
      } catch (e) { /* module pas encore chargé */ }
    }
    var s = window.state;
    if (!s) return false;
    var ids = s.videoIds || {};
    var local = s.localQueuePaths || {};
    if (ids.A || ids.B || local.A || local.B) return true;
    var paths = s.localPaths || {};
    if (paths.A || paths.B) return true;
    // Repli avant que `media-buttons.js` ne soit évalué (premier tick).
    var kinds = s.sourceKind || {};
    return !!(kinds.A === 'local' || kinds.B === 'local');
  }

  function start() {
    if (running) {
      // L'élément a pu être mis en pause sans nous (interruption audio du
      // système, changement de focus) : plus aucun média ne joue alors et la
      // page redevient gelable. Une veille qui ne se relance pas ne sert à rien.
      if (el && el.paused) {
        var revived = el.play();
        if (revived && typeof revived.catch === 'function') revived.catch(function () {});
      }
      return;
    }
    running = true;
    var a = ensureElement();
    var started = a.play();
    if (started && typeof started.then === 'function') {
      started.then(function () {
        log('veille · page maintenue (touche active en arrière-plan)');
      }, function () {
        // Refus (politique autoplay) : on retentera au prochain relevé.
        running = false;
      });
    }
  }

  function stop() {
    if (!running || !el) return;
    running = false;
    try { el.pause(); } catch (e) { /* élément déjà libéré */ }
    log('veille · arrêtée (aucun morceau chargé)');
  }

  function tick() {
    if (hasLoadedTrack()) start();
    else stop();
  }

  setInterval(tick, TICK_MS);
  tick();

  window.MobileKeepAlive = {
    isRunning: function () { return running; },
    tick: tick,
  };
})();
