/**
 * mobile-debug-log.js — journal lisible dans l'app Android.
 *
 * Une ligne par événement de transport (touche reçue, bascule, relais MP3,
 * préparation du MP3, état du contexte audio), affichée dans un panneau qu'on
 * ouvre d'un bouton. Remplaçait un texte de notification illisible et
 * incopiable : ici, une capture d'écran suffit à voir ce qui s'est passé.
 *
 * Actif uniquement dans la coquille Android (ReactNativeWebView présent).
 */
(function () {
  'use strict';

  if (!window.ReactNativeWebView) return;

  var MAX_LINES = 60;
  var lines = [];
  var panel = null;
  var list = null;

  function clock() {
    var d = new Date();
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  function ensurePanel() {
    if (panel) return panel;
    panel = document.createElement('div');
    panel.id = 'mobile-log-panel';
    panel.style.display = 'none';
    panel.style.cssText = [
      'position:fixed', 'left:0', 'right:0', 'bottom:0', 'max-height:45%',
      'border-top:1px solid #444',
      'overflow-y:auto', 'background:rgba(0,0,0,0.92)', 'color:#e8e8e8',
      'font:12px/1.45 monospace', 'padding:8px 10px 14px', 'z-index:99999',
      'white-space:pre-wrap', 'word-break:break-word',
    ].join(';');
    // Hors cssText : l'état du panneau se lit et s'écrit ici, pas dans le style
    // sérialisé.
    panel.style.display = 'none';
    list = document.createElement('div');
    panel.appendChild(list);
    document.body.appendChild(panel);
    return panel;
  }

  function render() {
    if (!list) return;
    list.textContent = lines.join('\n');
    panel.scrollTop = panel.scrollHeight;
  }

  /** Ajoute une ligne au journal (et l'affiche s'il est ouvert). */
  function add(message) {
    lines.push(clock() + '  ' + String(message));
    if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
    if (panel && panel.style.display !== 'none') render();
  }

  function open() {
    ensurePanel();
    panel.style.display = 'block';
    render();
    return true;
  }

  function toggle() {
    ensurePanel();
    if (panel.style.display === 'none') return open();
    panel.style.display = 'none';
    return false;
  }

  /**
   * Le bouton vit dans l'en-tête de l'app, pas en surimpression : ancré en bas
   * à droite il tombait sous la barre du mixeur, où les appuis ne l'atteignaient
   * jamais. Un vrai bouton d'en-tête ne peut pas être recouvert.
   */
  function installButton() {
    var button = document.createElement('button');
    button.id = 'mobile-log-toggle';
    button.type = 'button';
    button.className = 'header-btn';
    button.textContent = '📋';
    button.title = 'journal';
    button.setAttribute('aria-label', 'journal');
    button.addEventListener('click', toggle);
    var header = document.querySelector('.header-actions');
    if (header && typeof header.appendChild === 'function') header.appendChild(button);
    else document.body.appendChild(button);
  }

  window.MobileLog = {
    add: add,
    toggle: toggle,
    open: open,
    lines: function () { return lines.slice(); },
    clear: function () { lines = []; render(); },
  };

  // Retour au premier plan : repère utile pour dater une gelure de la page.
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      add(document.hidden ? 'page en arrière-plan' : 'page au premier plan');
    });
  }

  // Une fois le DOM prêt : bouton + ligne d'en-tête.
  function ready() {
    installButton();
    add('journal démarré');
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ready);
  } else {
    ready();
  }
})();
