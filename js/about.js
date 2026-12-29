/* English summary: The "About" window opened by a click on the header title: app name, version, build, platform and engine. */
/* js/about.js — Fenêtre « À propos » ouverte par un clic sur le titre
 *
 * Le titre de l'en-tête est un bouton (`.app-title`) : il ouvre `#about-modal`,
 * qui décrit l'application dans les règles — nom, version sémantique, numéro de
 * build, plateforme, moteur et outils du backend. Aucune de ces valeurs n'est
 * écrite dans la page : la version vient de la seule source de vérité du dépôt
 * (`package.json`, via `/api/health` côté Express ; `versionName`/`versionCode`
 * de l'APK via le même chemin côté serveur embarqué), et les outils viennent de
 * la sonde de démarrage (`dependencies.ytDlp*`, `dependencies.ffmpeg*`).
 *
 * `file://` n'a pas de backend : la fenêtre affiche alors la note
 * `about.offlineNote` plutôt qu'une version inventée.
 *
 * Contrat : `window.About = { init, open }`. `init` est idempotent.
 */

'use strict';

(function () {
  function label(key) {
    const i18n = window.I18n;
    if (i18n && typeof i18n.t === 'function') {
      const text = i18n.t(key);
      if (typeof text === 'string' && text) return text;
    }
    return key;
  }

  function isAndroid(health) {
    return !!(health && health.app && health.app.platform === 'android');
  }

  // Les outils du backend : la sonde de démarrage donne leur version quand elle
  // a pu lancer `--version`, sinon un simple booléen de disponibilité.
  function toolLabel(present, version) {
    if (typeof version === 'string' && version) return version;
    if (present) return label('about.installed');
    return label('about.absent');
  }

  function serverLabel(health) {
    try {
      const { protocol, origin } = window.location;
      if (protocol === 'http:' || protocol === 'https:') return origin;
    } catch (_) { /* file:// : pas d'origine exploitable */ }
    const port = health && health.port;
    return port ? 'localhost:' + port : '';
  }

  function init() {
    const btn = document.getElementById('about-open-btn');
    const modal = document.getElementById('about-modal');
    const list = document.getElementById('about-rows');
    if (!btn || !modal || !list) return;
    if (btn.dataset.aboutWired === '1') return;
    btn.dataset.aboutWired = '1';

    const offline = document.getElementById('about-offline');
    let lastHealth = null;

    function addRow(key, value) {
      if (!value) return;
      const doc = list.ownerDocument;
      const dt = doc.createElement('dt');
      dt.textContent = label(key);
      const dd = doc.createElement('dd');
      dd.textContent = String(value);
      list.appendChild(dt);
      list.appendChild(dd);
    }

    function paint(health) {
      lastHealth = health;
      const info = health || {};
      const app = info.app || {};
      const deps = info.dependencies || {};
      const known = info.ok === true && typeof app.version === 'string' && app.version !== '';

      list.textContent = '';
      if (offline) offline.hidden = known;
      if (!known) return;

      addRow('about.fieldVersion', app.version);
      if (app.build) addRow('about.fieldBuild', String(app.build));
      addRow('about.fieldPlatform', isAndroid(info) ? label('about.platformAndroid') : label('about.platformWeb'));
      addRow('about.fieldEngine', isAndroid(info) ? label('about.engineAndroid') : label('about.engineWeb'));
      addRow('about.fieldServer', serverLabel(info));
      addRow('about.fieldYtDlp', toolLabel(deps.ytDlp, deps.ytDlpVersion));
      addRow('about.fieldFfmpeg', toolLabel(deps.ffmpeg, deps.ffmpegVersion));
    }

    function fetchHealth(force) {
      const api = window.LocalAPI;
      const pending = api && typeof api.getHealth === 'function'
        ? api.getHealth(force === true)
        : Promise.resolve({ ok: false });
      return Promise.resolve(pending)
        .then(paint, function () { paint({ ok: false }); });
    }

    function open() {
      modal.hidden = false;
      if (lastHealth) paint(lastHealth);
      fetchHealth(true);
      const close = modal.querySelector('.modal-close');
      if (close && typeof close.focus === 'function') close.focus();
    }

    function close() {
      modal.hidden = true;
    }

    btn.addEventListener('click', open);
    modal.addEventListener('click', function (event) {
      const target = event.target;
      if (target && target.dataset && target.dataset.closeModal === 'about') close();
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !modal.hidden) close();
    });
    // Les libellés des lignes sont traduits au rendu : un changement de langue
    // pendant que la fenêtre est ouverte les repeint sans nouvel appel réseau.
    window.addEventListener('i18n:change', function () {
      if (!modal.hidden && lastHealth) paint(lastHealth);
    });

    // Pré-remplissage depuis le cache de santé du démarrage : aucun appel
    // supplémentaire, la fenêtre s'ouvre déjà remplie.
    fetchHealth(false);
  }

  window.About = { init: init };
})();
