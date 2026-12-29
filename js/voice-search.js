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
 *   - Un moteur peut accepter `start()` puis ne rien émettre du tout — cas vu en vrai
 *     dans la WebView Android : `error:not-allowed`, et surtout aucun `end`. L'état
 *     d'écoute est donc rendu au bouton dans `fail()` et un chien de garde couvre le
 *     cas où même cette erreur n'arrive pas.
 *   - Le message d'erreur va dans le bandeau global `#api-error-banner`, visible en
 *     haut de page : le bandeau `.deck-error` est sous la ligne de flottaison sur un
 *     téléphone, l'utilisateur n'y verrait rien.
 */
'use strict';
(function () {
  const DECKS = ['A', 'B'];
  const RECOGNITION_LANG = 'fr-FR';
  const NO_SPEECH_TIMEOUT_MS = 20000; // start() accepté mais moteur muet → on rend la main
                                     // 20 s : le premier usage passe par la boîte de dialogue
                                     // système de permission, qui consomme plusieurs secondes.
  const ERROR_DISPLAY_MS = 6000;
  // Plafond d'une session d'écoute. Mesuré dans la WebView Android : moteur démarré
  // (start/audiostart/soundstart/speechstart) puis plus rien, ni `no-speech` ni `end`
  // quand le micro reste silencieux. Sans plafond, le bouton resterait bleu à vie.
  const MAX_SESSION_MS = 30000;

  // Repli quand le catalogue i18n n'a pas encore répondu (I18n.t renvoie la clé).
  const FALLBACK = {
    'search.voiceAria': 'Recherche vocale (dictée)',
    'search.voiceListening': 'Écoute en cours — cliquer pour arrêter',
    'search.voiceDenied': 'Micro refusé : autorisez le microphone, puis réessayez',
    'search.voiceError': 'Dictée interrompue, réessayer',
  };

  const sessions = {}; // deck → { rec, btn, input, base, finalText, watchdog, sawStart }
  let wired = false;
  let bannerTimer = null;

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

  // Bandeau global en haut de page. Une erreur API déjà affichée n'est jamais
  // écrasée ; la nôtre se remplace elle-même et s'efface après 6 s.
  function showError(message) {
    const el = document.getElementById('api-error-banner');
    if (!el || (el.hidden === false && el.getAttribute('data-voice-error') !== '1')) return;
    el.textContent = message;
    el.hidden = false;
    el.setAttribute('data-voice-error', '1');
    if (bannerTimer) clearTimeout(bannerTimer);
    bannerTimer = setTimeout(function () {
      if (el.getAttribute('data-voice-error') === '1') {
        el.textContent = '';
        el.hidden = true;
        el.removeAttribute('data-voice-error');
      }
    }, ERROR_DISPLAY_MS);
    if (bannerTimer && typeof bannerTimer.unref === 'function') bannerTimer.unref();
  }

  // Rend la main au bouton sans dépendre d'un `end` que certains moteurs n'émettent
  // jamais après une erreur. `commit` distingue une fin normale d'un abandon.
  function teardown(deck, commit) {
    const session = sessions[deck];
    if (!session) return null;
    const rec = session.rec;
    session.rec = null;
    session.sawStart = false;
    if (session.watchdog) { clearTimeout(session.watchdog); session.watchdog = null; }
    if (session.cap) { clearTimeout(session.cap); session.cap = null; }
    setListening(deck, false);
    const transcript = commit ? String(session.finalText || '').trim() : '';
    session.finalText = '';
    const base = String(session.base || '').trim();
    if (!transcript) {
      session.input.value = session.base; // rien d'exploitable : la saisie d'origine revient
      return rec;
    }
    session.input.value = base ? base + ' ' + transcript : transcript;
    emitInput(session.input);
    session.base = '';
    return rec;
  }

  // Codes qui ne méritent pas de bandeau rouge : arrêt volontaire, et silence
  // (l'utilisateur n'a rien dit — « no-speech » après quelques secondes).
  const SILENT_CODES = { aborted: true, 'no-speech': true };

  function fail(deck, code) {
    if (!sessions[deck]) return;
    const rec = teardown(deck, false);
    if (rec && typeof rec.abort === 'function') {
      try { rec.abort(); } catch (_) { /* moteur déjà mort */ }
    }
    if (SILENT_CODES[code]) return;
    if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
      showError(text('search.voiceDenied'));
      return;
    }
    showError(text('search.voiceError'));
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
    session.sawStart = false;
    const current = session;
    rec.onstart = function () {
      current.sawStart = true;
      if (current.watchdog) { clearTimeout(current.watchdog); current.watchdog = null; }
      setListening(deck, true);
    };
    rec.onresult = function (event) {
      current.sawStart = true;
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
    rec.onend = function () { teardown(deck, true); };
    setListening(deck, true); // retour visuel immédiat, onstart peut tarder
    // Moteur muet : start() accepté, puis ni onstart, ni résultat, ni erreur.
    // Armé avant start() pour que onstart puisse le désarmer de façon déterministe.
    session.watchdog = setTimeout(function () {
      session.watchdog = null;
      if (!session.rec || session.sawStart) return;
      fail(deck, 'timeout');
    }, NO_SPEECH_TIMEOUT_MS);
    if (session.watchdog && typeof session.watchdog.unref === 'function') session.watchdog.unref();
    // Plafond absolu : quel que soit le moteur, on rend la main au bout de 30 s.
    session.cap = setTimeout(function () {
      session.cap = null;
      if (!session.rec) return;
      const rec = teardown(deck, true); // garde ce qui a été capté, puis coupe le moteur
      if (rec && typeof rec.abort === 'function') {
        try { rec.abort(); } catch (_) { /* moteur déjà mort */ }
      }
    }, MAX_SESSION_MS);
    if (session.cap && typeof session.cap.unref === 'function') session.cap.unref();
    try {
      rec.start();
    } catch (_) {
      teardown(deck, false);
    }
  }

  function stop(deck) {
    const session = sessions[deck];
    if (!session || !session.rec) return;
    try { session.rec.stop(); } catch (_) { teardown(deck, true); }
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
      sessions[deck] = { rec: null, btn: btn, input: input, base: '', finalText: '', watchdog: null, cap: null, sawStart: false };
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
