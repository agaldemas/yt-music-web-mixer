/* English summary: Dictate a search query into a deck search field through the browser speech engine. */
/* voice-search.js — bouton micro à droite du champ de recherche des platines → Web Speech API.
 *
 * Expose window.VoiceSearch avec :
 *   - isSupported()  : moteur de reconnaissance disponible ET contexte sécurisé
 *   - init()         : câblage idempotent des deux platines (boutons masqués sinon)
 *   - stopAll()      : interrompt toutes les sessions en cours
 *
 * Règles :
 *   - La transcription remplit le champ et émet UN événement `input` ; le module ne
 *     clique jamais sur 🔍 (aucune recherche distante déclenchée par la voix).
 *   - Le texte déjà présent dans le champ est conservé en préfixe, la dictée s'ajoute.
 *   - Un seul micro à la fois : démarrer la platine B coupe la platine A.
 *   - Sans Web Speech API ou hors contexte sécurisé (http://LAN), les boutons restent
 *     `hidden` : seule la dictée système du clavier reste disponible.
 */
'use strict';
(function () {
  const DECKS = ['A', 'B'];
  const RECOGNITION_LANG = 'fr-FR';
  const ERROR_DISPLAY_MS = 6000;

  // Repli quand le catalogue i18n n'a pas encore répondu (I18n.t renvoie la clé).
  const FALLBACK = {
    'search.voiceAria': 'Recherche vocale (dictée)',
    'search.voiceListening': 'Écoute en cours — cliquer pour arrêter',
    'search.voiceDenied': 'Micro refusé : autoriser le microphone pour Chrome, puis réessayer',
    'search.voiceError': 'Dictée interrompue, réessayer',
  };

  const sessions = {}; // deck → { rec, btn, input, base, finalText, errorTimer }
  let wired = false;

  function recognitionCtor() {
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function isSupported() {
    if (!recognitionCtor()) return false;
    // La reconnaissance vocale n'existe qu'en contexte sécurisé (https, localhost, loopback).
    return window.isSecureContext !== false;
  }

  function text(key) {
    const value = (window.I18n && typeof window.I18n.t === 'function') ? window.I18n.t(key) : key;
    return (typeof value === 'string' && value && value !== key) ? value : (FALLBACK[key] || key);
  }

  function setLabel(node, attribute, key) {
    if (!node) return;
    if (window.I18n && typeof window.I18n.bindAttribute === 'function') {
      window.I18n.bindAttribute(node, attribute, key);
      return;
    }
    node.setAttribute(attribute, text(key));
  }

  function setListening(deck, listening) {
    const session = sessions[deck];
    if (!session) return;
    session.btn.setAttribute('aria-pressed', listening ? 'true' : 'false');
    const key = listening ? 'search.voiceListening' : 'search.voiceAria';
    setLabel(session.btn, 'aria-label', key);
    setLabel(session.btn, 'title', key);
  }

  function emitInput(input) {
    const EventCtor = window.Event || (typeof Event === 'function' ? Event : null);
    if (!EventCtor || !input || typeof input.dispatchEvent !== 'function') return;
    input.dispatchEvent(new EventCtor('input', { bubbles: true }));
  }

  // Message d'erreur : réutilise le bandeau `.deck-error` existant, sans écraser une
  // erreur de lecture déjà affichée, et disparaît tout seul.
  function showError(deck, message) {
    const el = document.querySelector('.deck-error[data-deck="' + deck + '"]');
    if (!el || el.hidden === false) return;
    el.textContent = message;
    el.hidden = false;
    el.setAttribute('data-voice-error', '1');
    const session = sessions[deck];
    if (!session) return;
    if (session.errorTimer) clearTimeout(session.errorTimer);
    session.errorTimer = setTimeout(function () {
      if (el.getAttribute('data-voice-error') === '1') {
        el.textContent = '';
        el.hidden = true;
        el.removeAttribute('data-voice-error');
      }
    }, ERROR_DISPLAY_MS);
    if (session.errorTimer && typeof session.errorTimer.unref === 'function') session.errorTimer.unref();
  }

  function fail(deck, code) {
    if (!sessions[deck]) return;
    if (code === 'aborted') return; // arrêt volontaire (autre platine, pagehide, saisie)
    if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
      showError(deck, text('search.voiceDenied'));
      return;
    }
    showError(deck, text('search.voiceError'));
  }

  function finish(deck) {
    const session = sessions[deck];
    if (!session || !session.rec) return;
    session.rec = null;
    setListening(deck, false);
    const transcript = String(session.finalText || '').trim();
    session.finalText = '';
    const base = String(session.base || '').trim();
    if (!transcript) {
      session.input.value = session.base; // aucun résultat final : on rend la saisie d'origine
      return;
    }
    session.input.value = base ? base + ' ' + transcript : transcript;
    emitInput(session.input);
    session.base = '';
  }

  function start(deck) {
    const session = sessions[deck];
    if (!session || session.rec) return;
    const Ctor = recognitionCtor();
    if (!Ctor) return;
    stopAll();
    const rec = new Ctor();
    rec.lang = RECOGNITION_LANG;
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    session.rec = rec;
    session.base = session.input.value || '';
    session.finalText = '';
    const current = session;
    rec.onstart = function () { setListening(deck, true); };
    rec.onresult = function (event) {
      const results = (event && event.results) || [];
      const from = (event && typeof event.resultIndex === 'number') ? event.resultIndex : 0;
      let interim = '';
      for (let i = from; i < results.length; i += 1) {
        const result = results[i];
        if (!result) continue;
        const chunk = (result[0] && result[0].transcript) ? result[0].transcript : '';
        if (result.isFinal) current.finalText += chunk + ' ';
        else interim += chunk;
      }
      const spoken = (current.finalText + interim).trim();
      const base = String(current.base || '').trim();
      current.input.value = spoken ? (base ? base + ' ' + spoken : spoken) : current.base;
    };
    rec.onerror = function (event) { fail(deck, event && event.error); };
    rec.onend = function () { finish(deck); };
    setListening(deck, true); // retour visuel immédiat, onstart peut tarder
    try {
      rec.start();
    } catch (_) {
      session.rec = null;
      setListening(deck, false);
    }
  }

  function stop(deck) {
    const session = sessions[deck];
    if (!session || !session.rec) return;
    try { session.rec.stop(); } catch (_) { finish(deck); }
  }

  function stopAll() {
    DECKS.forEach(stop);
  }

  function init() {
    if (wired) return;
    if (!isSupported()) return; // boutons laissés masqués
    wired = true;
    DECKS.forEach(function (deck) {
      const btn = document.querySelector('.deck-voice-btn[data-deck="' + deck + '"]');
      const input = document.querySelector('input.search-input[data-deck="' + deck + '"]');
      if (!btn || !input) return;
      sessions[deck] = { rec: null, btn: btn, input: input, base: '', finalText: '', errorTimer: null };
      btn.hidden = false;
      setListening(deck, false);
      btn.addEventListener('click', function () {
        if (sessions[deck].rec) stop(deck);
        else start(deck);
      });
      // Taper au clavier interrompt la dictée en cours.
      input.addEventListener('keydown', function () { stop(deck); });
    });
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', stopAll);
    }
  }

  window.VoiceSearch = {
    isSupported: isSupported,
    init: init,
    stopAll: stopAll,
  };

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }
})();
