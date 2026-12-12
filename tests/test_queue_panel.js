// tests/test_queue_panel.js — Popup de la file d'attente (js/queue-panel.js).
//
// Vérifie le contrat de la vue : une ligne par entrée avec vignette, titre,
// artiste, durée et cue ; retrait par la poubelle (DELETE puis relecture,
// les index se décalent) ; état vide ; fermeture par Échap ; badge de compte.
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
let failures = 0;
function ok(cond, label) {
  if (cond) { console.log('OK   : ' + label); return; }
  failures += 1;
  console.log('FAIL : ' + label);
}

const HTML = `
  <div class="deck-msg-bar" data-deck="A" hidden>
    <button class="deck-queue-btn" data-deck="A" hidden>♫ File <span class="deck-queue-badge">0</span></button>
  </div>
  <div class="deck-msg-bar" data-deck="B" hidden>
    <button class="deck-queue-btn" data-deck="B" hidden>♫ File <span class="deck-queue-badge">0</span></button>
  </div>
  <div id="queue-modal" class="modal queue-modal" hidden>
    <div class="modal-backdrop" data-close-modal="queue"></div>
    <div class="modal-content">
      <header class="modal-header">
        <h2 id="queue-title">♫ Playlist</h2>
        <button id="queue-mix-toggle" class="queue-file-btn" aria-pressed="false"><span class="queue-mix-icon" aria-hidden="true">▶</span> <span id="queue-mix-label" class="queue-mix-label" data-i18n="playlist.mixStart">Lancer le mix</span></button>
        <button id="queue-folder-link" class="queue-file-btn" hidden><span aria-hidden="true">📂</span> <span data-i18n="playlist.linkFolder">Associer le dossier</span></button>
        <button id="queue-folder-json" class="queue-file-btn"><span aria-hidden="true">📁</span> <span data-i18n="playlist.createFromFolder">Créer une playlist</span></button>
        <button id="queue-save-json" class="queue-file-btn"><span aria-hidden="true">⬇</span> <span data-i18n="playlist.saveJson">Sauvegarder</span></button>
        <button id="queue-load-json" class="queue-file-btn"><span aria-hidden="true">⬆</span> <span data-i18n="playlist.loadJson">Charger</span></button>
        <button id="queue-clear" class="queue-file-btn queue-clear-btn"><span aria-hidden="true">🗑</span> <span data-i18n="playlist.clear">Vider</span></button>
        <input id="queue-load-input" type="file" hidden />
        <span id="queue-totals"></span>
        <button id="queue-close" class="modal-close" data-close-modal="queue" aria-label="Fermer">✕</button>
      </header>
      <div id="queue-mix-status"></div>
      <div id="queue-body" class="queue-body"></div>
    </div>
  </div>`;

function makeEntry(index, over) {
  return Object.assign({
    index: index,
    id: 'vid' + String(index).padStart(8, '0'),
    src: 'yt',
    addedAt: 1700000000000,
    title: 'Titre ' + index,
    uploader: 'Artiste ' + index,
    duration: 210 + index,
    cueAt: 10 * index,
    thumbnailUrl: 'https://x/' + index + '.jpg',
    views: 0,
    uploadDate: '',
    resolved: true,
    cached: false,
    ready: false,
    status: 'queued',
    progress: null,
    file: '',
  }, over || {});
}

function makeDom() {
  const dom = new JSDOM('<!doctype html><html><body>' + HTML + '</body></html>', {
    url: 'http://127.0.0.1:5400/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  win.eval(fs.readFileSync(path.join(ROOT, 'js/queue-panel.js'), 'utf8'));
  return { dom, win };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(predicate, label) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return true;
    await tick();
  }
  ok(false, label + ' (délai dépassé)');
  return false;
}

(async function () {
  // --- File de 3 entrées, mutée par les DELETE -------------------------
  let entries = [
    makeEntry(0, { cached: true, status: 'cached', title: 'Alpha', uploader: 'Chaîne A', duration: 200, cueAt: 42, cueEndAt: 150 }),
    makeEntry(1, { status: 'downloading', progress: { percent: 37 }, title: 'Beta', uploader: 'Chaîne B' }),
    makeEntry(2, { src: 'sc', duration: 0, thumbnailUrl: '', title: 'Gamma', uploader: 'Chaîne C', cueAt: 0 }),
  ];
  const calls = { get: 0, del: [], post: [] };
  const { dom, win } = makeDom();

  win.fetch = function (url, options) {
    const method = (options && options.method) || 'GET';
    if (method === 'POST') {
      const body = JSON.parse(options.body);
      calls.post.push({ url: String(url), body });
      for (const item of body.items) entries.push(Object.assign({}, item, { cached: false, status: 'queued' }));
      entries = entries.map((entry, i) => Object.assign({}, entry, { index: i }));
      return Promise.resolve({ ok: true, status: 201, json: () => Promise.resolve({ ok: true, added: body.items.length, count: entries.length }) });
    }
    if (method === 'DELETE') {
      const urlStr = String(url);
      // DELETE /api/queue (sans index) = vider la playlist.
      if (/\/api\/queue$/.test(urlStr)) {
        calls.clear = (calls.clear || 0) + 1;
        entries = [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, removed: 0, count: 0 }) });
      }
      const index = Number(urlStr.split('/').pop());
      calls.del.push(index);
      entries.splice(index, 1);
      entries = entries.map((entry, i) => Object.assign({}, entry, { index: i }));
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, removed: {}, count: entries.length }) });
    }
    calls.get += 1;
    // Copie : une vraie réponse HTTP ne partage pas le tableau du serveur.
    const snapshot = entries.map((entry) => Object.assign({}, entry));
    const body = {
      ok: true,
      count: snapshot.length,
      totals: { durationSec: snapshot.reduce((sum, e) => sum + e.duration, 0) },
      items: snapshot,
    };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  };
  win.LocalAPI = { available: () => true, fetch: win.fetch };
  let currentMixStatus = { running: false };
  let onMixChange = null;
  win.PlaylistMix = {
    init(options) { onMixChange = options.onChange; },
    status() { return currentMixStatus; },
    isRunning() { return currentMixStatus.running; },
  };
  const mixLabels = { 'playlist.mixStart': 'Lancer le mix', 'playlist.mixStop': 'Arrêter le mix' };
  win.I18n = {
    bindText(node, key) { node.setAttribute('data-i18n', key); node.textContent = mixLabels[key]; },
    bindAttribute(node, attribute, key) { node.setAttribute(attribute, key); },
  };

  const badge = win.document.querySelector('.deck-queue-badge');
  win.QueuePanel.init({});
  await tick();
  ok(calls.get === 1, 'init lit GET /api/queue');
  ok(win.QueuePanel.count() === 3, 'compte exposé après la lecture');
  ok(badge.textContent === '3', 'badge de la barre mis à jour');

  // --- Ouverture et rendu ----------------------------------------------
  win.QueuePanel.open();
  ok(win.document.getElementById('queue-modal').hidden === false, 'popup visible à l’ouverture');
  await waitFor(() => win.QueuePanel.count() === 3 && win.document.querySelectorAll('.queue-row').length === 3,
    'rendu des trois entrées');
  const mixToggle = win.document.getElementById('queue-mix-toggle');
  ok(mixToggle.querySelector('.queue-mix-label').textContent === 'Lancer le mix', 'libellé initial du bouton de mix');
  currentMixStatus = { running: true, index: 0, total: 3, deck: 'A', title: 'Alpha' };
  onMixChange();
  ok(mixToggle.querySelector('.queue-mix-label').textContent === 'Arrêter le mix', 'libellé dynamique pendant le mix');
  ok(mixToggle.querySelector('.queue-mix-icon').textContent === '■', 'icône du bouton suit le mix');
  ok(mixToggle.getAttribute('aria-pressed') === 'true', 'bouton de mix expose son état actif');
  ok(mixToggle.title === 'tooltips.playlist.mixStop', 'tooltip du bouton suit l’état actif');
  currentMixStatus = { running: false };
  onMixChange();
  ok(mixToggle.querySelector('.queue-mix-label').textContent === 'Lancer le mix', 'libellé revient à l’état initial');
  ok(win.document.getElementById('queue-totals').textContent.indexOf('3 morceaux') === 0, 'en-tête : nombre de morceaux');

  const rows = win.document.querySelectorAll('.queue-row');
  ok(rows.length === 3, 'une ligne par entrée');

  const first = rows[0];
  ok(first.querySelector('.queue-index').textContent === '1', 'position affichée à partir de 1');
  ok(first.querySelector('.queue-thumb').getAttribute('src') === 'https://x/0.jpg', 'vignette de la ligne 1');
  ok(first.querySelector('.queue-title').textContent === 'Alpha', 'titre de la ligne 1');
  ok(first.querySelector('.queue-artist').textContent === 'Chaîne A', 'artiste de la ligne 1');
  ok(first.querySelector('.queue-duration').textContent === '3:20', 'durée de la ligne 1');
  ok(first.querySelector('.queue-cue').textContent === '0:42 → 2:30', 'extrait début → fin de la ligne 1');
  ok(first.querySelector('.queue-status').textContent === 'MP3', 'état cache de la ligne 1');
  ok(rows[1].querySelector('.queue-status').textContent === '⬇ 37 %', 'progression affichée pour un téléchargement');
  ok(rows[2].querySelector('.queue-thumb').textContent === '♪', 'repli ♪ sans vignette');
  ok(rows[2].querySelector('.queue-duration').textContent === '—', 'durée inconnue affichée en tiret');
  ok(rows[2].querySelector('.queue-del') !== null, 'poubelle sur chaque ligne');

  // --- Retrait de la 2e ligne (index 1) --------------------------------
  const getsBefore = calls.get;
  rows[1].querySelector('.queue-del').click();
  await waitFor(() => calls.del.length === 1 && win.QueuePanel.count() === 2, 'retrait appliqué');
  ok(calls.del.length === 1 && calls.del[0] === 1, 'DELETE /api/queue/1 appelé');
  ok(calls.get > getsBefore, 'relecture de la file après retrait');
  ok(win.QueuePanel.count() === 2, 'compte après retrait');
  const afterRows = win.document.querySelectorAll('.queue-row');
  ok(afterRows.length === 2, 'deux lignes restantes');
  ok(afterRows[1].querySelector('.queue-title').textContent === 'Gamma', 'l’entrée suivante remonte d’un cran');
  ok(afterRows[1].querySelector('.queue-del').dataset.index === '1', 'index de suppression recalculé');
  ok(badge.textContent === '2', 'badge après retrait');

  // --- Fermeture par Échap ----------------------------------------------
  win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
  ok(win.document.getElementById('queue-modal').hidden === true, 'Échap ferme la popup');
  ok(win.QueuePanel.isOpen() === false, 'état interne fermé');

  // --- Ajout (« Envoyer ») : POST puis relecture immédiate --------------
  await win.QueuePanel.add({ id: 'ZZZZZZZZZZZ', src: 'yt', title: 'Delta', uploader: 'Artiste D', duration: 180, cueAt: 5, thumbnailUrl: '' });
  ok(calls.post.length === 1, 'add → POST /api/queue');
  ok(calls.post[0].url.indexOf('duplicates=1') !== -1, 'doublons autorisés à l’envoi');
  ok(calls.post[0].body.items[0].id === 'ZZZZZZZZZZZ' && calls.post[0].body.items[0].cueAt === 5, 'piste et cue transmis');
  ok(win.QueuePanel.count() === 3, 'compte à jour immédiatement après l’envoi');
  ok(badge.textContent === '3', 'badge à jour après l’envoi');
  win.QueuePanel.open();
  await waitFor(() => win.document.querySelectorAll('.queue-row').length === 3, 'nouvelle ligne visible à l’ouverture');
  ok([...win.document.querySelectorAll('.queue-title')].some((n) => n.textContent === 'Delta'), 'le morceau envoyé apparaît dans la liste');
  ok(win.QueuePanel.top() && win.QueuePanel.top().title === 'Alpha', 'top() renvoie la tête de playlist');
  win.QueuePanel.close();

  // --- Dépiler la tête ---------------------------------------------------
  await win.QueuePanel.take(0);
  ok(win.QueuePanel.count() === 2, 'take(0) retire la tête');
  ok(win.QueuePanel.top().title === 'Gamma', 'la tête suivante remonte');
  ok(calls.del[calls.del.length - 1] === 0, 'DELETE /api/queue/0 émis');

  // --- Sauvegarde JSON (téléchargement navigateur) -----------------------
  const downloads = [];
  win.URL.createObjectURL = () => 'blob:playlist';
  win.URL.revokeObjectURL = () => {};
  win.HTMLAnchorElement.prototype.click = function () {
    downloads.push({ href: this.href, name: this.download });
  };
  ok(win.QueuePanel.saveJson() === true, 'saveJson déclenche un téléchargement');
  ok(downloads.length === 1, 'un seul lien <a download>');
  ok(/^playlist-\d{4}-\d{2}-\d{2}-\d{4}\.json$/.test(downloads[0].name), 'nom de fichier daté');
  ok(downloads[0].href === 'blob:playlist', 'Blob exporté via URL.createObjectURL');

  const dump = win.QueuePanel.serialize();
  ok(dump.format === 'ytwm-playlist' && dump.version === 2, 'format et version du JSON');
  ok(dump.items.length === 2, 'une entrée par morceau');
  ok(dump.items.every((it) => it.index === undefined && it.cached === undefined && it.status === undefined),
    'aucun champ d’état serveur dans le fichier');
  ok(dump.items.every((it) => it.path === '' && it.url === '' && it.size === 0),
    'provenance vide (jamais undefined) pour une piste distante');
  ok(dump.folder === undefined, 'aucun dossier enregistré sans MP3 local');

  // --- Chargement JSON v1 (ajoute à la playlist) --------------------------
  // Un fichier v1 n'a ni path/url/size : l'import doit l'accepter tel quel et
  // la re-sauvegarde doit produire du v2 sans rien perdre.
  const postsBefore = calls.post.length;
  const payload = JSON.stringify({ format: 'ytwm-playlist', version: 1, items: [
    { id: 'AAAAAAAAAAA', src: 'yt', title: 'Import 1', duration: 100, cueAt: 10, cueEndAt: 60 },
    { id: 'trop-court', src: 'yt', title: 'Invalide' },
    { id: '987654321', src: 'sc', title: 'Import SC', cueAt: 0 },
  ] });
  await win.QueuePanel.importJson(payload);
  ok(calls.post.length === postsBefore + 1, 'import → un seul POST groupé');
  const posted = calls.post[calls.post.length - 1].body.items;
  ok(posted.length === 2, 'entrées invalides ignorées');
  ok(posted[0].cueEndAt === 60, 'cue de fin importé');
  ok(posted[1].src === 'sc' && posted[1].id === '987654321', 'source SoundCloud reconnue');
  ok(posted[0].path === '' && posted[0].url === '' && posted[0].size === 0,
    'champs v2 par défaut sur une entrée v1');
  ok(win.QueuePanel.count() === 4, 'playlist complétée après import');
  const imp = win.QueuePanel.serialize().items.find((it) => it.id === 'AAAAAAAAAAA');
  ok(imp && imp.cueAt === 10 && imp.cueEndAt === 60, 'serialize conserve début et fin');
  ok(win.QueuePanel.serialize().version === 2, 'un v1 relu se réenregistre en v2');

  // --- Entrée locale (MP3 d'un dossier) ----------------------------------
  const postsLocal = calls.post.length;
  await win.QueuePanel.importJson(JSON.stringify({
    format: 'ytwm-playlist', version: 2, folder: { name: 'Set' },
    items: [
      { src: 'local', path: 'Sub/01 - Intro.mp3', size: 1234, title: 'Intro' },
      { src: 'local', path: '../evade.mp3' },
    ],
  }));
  ok(calls.post.length === postsLocal + 1, 'import local → un POST');
  const localPosted = calls.post[calls.post.length - 1].body.items;
  ok(localPosted.length === 1, 'chemin remontant refusé');
  ok(localPosted[0].id === 'Sub/01 - Intro.mp3' && localPosted[0].path === 'Sub/01 - Intro.mp3',
    'identité locale = chemin relatif');
  win.QueuePanel.open();
  await waitFor(() => win.document.querySelectorAll('.queue-row').length === 5, 'ligne locale rendue');
  const localRow = [...win.document.querySelectorAll('.queue-row')]
    .find((row) => row.querySelector('.queue-status').textContent === 'Dossier');
  ok(!!localRow, 'badge Dossier sur une entrée locale');
  ok(localRow.querySelector('.queue-artist').textContent === 'Sub/01 - Intro.mp3', 'chemin affiché en second');
  win.QueuePanel.close();

  const postsInvalid = calls.post.length;
  const res = await win.QueuePanel.importJson('{ pas du json');
  ok(res === null && calls.post.length === postsInvalid, 'JSON illisible ignoré sans requête');

  // --- Vider : action de suppression de la playlist ----------------------
  entries = [
    makeEntry(0, { title: 'Delta', uploader: 'Chaîne D' }),
    makeEntry(1, { title: 'Epsilon', uploader: 'Chaîne E' }),
  ];
  win.QueuePanel.open();
  await waitFor(() => win.QueuePanel.count() === 2, 'deux entrées avant Vider');
  const clearBtn = win.document.getElementById('queue-clear');
  ok(!!clearBtn, 'bouton Vider présent dans la fenêtre playlist');
  ok(clearBtn.textContent.indexOf('Vider') !== -1, 'libellé Vider en français');
  ok(clearBtn.previousElementSibling && clearBtn.previousElementSibling.id === 'queue-load-json',
    'Vider placé juste à droite de Charger');
  const clearsBefore = calls.clear || 0;
  ok((await win.QueuePanel.clearAll()) === true, 'clearAll réussit');
  ok((calls.clear || 0) === clearsBefore + 1, 'un seul DELETE /api/queue');
  ok(win.QueuePanel.count() === 0, 'playlist vidée');
  ok(win.document.querySelectorAll('.queue-row').length === 0, 'plus aucune ligne après Vider');
  ok(badge.textContent === '0', 'badge remis à zéro');
  win.QueuePanel.close();

  // --- File vide ---------------------------------------------------------
  entries = [];
  win.QueuePanel.open();
  await tick();
  ok(win.document.getElementById('queue-body').textContent.trim() === '', 'file vide : rien à afficher, aucun message');
  ok(win.document.querySelectorAll('.queue-row').length === 0, 'aucune ligne sur file vide');
  ok(win.document.getElementById('queue-totals').textContent === '', 'en-tête vide sans morceau');
  ok(win.QueuePanel.count() === 0, 'compte à zéro');
  win.QueuePanel.close();

  // --- Serveur indisponible ---------------------------------------------
  win.LocalAPI = { available: () => false, fetch: win.fetch };
  await win.QueuePanel.refresh();
  win.QueuePanel.open();
  await tick();
  ok(win.document.getElementById('queue-body').textContent.trim() === '', 'serveur absent : rien à afficher, pas d’erreur');
  ok(win.document.querySelectorAll('.queue-row').length === 0, 'aucune ligne sans serveur');
  win.QueuePanel.close();

  dom.window.close();

  if (failures) { console.error(failures + ' assertion(s) en échec.'); process.exit(1); }
  console.log('Popup file d’attente : toutes les assertions passent.');
})().catch((err) => { console.error(err); process.exit(1); });
