/* English summary: Polls the native media-key queue and applies it to the decks. */
/* mobile-command-poll.js — reçoit la touche du casque, même page cachée.
 *
 * Constat mesuré sur appareil : en arrière-plan la page continue de tourner
 * (un média y joue) mais Chromium diffère l'exécution du JavaScript injecté
 * depuis React Native jusqu'au retour au premier plan. Un appui au casque
 * n'agissait donc qu'une fois l'app rouverte.
 *
 * Le service natif dépose la commande dans une file (`GET /api/mobile/command`)
 * et la page la relève elle-même. Une seule livraison, un seul chemin, un seul
 * relevé toutes les 300 ms.
 */

(function () {
  'use strict';

  if (!window.ReactNativeWebView) return;

  var POLL_MS = 300;

  function log(message) {
    if (window.MobileLog && typeof window.MobileLog.add === 'function') window.MobileLog.add(message);
  }

  function apply(command) {
    var buttons = window.MediaButtons;
    if (!buttons || typeof buttons[command] !== 'function') {
      log('commande « ' + command + ' » sans destinataire');
      return;
    }
    try {
      buttons[command]();
    } catch (e) {
      log('commande « ' + command + ' » en échec');
    }
  }

  var busy = false;
  // Dernier relevé réussi. Un trou de plusieurs secondes prouve que la page
  // n'a pas tourné (page gelée, minuteurs suspendus) : sans cette ligne, la
  // panne se confond avec « la touche n'arrive pas ».
  var lastPollAt = 0;
  var GAP_MS = 3000;

  function poll() {
    if (busy) return;
    busy = true;
    var now = Date.now();
    if (lastPollAt && now - lastPollAt > GAP_MS) {
      log('relevé suspendu ' + Math.round((now - lastPollAt) / 1000) + ' s (page gelée ?)');
    }
    lastPollAt = now;
    var timer = setTimeout(function () { busy = false; }, 2000);
    fetch('/api/mobile/command', { cache: 'no-store' })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (payload) {
        clearTimeout(timer);
        busy = false;
        if (payload && payload.command) apply(payload.command);
      })
      .catch(function () {
        clearTimeout(timer);
        busy = false;
      });
  }

  setInterval(poll, POLL_MS);

  window.MobileCommandPoll = {
    poll: poll,
    apply: apply,
  };
})();
