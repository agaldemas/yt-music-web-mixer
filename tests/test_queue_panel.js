// English summary: Verify playlist popup rendering, queue actions, and mix-button labels.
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
  <header class="app-header">
    <div class="header-actions">
      <button id="queue-open-btn" class="header-btn" type="button" data-i18n-title="header.playlistOpenTitle" aria-haspopup="dialog" aria-controls="queue-modal">♫ Playlist<span id="queue-open-count" class="header-btn-count" hidden></span></button>
    </div>
  </header>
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
        <button id="queue-shuffle" class="queue-file-btn queue-shuffle-btn" aria-pressed="false"><span aria-hidden="true">🔀</span></button>
        <button id="queue-folder-link" class="queue-file-btn" hidden><span aria-hidden="true">📂</span> <span data-i18n="playlist.linkFolder">Associer le dossier</span></button>
        <button id="queue-folder-json" class="queue-file-btn"><span aria-hidden="true">📁</span> <span data-i18n="playlist.createFromFolder">Créer une playlist</span></button>
        <button id="queue-save-json" class="queue-file-btn"><span aria-hidden="true">⬇</span> <span data-i18n="playlist.saveJson">Sauvegarder</span></button>
        <button id="queue-load-json" class="queue-file-btn"><span aria-hidden="true">⬆</span> <span data-i18n="playlist.loadJson">Charger</span></button>
        <button id="queue-clear" class="queue-file-btn queue-clear-btn"><span aria-hidden="true">🗑</span> <span data-i18n="playlist.clear">Vider</span></button>
        <input id="queue-load-input" type="file" hidden />
        <span id="queue-totals"></span>
        <button id="queue-next" class="queue-file-btn queue-next-btn"><span aria-hidden="true">&gt;&gt;</span></button>
        <button id="queue-close" class="modal-close" data-close-modal="queue" aria-label="Fermer">✕</button>
      </header>
      <p id="queue-notice" class="queue-notice" role="status" aria-live="polite" hidden></p>
      <div class="queue-search-row">
        <label class="queue-include-visible"><input id="queue-include-visible" type="checkbox" /><span>Morceaux affichés</span></label>
        <input id="queue-search-input" class="queue-search-input" type="search" />
        <button id="queue-search-clear" class="queue-search-clear" type="button" hidden>✕</button>
        <span id="queue-search-count" class="queue-search-count"></span>
      </div>
      <div id="queue-mix-status"></div>
      <div id="queue-body" class="queue-body"></div>
    </div>
  </div>
  <div id="queue-info-modal" class="modal queue-info-modal" hidden>
    <div class="modal-backdrop" data-close-modal="queue-info"></div>
    <div class="modal-content">
      <header class="modal-header">
        <h2 id="queue-info-title" data-i18n="playlist.infoTitle">Métadonnées</h2>
        <button id="queue-info-close" class="modal-close" type="button" data-close-modal="queue-info">✕</button>
      </header>
      <p id="queue-info-subtitle" class="queue-info-subtitle"></p>
      <div class="queue-info-top">
        <dl id="queue-info-list" class="identify-audio-info-list"></dl>
        <div class="queue-info-artwork"><img id="queue-info-artwork" alt="" hidden /></div>
      </div>
      <div class="queue-info-bottom">
        <dl id="queue-info-more" class="identify-audio-info-list" hidden></dl>
        <section id="queue-info-description" hidden>
          <h3 data-i18n="playlist.infoDescription">Description</h3>
          <div id="queue-info-description-body"></div>
        </section>
      </div>
      <div class="queue-info-actions">
        <button id="queue-info-identify" type="button">Identifier</button>
      </div>
      <section id="identify-song-panel" hidden><ol id="identify-song-process"></ol></section>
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
  win.eval(fs.readFileSync(path.join(ROOT, 'js/deck-runtime.js'), 'utf8'));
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
  const calls = { get: 0, del: [], post: [], patch: [], failReadbackAfterPost: false, failNextGet: false };
  const { dom, win } = makeDom();
  const playedItems = [];

  win.fetch = function (url, options) {
    const method = (options && options.method) || 'GET';
    // Demande de structure d'une compilation : sans corps, et sans effet ici.
    if (method === 'POST' && /\/chapters\/resolve$/.test(String(url))) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, unchanged: true, source: 'none' }) });
    }
    if (method === 'POST') {
      const raw = String(options.body || '');
      const body = JSON.parse(raw);
      const bytes = Buffer.byteLength(raw);
      calls.post.push({ url: String(url), body, bytes });
      if (bytes > 256 * 1024) {
        return Promise.resolve({ ok: false, status: 413, json: () => Promise.resolve({ error: 'Payload Too Large' }) });
      }
      for (const item of body.items) entries.push(Object.assign({}, item, { cached: false, status: 'queued' }));
      entries = entries.map((entry, i) => Object.assign({}, entry, { index: i }));
      if (calls.failReadbackAfterPost) {
        calls.failReadbackAfterPost = false;
        calls.failNextGet = true;
      }
      return Promise.resolve({ ok: true, status: 201, json: () => Promise.resolve({ ok: true, added: body.items.length, count: entries.length }) });
    }
    if (method === 'PATCH') {
      // Panne serveur simulée : 503, comme un backend qui redémarre.
      if (calls.failNextPatch) {
        calls.failNextPatch = false;
        calls.patch.push({ index: Number(String(url).split('/').pop()), failed: true });
        return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ error: 'indisponible' }) });
      }
      const urlStr = String(url);
      const index = Number(urlStr.split('/').pop());
      const body = JSON.parse(String(options.body || '{}'));
      calls.patch.push({
        index, included: body.included, cueAt: body.cueAt, cueEndAt: body.cueEndAt, cueFit: body.cueFit,
      });
      if (!entries[index]) {
        return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false, error: 'Index hors de la file.' }) });
      }
      const next = Object.assign({}, entries[index]);
      if (body.included !== undefined) next.included = body.included !== false;
      if (body.cueAt !== undefined) next.cueAt = Number(body.cueAt) || 0;
      if (body.cueEndAt !== undefined) next.cueEndAt = Number(body.cueEndAt) || 0;
      if (body.cueFit !== undefined) next.cueFit = body.cueFit === true;
      entries[index] = next;
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ ok: true, index, included: next.included !== false, count: entries.length }),
      });
    }
    if (method === 'DELETE') {
      const urlStr = String(url);
      // DELETE /api/queue (sans index) = vider la playlist.
      if (/\/api\/queue$/.test(urlStr)) {
        calls.clear = (calls.clear || 0) + 1;
        calls.itemsAtClear = calls.itemsAtClear || [];
        calls.itemsAtClear.push(win.QueuePanel.items().map((item) => item.path || item.id));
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
    if (calls.failNextGet) {
      calls.failNextGet = false;
      return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ error: 'verification unavailable' }) });
    }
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
    t(key) { return key; },
    bindText(node, key) { node.setAttribute('data-i18n', key); node.textContent = mixLabels[key]; },
    bindAttribute(node, attribute, key) { node.setAttribute(attribute, key); },
  };

  const badge = win.document.querySelector('.deck-queue-badge');
  let countNotices = 0;
  win.QueuePanel.init({
    onPlayItem(item) { playedItems.push(item); return Promise.resolve(true); },
    onCountChange() { countNotices += 1; },
  });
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
  const openBtn = win.document.getElementById('queue-open-btn');
  ok(mixToggle.querySelector('.queue-mix-label').textContent === 'Lancer le mix', 'libellé initial du bouton de mix');
  ok(openBtn.classList.contains('is-mixing') === false, 'bouton global de playlist neutre hors mix');
  currentMixStatus = { running: true, index: 0, total: 3, deck: 'A', title: 'Alpha' };
  onMixChange();
  ok(mixToggle.querySelector('.queue-mix-label').textContent === 'Arrêter le mix', 'libellé dynamique pendant le mix');
  ok(mixToggle.querySelector('.queue-mix-icon').textContent === '■', 'icône du bouton suit le mix');
  ok(mixToggle.getAttribute('aria-pressed') === 'true', 'bouton de mix expose son état actif');
  ok(mixToggle.title === 'tooltips.playlist.mixStop', 'tooltip du bouton suit l’état actif');
  ok(openBtn.classList.contains('is-mixing'), 'bouton global de playlist en rouge pendant le mix');
  ok(openBtn.title === 'header.playlistOpenMixing', 'tooltip du bouton global annonce le mix en cours');
  ok(openBtn.getAttribute('aria-label') === 'header.playlistOpenMixing', 'bouton global nommé pour les lecteurs d’écran pendant le mix');
  currentMixStatus = { running: false };
  onMixChange();
  ok(mixToggle.querySelector('.queue-mix-label').textContent === 'Lancer le mix', 'libellé revient à l’état initial');
  ok(openBtn.classList.contains('is-mixing') === false, 'bouton global de playlist redevient neutre après le mix');
  ok(openBtn.title === 'header.playlistOpenTitle', 'tooltip du bouton global revient à « ouvrir la playlist »');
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
  const playButton = first.querySelector('.queue-play');
  ok(playButton && playButton.textContent === '▶', 'triangle play seul sur chaque ligne');
  ok(playButton.getAttribute('aria-label') === 'tooltips.playlist.playEntryAria', 'bouton play accessible sans texte visible');
  playButton.click();
  await waitFor(() => playedItems.length === 1, 'clic play transmis à l’application');
  ok(playedItems[0].title === 'Alpha' && win.QueuePanel.count() === 3,
    'la piste joue via callback et reste dans la playlist');

  // --- Inclusion dans la lecture : case à cocher ------------------------
  const boxes = win.document.querySelectorAll('.queue-include');
  ok(boxes.length === 3, 'une case à cocher par ligne');
  ok(boxes[0].checked && boxes[1].checked && boxes[2].checked, 'cases cochées par défaut');
  ok(boxes[0].getAttribute('title') === 'tooltips.playlist.includeEntry', 'case accessible (libellé i18n)');
  ok(boxes[0].getAttribute('aria-label') === 'tooltips.playlist.includeEntryAria', 'case nommée pour les lecteurs d’écran');

  boxes[1].click(); // décoche
  await waitFor(() => calls.patch.length === 1, 'décochage enregistré côté serveur');
  ok(calls.patch[0].index === 1 && calls.patch[0].included === false, 'PATCH /api/queue/1 {included:false}');
  ok(rows[1].classList.contains('is-excluded'), 'la ligne décochée est atténuée');
  ok(win.document.querySelectorAll('.queue-row').length === 3, 'la ligne décochée reste dans la playlist');

  boxes[1].click(); // recoche
  await waitFor(() => calls.patch.length === 2, 'recochage enregistré');
  ok(calls.patch[1].included === true && !rows[1].classList.contains('is-excluded'),
    'recochage : la ligne retrouve son aspect');

  // Une tête de playlist décochée n'est pas proposée à la lecture.
  boxes[0].click();
  await waitFor(() => calls.patch.length === 3, 'décochage de la tête enregistré');
  ok(win.QueuePanel.top() && win.QueuePanel.top().title === 'Beta', 'top() saute les entrées décochées');
  boxes[0].click();
  await waitFor(() => calls.patch.length === 4, 'tête recochée');

  // Tout décoché : le bouton du mix est inactif, puis réactivé.
  const patchesBeforeAll = calls.patch.length;
  [...win.document.querySelectorAll('.queue-include')].forEach((box) => { if (box.checked) box.click(); });
  await waitFor(() => calls.patch.length === patchesBeforeAll + 3, 'les trois décochages sont enregistrés');
  ok(mixToggle.disabled === true, '▶ Lancer le mix désactivé quand aucun morceau n’est coché');
  ok(win.QueuePanel.top() === null, 'aucune tête de playlist quand tout est décoché');
  [...win.document.querySelectorAll('.queue-include')].forEach((box) => { if (!box.checked) box.click(); });
  await waitFor(() => mixToggle.disabled === false, 'bouton du mix réactivé après recochage');
  await waitFor(() => calls.patch.length === patchesBeforeAll + 6, 'recochages enregistrés');

  // --- Bornes réécrites par le mix (cueFit) ----------------------------
  {
    const patchesBefore = calls.patch.length;
    const cueCell = first.querySelector('.queue-cue');
    ok(cueCell.textContent === '0:42 → 2:30', 'colonne cue : début → fin');
    ok(cueCell.getAttribute('title') === 'tooltips.playlist.cueRange', 'infobulle d’extrait borné');

    await win.QueuePanel.setCues(0, { cueAt: 45.5, cueEndAt: 148, cueFit: true });
    ok(calls.patch.length === patchesBefore + 1, 'setCues écrit une seule fois');
    const sent = calls.patch[calls.patch.length - 1];
    ok(sent.index === 0 && sent.cueAt === 45.5 && sent.cueEndAt === 148 && sent.cueFit === true,
      'PATCH /api/queue/0 avec les bornes calculées et le drapeau');
    const repainted = win.document.querySelector('.queue-row[data-position="0"] .queue-cue');
    ok(repainted.textContent === '0:45 → 2:28', 'la cellule cue est repeinte sans reconstruire la liste');
    ok(repainted.getAttribute('title') === 'tooltips.playlist.cueFit', 'une entrée ajustée le dit dans son infobulle');
    ok(win.document.querySelectorAll('.queue-row').length === 3, 'aucune ligne ajoutée ni perdue');

    // Le drapeau voyage avec la playlist exportée puis réimportée.
    const exported = win.QueuePanel.serialize();
    const exportedRow = exported.items.find((item) => item.id === 'vid00000000');
    ok(exportedRow && exportedRow.cueFit === true && exportedRow.cueAt === 45.5,
      'export JSON : bornes et drapeau cueFit');
    const withoutFit = exported.items.find((item) => item.id === 'vid00000002');
    ok(withoutFit && withoutFit.cueFit === false, 'export JSON : cueFit faux par défaut');

    // Un échec serveur remet la cellule dans son état précédent.
    const restoreFetch = win.LocalAPI.fetch;
    win.LocalAPI.fetch = () => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
    const failed = await win.QueuePanel.setCues(0, { cueAt: 10, cueEndAt: 0, cueFit: true });
    win.LocalAPI.fetch = restoreFetch;
    ok(failed === false, 'échec d’écriture signalé');
    const afterFail = win.document.querySelector('.queue-row[data-position="0"] .queue-cue');
    ok(afterFail.textContent === '0:45 → 2:28', 'bornes locales restaurées après échec');
  }

  // --- Morceau chargé sur une voie : ligne surlignée --------------------
  win.DeckRuntime.set('A', { key: win.DeckRuntime.keyOf({ src: 'yt', id: 'vid00000000' }) });
  ok(first.classList.contains('is-mixing'), 'la ligne chargée sur une voie est surlignée');
  win.DeckRuntime.set('B', { key: win.DeckRuntime.keyOf({ src: 'sc', id: 'vid00000002' }) });
  ok(rows[2].classList.contains('is-mixing') && rows[1].classList.contains('is-mixing') === false,
    'chaque voie surligne sa propre ligne');
  win.DeckRuntime.set('A', { key: '' });
  win.DeckRuntime.set('B', { key: '' });
  ok(!first.classList.contains('is-mixing') && !rows[2].classList.contains('is-mixing'),
    'surlignage retiré quand la voie est vidée');

  // --- Bouton « >> » : passer au morceau suivant -----------------------
  {
    const nextBtn = win.document.getElementById('queue-next');
    ok(nextBtn !== null, 'bouton « >> » présent dans l’en-tête');
    ok(nextBtn.previousElementSibling === win.document.getElementById('queue-totals'),
      '« >> » placé juste à droite du nombre de pistes');
    ok(nextBtn.textContent.trim() === '>>', 'icône seule « >> », aucun libellé');
    ok(nextBtn.disabled === false, '« >> » actif quand une suite existe');

    // Aucune lecture en cours : le bouton démarre sur la première entrée cochée.
    const before = playedItems.length;
    nextBtn.click();
    await waitFor(() => playedItems.length === before + 1, 'clic « >> » transmet une entrée');
    ok(playedItems[playedItems.length - 1].title === 'Alpha', '« >> » sans lecture : première entrée');

    // La voie A porte Alpha : le suivant est Beta.
    win.DeckRuntime.set('A', { key: win.DeckRuntime.keyOf({ src: 'yt', id: 'vid00000000' }) });
    nextBtn.click();
    await waitFor(() => playedItems.length === before + 2, 'le suivant suit la piste chargée');
    ok(playedItems[playedItems.length - 1].title === 'Beta', '« >> » joue l’entrée suivante');

    // Mix en cours : c'est la tête du mix qui commande, pas la voie.
    currentMixStatus = { running: true, index: 1, position: 1, total: 3, deck: 'A', title: 'Beta' };
    onMixChange();
    nextBtn.click();
    await waitFor(() => playedItems.length === before + 3, 'le suivant suit la tête du mix');
    ok(playedItems[playedItems.length - 1].title === 'Gamma', '« >> » suit la position du mix');

    // Dernière entrée du mix : plus rien après, le bouton s'éteint.
    currentMixStatus = { running: true, index: 2, position: 2, total: 3, deck: 'B', title: 'Gamma' };
    onMixChange();
    ok(nextBtn.disabled === true, '« >> » inactif sur la dernière entrée');
    currentMixStatus = { running: false };
    onMixChange();
    win.DeckRuntime.set('A', { key: '' });
    win.DeckRuntime.set('B', { key: '' });

    // Entrée à venir : celle que le bandeau Playlist des decks annonce.
    ok(win.QueuePanel.upcoming() && win.QueuePanel.upcoming().title === 'Alpha',
      'upcoming() : première entrée cochée quand rien ne joue');
    win.DeckRuntime.set('A', { key: win.DeckRuntime.keyOf({ src: 'yt', id: 'vid00000000' }) });
    ok(win.QueuePanel.upcoming() && win.QueuePanel.upcoming().title === 'Beta',
      'upcoming() : la piste qui suit celle chargée sur la voie A');
    const noticesBefore = countNotices;
    win.DeckRuntime.set('A', { key: win.DeckRuntime.keyOf({ src: 'sc', id: 'vid00000002' }) });
    ok(countNotices > noticesBefore, 'un changement de morceau notifie le bandeau des decks');
    ok(win.QueuePanel.upcoming() === null, 'upcoming() : plus rien après la dernière entrée');
    win.DeckRuntime.set('A', { key: win.DeckRuntime.keyOf({ src: 'yt', id: 'horsPlaylist' }) });
    ok(win.QueuePanel.upcoming() && win.QueuePanel.upcoming().title === 'Alpha',
      'upcoming() : piste étrangère à la liste → première entrée cochée');

    // La fenêtre playlist suit le morceau en cours : sa ligne est amenée à l'écran.
    const scrolled = [];
    win.Element.prototype.scrollIntoView = function () { scrolled.push(this.dataset.position); };
    win.DeckRuntime.set('A', { key: win.DeckRuntime.keyOf({ src: 'yt', id: 'vid00000001' }) });
    ok(scrolled.length === 1 && scrolled[0] === '1', 'la ligne du morceau en cours est amenée à l’écran');
    win.DeckRuntime.set('A', { key: win.DeckRuntime.keyOf({ src: 'yt', id: 'vid00000001' }) });
    ok(scrolled.length === 1, 'même morceau : la liste n’est pas replacée');
    win.DeckRuntime.set('A', { key: win.DeckRuntime.keyOf({ src: 'yt', id: 'vid00000000' }) });
    ok(scrolled.length === 2 && scrolled[1] === '0', 'nouveau morceau : la liste le rejoint');
    delete win.Element.prototype.scrollIntoView;
    win.DeckRuntime.set('A', { key: '' });
    win.DeckRuntime.set('B', { key: '' });
  }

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

  // --- invalidate() : lignes reconstruites (fichier réécrit) --------------
  {
    const staleRow = win.document.querySelectorAll('.queue-row')[1];
    await win.QueuePanel.invalidate();
    await waitFor(() => win.document.querySelectorAll('.queue-row')[1] !== staleRow,
      'invalidate() reconstruit les lignes même à données identiques');
    ok(win.document.querySelectorAll('.queue-row').length === 2, 'même nombre de lignes après reconstruction');
  }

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
      { src: 'local', path: 'faso/MELKIOR...WEND SAN SAKE.mp3', title: 'MELKIOR...WEND SAN SAKE' },
      { src: 'local', path: '../evade.mp3' },
    ],
  }));
  ok(calls.post.length === postsLocal + 1, 'import local → un POST');
  const localPosted = calls.post[calls.post.length - 1].body.items;
  ok(localPosted.length === 2, 'chemin remontant refusé, points dans le nom conservés');
  ok(localPosted[0].id === 'Sub/01 - Intro.mp3' && localPosted[0].path === 'Sub/01 - Intro.mp3',
    'identité locale = chemin relatif');
  ok(localPosted[1].path === 'faso/MELKIOR...WEND SAN SAKE.mp3', 'nom avec points consécutifs importé');
  win.QueuePanel.open();
  await waitFor(() => win.document.querySelectorAll('.queue-row').length === 6, 'ligne locale rendue');
  const localRow = [...win.document.querySelectorAll('.queue-row')]
    .find((row) => row.querySelector('.queue-status').textContent === 'Dossier');
  ok(!!localRow, 'badge Dossier sur une entrée locale');
  ok(localRow.querySelector('.queue-artist').textContent === '01 - Intro.mp3',
    'la ligne locale affiche le nom du fichier, pas le chemin relatif');
  ok(localRow.querySelector('.queue-artist').textContent.indexOf('Sub/') === -1,
    'aucun segment de dossier dans la seconde ligne de la playlist');
  win.QueuePanel.close();

  // --- Vider une playlist serveur avant le mode local ---------------------
  const serverClearsBefore = calls.clear || 0;
  const serverCountBefore = entries.length;
  ok((await win.QueuePanel.clearAll()) === true, 'clearAll serveur réussit');
  ok((calls.clear || 0) === serverClearsBefore + 1, 'clearAll serveur envoie DELETE');
  ok(serverCountBefore > 0 && entries.length === 0, 'playlist serveur vidée');

  // --- Create playlist : reprompt à chaque clic puis reconstruit depuis le dossier ---
  const folderState = { picks: 0, scans: 0, metadataReads: 0, playlistReads: 0, playlistWrites: [], alerts: [] };
  const fakeAudioFile = (name) => ({ name, slice() { folderState.metadataReads++; throw new Error('unexpected tag read'); } });
  const folderLib = {
    hasDirectory: () => true,
    folderLabel: () => 'Set',
    pick: () => { folderState.picks += 1; return Promise.resolve({ name: 'Set' }); },
    readPlaylist: () => {
      folderState.playlistReads += 1;
      return Promise.resolve(JSON.stringify({
        format: 'ytwm-playlist', version: 2,
        items: [{ id: 'Saved/01.mp3', src: 'local', path: 'Saved/01.mp3', title: 'Stale playlist entry' }],
      }));
    },
    writePlaylist: (text) => { folderState.playlistWrites.push(JSON.parse(text)); return Promise.resolve(true); },
    scan: () => {
      folderState.scans += 1;
      return Promise.resolve([
        { path: '01.mp3', name: '01.mp3', size: 100, file: fakeAudioFile('01.mp3') },
        { path: 'CD2/02.mp3', name: '02.mp3', size: 200, file: fakeAudioFile('02.mp3') },
      ]);
    },
  };
  win.FolderLibrary = folderLib;
  // Les avis passent par une ligne de statut (#queue-notice), plus par une
  // alerte bloquante : l'historique est alimenté par un observateur du DOM, et
  // toute alerte déclenchée serait un échec.
  let blockingAlerts = 0;
  win.alert = () => { blockingAlerts += 1; };
  const noticeNode = win.document.getElementById('queue-notice');
  new win.MutationObserver(() => {
    const text = noticeNode.textContent;
    // Un avis = une entrée, même si le texte répète le précédent (deux dossiers
    // enchaînés) ; la disparition de l'avis laisse le texte vide, ignoré.
    if (text) folderState.alerts.push(text);
  }).observe(noticeNode, { childList: true, characterData: true, subtree: true });
  const folderPosts = calls.post.length;
  const clearsBeforeScan = calls.clear || 0;
  win.QueuePanel.open();
  const createFolderButton = win.document.getElementById('queue-folder-json');
  createFolderButton.click();
  ok(createFolderButton.disabled && createFolderButton.getAttribute('aria-busy') === 'true',
    'bouton protégé contre un double lancement pendant le scan');
  await waitFor(() => calls.post.length === folderPosts + 1
    && folderState.playlistWrites.length === 1 && !createFolderButton.disabled,
    'dossier scanné, playlist.json réécrit puis synchronisé');
  ok(!createFolderButton.disabled && !createFolderButton.hasAttribute('aria-busy'),
    'bouton réactivé pour la demande suivante');
  const scannedFolderItems = win.QueuePanel.items();
  const scannedFolderPost = calls.post[calls.post.length - 1];
  ok(scannedFolderItems.map((item) => item.path).join('|') === '01.mp3|CD2/02.mp3'
    && scannedFolderPost.body.items.map((item) => item.path).join('|') === '01.mp3|CD2/02.mp3',
    'le scan réel remplace le contenu obsolète du playlist.json');
  ok((calls.clear || 0) === clearsBeforeScan + 1 && entries.length === 2
    && entries.every((item) => item.src === 'local'), 'playlist serveur remplacée depuis le scan');
  ok(calls.itemsAtClear[calls.itemsAtClear.length - 1].join('|') === '01.mp3|CD2/02.mp3',
    'DELETE serveur envoyé seulement après construction locale');
  ok(folderState.playlistReads === 0
    && folderState.playlistWrites[0].items.map((item) => item.path).join('|') === '01.mp3|CD2/02.mp3',
    'playlist.json existant jamais relu et réécrit depuis le contenu audio');
  ok(folderState.scans === 1 && folderState.picks === 1, 'premier appui ouvre le picker puis scanne');
  ok(folderState.metadataReads === 0, 'scan ne lit pas les tags ID3 avant affichage');
  ok(folderState.alerts[0] === 'playlist.folderTracksReplaced', 'remplacement par scan indiqué à l’utilisateur');
  ok(blockingAlerts === 0 && !noticeNode.hidden && noticeNode.getAttribute('role') === 'status',
    'l’avis est une ligne de statut dans la popup, jamais une alerte bloquante');
  noticeNode.click();
  ok(noticeNode.hidden && noticeNode.textContent === '', 'un clic referme l’avis sans rien bloquer');

  const scanPosts = calls.post.length;
  const clearsBeforeSecondScan = calls.clear || 0;
  win.document.getElementById('queue-folder-json').click();
  await waitFor(() => calls.post.length === scanPosts + 1 && folderState.playlistWrites.length === 2,
    'le dossier rescanné est resynchronisé');
  ok(folderState.scans === 2 && folderState.picks === 2 && folderState.playlistReads === 0,
    'le deuxième appui rouvre le picker et relit le dossier malgré playlist.json');
  ok((calls.clear || 0) === clearsBeforeSecondScan + 1,
    'le second scan remplace aussi le contenu serveur');
  const localDoc = win.QueuePanel.serialize();
  ok(localDoc.items.map((item) => item.path).join('|') === '01.mp3|CD2/02.mp3',
    'Save JSON sérialise le contenu courant du dossier');

  folderLib.scan = () => {
    folderState.scans++;
    return Promise.resolve(Array.from({ length: 1800 }, (_, index) => {
      const name = 'Track-' + String(index).padStart(4, '0') + '.mp3';
      return { path: 'Album/' + name, name, size: 100, file: fakeAudioFile(name) };
    }));
  };
  const largePostsStart = calls.post.length;
  const largeClearsStart = calls.clear || 0;
  win.document.getElementById('queue-folder-json').click();
  await waitFor(() => calls.post.length >= largePostsStart + 2 && entries.length === 1800,
    'grand dossier synchronisé en plusieurs requêtes');
  const largeBatches = calls.post.slice(largePostsStart);
  const largeRows = largeBatches.flatMap((post) => post.body.items);
  ok(largeBatches.length > 1 && largeBatches.every((post) => post.bytes < 256 * 1024),
    'lots sous la limite HTTP');
  ok(largeRows.length === 1800 && largeRows[0].path === 'Album/Track-0000.mp3'
    && largeRows[1799].path === 'Album/Track-1799.mp3', 'tous les morceaux du grand dossier gardent leur ordre');
  ok((calls.clear || 0) === largeClearsStart + 1 && folderState.picks === 3
    && folderState.alerts[2] === 'playlist.folderTracksReplaced',
    'playlist du grand dossier remplacée et confirmée');
  ok(folderState.metadataReads === 0, 'même grand dossier synchronisé sans lecture ID3 lente');

  // A folder emptied since the previous scan clears both playlists, even when
  // an old playlist.json would still list tracks.
  folderLib.readPlaylist = () => Promise.resolve(JSON.stringify({
    format: 'ytwm-playlist', version: 2,
    items: [{ id: 'Stale.mp3', src: 'local', path: 'Stale.mp3' }],
  }));
  folderLib.scan = () => Promise.resolve([]);
  const emptyClears = calls.clear || 0;
  const emptyWrites = folderState.playlistWrites.length;
  const emptyAlerts = folderState.alerts.length;
  win.document.getElementById('queue-folder-json').click();
  await waitFor(() => (calls.clear || 0) === emptyClears + 1
    && folderState.playlistWrites.length === emptyWrites + 1,
    'dossier vide efface la playlist.json et la playlist active');
  ok(win.QueuePanel.count() === 0 && entries.length === 0
    && folderState.playlistWrites[emptyWrites].items.length === 0,
    'le contenu actuel vide remplace aussi playlist.json obsolète');
  ok(folderState.picks === 4 && folderState.alerts[emptyAlerts] === 'playlist.folderNoAudio',
    'le picker se rouvre encore pour un dossier désormais vide');

  // --- Lecture serveur indisponible après POST : garder la liste locale ----
  win.QueuePanel.close();
  folderLib.readPlaylist = () => Promise.resolve(null);
  folderLib.scan = () => Promise.resolve([
    { path: 'Retry/01.mp3', name: '01.mp3', size: 100, file: { name: '01.mp3' } },
    { path: 'Retry/02.mp3', name: '02.mp3', size: 200, file: { name: '02.mp3' } },
  ]);
  const readbackAlerts = folderState.alerts.length;
  calls.failReadbackAfterPost = true;
  win.document.getElementById('queue-folder-json').click();
  await waitFor(() => folderState.alerts.length === readbackAlerts + 1, 'échec du readback indiqué');
  ok(folderState.alerts[readbackAlerts] === 'playlist.folderServerFailed', 'readback en échec n’annonce pas de succès');
  ok(win.QueuePanel.items().map((item) => item.path).join('|') === 'Retry/01.mp3|Retry/02.mp3',
    'la playlist construite reste visible/localement disponible malgré le GET de vérification en échec');

  const postsInvalid = calls.post.length;
  const res = await win.QueuePanel.importJson('{ pas du json');
  ok(res === null && calls.post.length === postsInvalid, 'JSON illisible ignoré sans requête');

  // --- Vider : action de suppression de la playlist serveur -----------------
  folderLib.readPlaylist = () => Promise.resolve(null);
  folderLib.scan = () => Promise.resolve([
    { path: 'Delta.mp3', name: 'Delta.mp3', size: 100, file: { name: 'Delta.mp3' } },
    { path: 'Epsilon.mp3', name: 'Epsilon.mp3', size: 200, file: { name: 'Epsilon.mp3' } },
  ]);
  const postsBeforeClear = calls.post.length;
  win.document.getElementById('queue-folder-json').click();
  await waitFor(() => calls.post.length === postsBeforeClear + 1, 'deux entrées synchronisées avant Vider');
  const clearBtn = win.document.getElementById('queue-clear');
  ok(!!clearBtn, 'bouton Vider présent dans la fenêtre playlist');
  ok(clearBtn.textContent.indexOf('Vider') !== -1, 'libellé Vider en français');
  ok(clearBtn.previousElementSibling && clearBtn.previousElementSibling.id === 'queue-load-json',
    'Vider placé juste à droite de Charger');
  const clearsBefore = calls.clear || 0;
  ok((await win.QueuePanel.clearAll()) === true, 'clearAll serveur réussit');
  ok((calls.clear || 0) === clearsBefore + 1 && entries.length === 0, 'Vider efface aussi la playlist serveur');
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
  const offlinePosts = calls.post.length;
  const offlineClears = calls.clear || 0;
  folderLib.scan = () => Promise.resolve([
    { path: '01.mp3', name: '01.mp3', size: 100, file: { name: '01.mp3' } },
    { path: 'CD2/02.mp3', name: '02.mp3', size: 200, file: { name: '02.mp3' } },
  ]);
  win.document.getElementById('queue-folder-json').click();
  await waitFor(() => win.QueuePanel.count() === 2 && folderState.alerts[folderState.alerts.length - 1] === 'playlist.folderServerFailed',
    'playlist locale conservée si la synchronisation serveur échoue');
  ok(calls.post.length === offlinePosts && (calls.clear || 0) === offlineClears && entries.length === 0,
    'aucune modification serveur quand il est indisponible');
  const offlineDownloads = downloads.length;
  ok(win.QueuePanel.saveJson() === true && downloads.length === offlineDownloads + 1,
    'playlist locale exportable même si le serveur est indisponible');
  win.QueuePanel.close();

  // Seed exclusions from the previous list; a fresh folder creation must not inherit them.
  win.QueuePanel.open();
  await tick();
  win.document.querySelectorAll('.queue-include').forEach((box) => { if (box.checked) box.click(); });
  await waitFor(() => win.QueuePanel.items().length === 2
    && win.QueuePanel.items().every((item) => item.included === false),
    'la file précédente contient des pistes décochées avant le nouveau scan');
  win.QueuePanel.close();

  // The Android embedded server intentionally has no queue persistence route.
  // A SAF playlist remains usable in the WebView and still updates playlist.json.
  win.LocalAPI = { available: () => true, fetch: win.fetch };
  win.ReactNativeWebView = { postMessage() {} };
  const mobilePosts = calls.post.length;
  const mobileClears = calls.clear || 0;
  const mobileWrites = folderState.playlistWrites.length;
  const mobileAlerts = folderState.alerts.length;
  win.document.getElementById('queue-folder-json').click();
  await waitFor(() => folderState.playlistWrites.length === mobileWrites + 1
    && folderState.alerts.length === mobileAlerts + 1,
    'playlist mobile conservée localement sans route de file serveur');
  ok(win.QueuePanel.count() === 2 && folderState.playlistWrites[mobileWrites].items.length === 2,
    'le mode mobile garde les pistes SAF et met à jour playlist.json');
  ok(win.QueuePanel.items().every((item) => item.included === true)
    && folderState.playlistWrites[mobileWrites].items.every((item) => item.included === true),
    'la création mobile recoche toutes les pistes dans la file et playlist.json');
  win.QueuePanel.open();
  await tick();
  ok([...win.document.querySelectorAll('.queue-include')].length === 2
    && [...win.document.querySelectorAll('.queue-include')].every((box) => box.checked),
    'toutes les cases sont visibles cochées après le scan SAF');
  win.QueuePanel.close();
  ok(calls.post.length === mobilePosts && (calls.clear || 0) === mobileClears
    && folderState.alerts[mobileAlerts] === 'playlist.folderTracksReplaced',
    'le mode mobile ne signale plus à tort un échec de synchronisation de file');
  delete win.ReactNativeWebView;
  win.QueuePanel.close();

  dom.window.close();

  // --- Aucun verrou : un nouveau clic remplace la piste en cours ----------
  // Le playing n'est plus attendu (waitForPlayerPlaying supprimé) : les
  // boutons restent cliquables pendant un chargement, et le second clic
  // remplace la sélection. Un échec est signalé par le bandeau de la voie.
  const lockDom = makeDom();
  const lockWin = lockDom.win;
  let playCalls = 0;
  const finishPlay = [];
  lockWin.LocalAPI = {
    available: () => true,
    fetch: () => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({
        count: 2,
        totals: { durationSec: 400 },
        items: [makeEntry(0), makeEntry(1)],
      }),
    }),
  };
  lockWin.I18n = {
    t: (key) => key,
    bindText(node, key) { node.textContent = key; },
    bindAttribute(node, attr, key) { node.setAttribute(attr, key); },
  };
  lockWin.PlaylistMix = { init() {}, status() { return { running: false }; }, isRunning() { return false; } };
  lockWin.QueuePanel.init({
    onPlayItem() {
      playCalls += 1;
      return new Promise((resolve) => { finishPlay.push(resolve); });
    },
  });
  lockWin.QueuePanel.open();
  await waitFor(() => lockWin.document.querySelectorAll('.queue-play').length === 2, 'fixture isolé prêt');
  const lockButtons = lockWin.document.querySelectorAll('.queue-play');
  lockButtons[0].click();
  await waitFor(() => playCalls === 1, 'première piste demandée');
  ok([...lockWin.document.querySelectorAll('.queue-play')].every((button) => !button.disabled),
    'les lignes restent cliquables pendant le chargement');
  lockButtons[1].click();
  await waitFor(() => playCalls === 2, 'un second clic remplace la piste en cours de chargement');
  ok(!lockButtons[1].hasAttribute('aria-busy'), 'aucun état occupé posé sur la ligne cliquée');
  finishPlay.forEach((resolve) => resolve(true));
  lockWin.QueuePanel.close();
  lockDom.dom.window.close();

  // --- Recherche : filtre d'affichage uniquement -------------------------
  // Titre, artiste, nom de fichier, chemin relatif et identifiant sont
  // cherchés ; la casse et les accents sont ignorés ; les termes se cumulent.
  const searchDom = makeDom();
  const sWin = searchDom.win;
  const searchItems = [
    makeEntry(0, { id: 'ABCdef12345', title: 'Été Salif Keita', uploader: 'Salif' }),
    makeEntry(1, { src: 'sc', id: '123456789', title: 'Beta', uploader: 'Chaîne B' }),
    makeEntry(2, { src: 'local', id: 'Album/01 - MELKIOR...WEND SAN SAKE.mp3',
      path: 'Album/01 - MELKIOR...WEND SAN SAKE.mp3', title: 'MELKIOR...WEND SAN SAKE', uploader: '' }),
    makeEntry(3, { id: 'ZZZZZZZZZZZ', title: 'Alpha Jazz', uploader: 'Jazz Band' }),
  ];
  let searchDeletes = [];
  sWin.LocalAPI = {
    available: () => true,
    fetch: (url, options) => {
      const method = (options && options.method) || 'GET';
      if (method === 'DELETE') {
        searchDeletes.push(Number(String(url).split('/').pop()));
        searchItems.splice(searchDeletes[searchDeletes.length - 1], 1);
        searchItems.forEach((entry, i) => { entry.index = i; });
      }
      const snapshot = searchItems.map((entry) => Object.assign({}, entry));
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          count: snapshot.length,
          totals: { durationSec: snapshot.reduce((sum, e) => sum + e.duration, 0) },
          items: snapshot,
        }),
      });
    },
  };
  sWin.I18n = {
    t: (key) => key,
    bindText(node, key) { node.textContent = key; },
    bindAttribute(node, attr, key) { node.setAttribute(attr, key); },
  };
  sWin.PlaylistMix = { init() {}, status() { return { running: false }; }, isRunning() { return false; } };
  const identifiedItems = [];
  sWin.IdentifySong = { identifyTrack(item) { identifiedItems.push(item); } };
  const searchPlayed = [];
  sWin.QueuePanel.init({ onPlayItem(item) { searchPlayed.push(item); return Promise.resolve(true); } });
  sWin.QueuePanel.open();
  await waitFor(() => sWin.document.querySelectorAll('.queue-row').length === 4, 'fixture recherche prêt');
  const sRows = () => [...sWin.document.querySelectorAll('.queue-row')];
  const visible = () => sRows().filter((row) => !row.hidden);
  const totals = () => sWin.document.getElementById('queue-totals').textContent;
  const searchInput = sWin.document.getElementById('queue-search-input');
  const searchClear = sWin.document.getElementById('queue-search-clear');
  const searchCount = sWin.document.getElementById('queue-search-count');

  ok(visible().length === 4 && totals().indexOf('4 morceaux') === 0, 'sans requête : tout est affiché');
  ok(searchCount.textContent === '4', 'compteur à droite du champ : total sans requête');
  ok(searchInput === sWin.document.getElementById('queue-search-input'), 'champ de recherche présent dans la popup');
  const infoButtons = sRows().map((row) => row.querySelector('.queue-info-btn'));
  ok(infoButtons.every(Boolean), 'un bouton ! info apparaît sur chaque piste, locale ou distante');
  ok(infoButtons[2].textContent === '!', 'le bouton de ligne est toujours ! info, jamais la loupe Identify');
  ok(sRows()[2].querySelector('.queue-artist').textContent === '01 - MELKIOR...WEND SAN SAKE.mp3',
    'nom du fichier seul sur la ligne locale, sans dossier');
  infoButtons[2].click();
  await waitFor(() => !sWin.document.getElementById('queue-info-modal').hidden, 'la fiche s’ouvre depuis la ligne locale');
  ok(sWin.document.getElementById('queue-info-subtitle').textContent
    .indexOf('Album/01 - MELKIOR...WEND SAN SAKE.mp3') !== -1,
    'le chemin relatif complet reste affiché dans la fenêtre information');
  sWin.document.getElementById('queue-info-identify').click();
  await waitFor(() => identifiedItems.length === 1, 'l’identification démarre depuis la fiche');
  ok(identifiedItems[0] && identifiedItems[0].path === 'Album/01 - MELKIOR...WEND SAN SAKE.mp3',
    'la fiche transmet le bon MP3 local au bouton Identifier');

  sWin.QueuePanel.setQuery('salif');
  ok(visible().length === 1 && visible()[0].querySelector('.queue-title').textContent === 'Été Salif Keita',
    'recherche par titre et artiste');
  ok(searchCount.textContent === '1 / 4', 'compteur à droite du champ « 1 / 4 » pendant un filtre');
  ok(totals().indexOf('4 morceaux') === 0, 'en-tête : total et durée inchangés par le filtre');
  ok(searchClear.hidden === false, 'bouton ✕ visible avec une requête');

  // Le filtre est un périmètre de lecture : tête de playlist et « morceau
  // suivant » (donc « >> », bandeaux des decks et « Lancer le mix ») restent
  // dans les lignes affichées.
  ok(sWin.QueuePanel.top() && sWin.QueuePanel.top().title === 'Été Salif Keita',
    'filtre : top() reste dans les lignes affichées');
  ok(sWin.QueuePanel.upcoming() && sWin.QueuePanel.upcoming().title === 'Été Salif Keita',
    'filtre : upcoming() reste dans les lignes affichées');
  sWin.QueuePanel.setQuery('beta');
  ok(sWin.QueuePanel.top() && sWin.QueuePanel.top().title === 'Beta',
    'filtre : la tête de playlist suit le filtre');
  sWin.QueuePanel.setQuery('salif jazz');
  ok(sWin.QueuePanel.top() === null && sWin.QueuePanel.upcoming() === null,
    'filtre sans résultat : aucune tête, rien à venir');
  sWin.QueuePanel.setQuery('');

  sWin.QueuePanel.setQuery('ETE');
  ok(visible().length === 1, 'recherche insensible à la casse et aux accents (requête sans accent)');
  sWin.QueuePanel.setQuery('été');
  ok(visible().length === 1, 'requête accentuée trouve le titre accentué');
  sWin.QueuePanel.setQuery('wend san sake.mp3');
  ok(visible().length === 1 && visible()[0].querySelector('.queue-title').textContent.indexOf('MELKIOR') === 0,
    'recherche par nom de fichier avec extension');
  sWin.QueuePanel.setQuery('album/01');
  ok(visible().length === 1, 'recherche par chemin relatif');
  sWin.QueuePanel.setQuery('zzzzzzzzzzz');
  ok(visible().length === 1, 'recherche par ID YouTube');
  sWin.QueuePanel.setQuery('123456789');
  ok(visible().length === 1 && visible()[0].querySelector('.queue-title').textContent === 'Beta',
    'recherche par ID SoundCloud');
  sWin.QueuePanel.setQuery('salif jazz');
  ok(visible().length === 0 && searchCount.textContent === '0 / 4', 'termes cumulés (ET) : aucun résultat');
  ok(sWin.document.getElementById('queue-body').textContent.trim().indexOf('Aucun') === -1,
    'aucun texte d’erreur quand rien ne correspond');
  ok(sWin.QueuePanel.count() === 4, 'le filtre ne change pas le compte de la playlist');

  // ▶ et 🗑 sur une ligne filtrée gardent l'index réel de la playlist.
  sWin.QueuePanel.setQuery('alpha');
  ok(visible().length === 1, 'filtre avant action sur une ligne');
  visible()[0].querySelector('.queue-play').click();
  await waitFor(() => searchPlayed.length === 1, 'lecture depuis une ligne filtrée');
  ok(searchPlayed[0].title === 'Alpha Jazz', '▶ charge bien l’entrée filtrée');
  visible()[0].querySelector('.queue-del').click();
  await waitFor(() => searchDeletes.length === 1, 'suppression depuis une ligne filtrée');
  ok(searchDeletes[0] === 3, '🗑 supprime l’index réel (3), pas la position filtrée');

  // Le rafraîchissement périodique réapplique le filtre sans vider le champ.
  sWin.QueuePanel.setQuery('salif');
  searchInput.value = 'salif';
  await sWin.QueuePanel.refresh();
  // Le filtre actif ne construit que les correspondances (rendu par tranches).
  await waitFor(() => sRows().length === 1, 'relecture après suppression');
  ok(visible().length === 1 && searchInput.value === 'salif', 'filtre et saisie conservés après relecture');

  searchInput.dispatchEvent(new sWin.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  ok(visible().length === 3 && sWin.document.getElementById('queue-modal').hidden === false,
    'Échap dans le champ efface la requête sans fermer la popup');
  sWin.QueuePanel.setQuery('salif');
  searchClear.click();
  ok(visible().length === 3 && searchInput.value === '' && searchClear.hidden === true,
    '✕ efface la requête et masque le bouton');

  // Le filtre survit à la fermeture de la fenêtre : il revient à la réouverture.
  sWin.QueuePanel.setQuery('beta');
  ok(sWin.localStorage.getItem('ytwm.queueQuery.v1') === 'beta', 'le filtre en cours est mémorisé');
  sWin.QueuePanel.close();
  sWin.QueuePanel.open();
  await waitFor(() => sRows().length === 1, 'réouverture');
  ok(searchInput.value === 'beta' && visible().length === 1 && visible()[0].querySelector('.queue-title').textContent === 'Beta',
    'réouverture : le filtre et la liste filtrée reviennent');
  ok(sWin.document.getElementById('queue-search-clear').hidden === false, '✕ reste visible avec le filtre rétabli');

  // Effacer la requête est la seule façon de l'oublier.
  sWin.QueuePanel.setQuery('');
  ok(sWin.localStorage.getItem('ytwm.queueQuery.v1') === null, 'un champ vidé supprime la mémoire du filtre');
  sWin.QueuePanel.setQuery('salif');
  sWin.QueuePanel.close();
  sWin.QueuePanel.setQuery('');
  sWin.QueuePanel.open();
  await waitFor(() => sRows().length === 3, 'réouverture sans filtre');
  ok(searchInput.value === '' && visible().length === 3, 'sans mémoire : réouverture sur la liste complète');

  // Rechargement de la page : init() relit la valeur mémorisée avant tout rendu.
  sWin.localStorage.setItem('ytwm.queueQuery.v1', 'wend');
  sWin.QueuePanel.init();
  ok(searchInput.value === 'wend', 'init() restaure le filtre mémorisé dans le champ');
  ok(sWin.localStorage.getItem('ytwm.queueQuery.v1') === 'wend', 'le filtre mémorisé survit à une réinitialisation');
  sWin.QueuePanel.close();
  await tick();
  await tick();
  searchDom.dom.window.close();


  // --- Ressource fork macOS annoncé par un serveur antérieur -------------
  // Le filtre serveur (queue-store) écarte les « ._morceau.mp3 » ; une instance
  // lancée avant cette règle les annonce encore. La popup ne doit jamais les
  // afficher : ce sont des lignes impossibles à lire (« fichier introuvable »).
  {
    const adDom = makeDom();
    const aWin = adDom.win;
    const adEntries = [
      makeEntry(0, { src: 'local', id: '02 KOFFI.mp3', path: '02 KOFFI.mp3', title: 'Koffi' }),
      makeEntry(1, { src: 'local', id: '._02 KOFFI.mp3', path: '._02 KOFFI.mp3', title: '._02 KOFFI' }),
      makeEntry(2, { src: 'local', id: 'Sub/._piste.mp3', path: 'Sub/._piste.mp3', title: '._piste' }),
      makeEntry(3, { title: 'Distante' }),
    ];
    aWin.fetch = () => Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve({
        ok: true, count: adEntries.length, totals: { durationSec: 0 },
        items: adEntries.map((entry) => Object.assign({}, entry)),
      }),
    });
    aWin.LocalAPI = { available: () => true, fetch: aWin.fetch };
    aWin.I18n = win.I18n;
    aWin.PlaylistMix = win.PlaylistMix;
    aWin.QueuePanel.init();
    await tick();
    aWin.QueuePanel.open();
    await waitFor(() => aWin.document.querySelectorAll('.queue-row').length > 0, 'rendu avec AppleDouble');
    ok(aWin.document.querySelectorAll('.queue-row').length === 2,
      'les lignes AppleDouble ne sont jamais affichées (2 lignes sur 4 annoncées)');
    ok(aWin.QueuePanel.count() === 2, 'le compte affiché suit la liste nettoyée');
    ok(aWin.QueuePanel.items().every((item) => String(item.path || item.id).indexOf('._') !== 0
      && String(item.path || '').indexOf('/._') === -1),
    'aucune entrée AppleDouble dans la playlist chargée');
    aWin.QueuePanel.close();

    // Même filtre pour une playlist importée dans l'app Android.
    const aMobile = makeDom();
    const amWin = aMobile.win;
    amWin.ReactNativeWebView = { postMessage() {} };
    amWin.LocalAPI = { available: () => true, fetch: () => Promise.reject(new Error('hors ligne')) };
    amWin.PlaylistMix = { init() {}, status: () => ({ running: false }) };
    amWin.QueuePanel.init();
    await tick();
    await amWin.QueuePanel.importJson(JSON.stringify({ items: [
      { id: '._fork.mp3', src: 'local', path: '._fork.mp3', title: 'fork' },
      { id: 'vrai.mp3', src: 'local', path: 'vrai.mp3', title: 'vrai' },
    ] }));
    ok(amWin.QueuePanel.items().length === 1 && amWin.QueuePanel.items()[0].path === 'vrai.mp3',
      'un import JSON écarte les entrées AppleDouble');
  }


  // --- Vignettes des MP3 locaux : la pochette remplace la note ♪ ---------
  {
    const coverDom = makeDom();
    const cWin = coverDom.win;
    const asked = [];
    cWin.PlaylistCovers = {
      get(path) {
        asked.push(path);
        return Promise.resolve(path === 'avec-pochette.mp3' ? 'blob:pochette' : null);
      },
    };
    const coverEntries = [
      makeEntry(0, { src: 'local', id: 'avec-pochette.mp3', path: 'avec-pochette.mp3', title: 'Avec', uploader: '', thumbnailUrl: '' }),
      makeEntry(1, { src: 'local', id: 'sans-pochette.mp3', path: 'sans-pochette.mp3', title: 'Sans', uploader: '', thumbnailUrl: '' }),
      makeEntry(2, { title: 'Distante', thumbnailUrl: 'https://x/d.jpg' }),
    ];
    cWin.fetch = () => Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        ok: true,
        count: coverEntries.length,
        totals: { durationSec: 0 },
        items: coverEntries.map((entry) => Object.assign({}, entry)),
      }),
    });
    cWin.LocalAPI = { available: () => true, fetch: cWin.fetch };
    cWin.I18n = win.I18n;
    cWin.PlaylistMix = win.PlaylistMix;
    cWin.QueuePanel.init();
    await tick();
    cWin.QueuePanel.open();
    await waitFor(() => cWin.document.querySelectorAll('.queue-row').length === 3, 'rendu des entrées locales');
    const cRows = () => cWin.document.querySelectorAll('.queue-row');
    const withCover = cRows()[0];
    const withoutCover = cRows()[1];
    const remote = cRows()[2];
    await waitFor(() => withCover.querySelector('img.queue-thumb') !== null, 'pochette insérée');
    ok(withCover.querySelector('img.queue-thumb').getAttribute('src') === 'blob:pochette',
      'la pochette ID3 remplace la note pour un MP3 local');
    ok(withCover.querySelector('.queue-thumb-empty') === null, 'aucune note ♪ quand une pochette existe');
    ok(withoutCover.querySelector('.queue-thumb-empty') !== null, 'la note ♪ reste sans pochette dans le fichier');
    ok(withoutCover.querySelector('img.queue-thumb') === null, 'aucune image sans pochette');
    ok(remote.querySelector('img.queue-thumb').getAttribute('src') === 'https://x/d.jpg',
      'une entrée distante garde sa vignette');
    ok(asked.length === 2 && asked.indexOf('avec-pochette.mp3') !== -1, 'une seule demande par piste locale');
    cWin.QueuePanel.close();
    await tick();
    coverDom.dom.window.close();
  }

  // --- Dossier réassocié à l'ouverture : les pochettes locales arrivent sans
  // rechargement. Le handle du dossier ne survit pas à un reload : sans ce
  // rappel, toutes les lignes locales restaient sur ♪.
  {
    const reDom = makeDom();
    const rWin = reDom.win;
    const asked = [];
    let retried = 0;
    // `granted` seulement après le geste : au démarrage l'appel silencieux
    // échoue, comme quand Chrome redemande l'autorisation du dossier.
    rWin.FolderLibrary = {
      ensureAccess(options) {
        const allowPrompt = !(options && options.allowPrompt === false);
        asked.push(allowPrompt);
        return Promise.resolve(allowPrompt);
      },
    };
    rWin.PlaylistCovers = {
      retryMisses() { retried += 1; return 1; },
      get(path) { return Promise.resolve(asked.indexOf(true) !== -1 ? 'blob:' + path : null); },
    };
    const reEntries = [
      makeEntry(0, { src: 'local', id: 'p1.mp3', path: 'p1.mp3', title: 'Un', uploader: '', thumbnailUrl: '' }),
      makeEntry(1, { src: 'local', id: 'p2.mp3', path: 'p2.mp3', title: 'Deux', uploader: '', thumbnailUrl: '' }),
    ];
    rWin.fetch = () => Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve({
        ok: true, count: reEntries.length, totals: { durationSec: 0 },
        items: reEntries.map((entry) => Object.assign({}, entry)),
      }),
    });
    rWin.LocalAPI = { available: () => true, fetch: rWin.fetch };
    rWin.I18n = win.I18n;
    rWin.PlaylistMix = win.PlaylistMix;
    rWin.QueuePanel.init();
    await tick();
    rWin.QueuePanel.open();
    await waitFor(() => rWin.document.querySelectorAll('.queue-row').length === 2, 'rendu avant réassociation');
    ok(asked[0] === false, 'au démarrage, l’accès au dossier est repris sans invite');
    const rRows = () => rWin.document.querySelectorAll('.queue-row');
    await waitFor(() => rRows()[0].querySelector('img.queue-thumb') !== null,
      'pochette locale affichée après réassociation du dossier');
    ok(rRows()[0].querySelector('img.queue-thumb').getAttribute('src') === 'blob:p1.mp3',
      'la ligne relit sa pochette sans reconstruire la playlist');
    ok(rRows()[1].querySelector('img.queue-thumb') !== null, 'chaque ligne locale relit la sienne');
    ok(asked.indexOf(true) !== -1, 'l’ouverture de la playlist redemande le dossier (geste utilisateur)');
    ok(retried === 1, 'les verdicts « aucune pochette » sont oubliés après réassociation');
    ok(rWin.QueuePanel.items().length === 2, 'la playlist reste intacte');
    rWin.QueuePanel.close();
    await tick();
    reDom.dom.window.close();
  }

  // --- Vignette d'une entrée YouTube sans `thumbnailUrl` : déduite de l'id --
  {
    const ytDom = makeDom();
    const yWin = ytDom.win;
    const ytEntries = [
      makeEntry(0, { src: 'yt', id: 'AAAAAAAAAAA', title: 'YT nu', thumbnailUrl: '' }),
      makeEntry(1, { src: 'sc', id: '12345', url: 'https://soundcloud.com/x/y', title: 'SC nu', thumbnailUrl: 'https://i1.sndcdn.com/x.jpg' }),
    ];
    yWin.fetch = () => Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve({
        ok: true, count: ytEntries.length, totals: { durationSec: 0 },
        items: ytEntries.map((entry) => Object.assign({}, entry)),
      }),
    });
    yWin.LocalAPI = { available: () => true, fetch: yWin.fetch };
    yWin.I18n = win.I18n;
    yWin.PlaylistMix = win.PlaylistMix;
    yWin.QueuePanel.init();
    await tick();
    yWin.QueuePanel.open();
    await waitFor(() => yWin.document.querySelectorAll('.queue-row').length === 2, 'rendu YouTube/SoundCloud');
    const yRows = yWin.document.querySelectorAll('.queue-row');
    ok(yRows[0].querySelector('img.queue-thumb').getAttribute('src')
      === 'https://i.ytimg.com/vi/AAAAAAAAAAA/mqdefault.jpg',
    'une piste YouTube sans vignette prend la miniature de son id');
    ok(yRows[1].querySelector('img.queue-thumb').getAttribute('src') === 'https://i1.sndcdn.com/x.jpg',
      'une piste SoundCloud garde la vignette résolue');
    yWin.QueuePanel.close();
    await tick();
    ytDom.dom.window.close();
  }


  // --- Fiche du fichier : clic sur la vignette ou le titre ----------------
  // Trois chemins de lecture sont couverts : route `/api/audio-info` (MP3 en
  // cache), route absente (serveur embarqué Android) avec lecture par plage,
  // et MP3 local lu dans le dossier associé.
  {
    const infoDom = makeDom();
    const iWin = infoDom.win;
    iWin.eval(fs.readFileSync(path.join(ROOT, 'js/audio-info.js'), 'utf8'));
    // Une seule trame MPEG-1 Layer III (128 kbps, 44,1 kHz) : le parseur
    // partagé y lit format, débit, échantillonnage et canaux.
    const frame = Buffer.alloc(417);
    frame[0] = 0xFF; frame[1] = 0xFB; frame[2] = 0x90; frame[3] = 0x00;
    const frameBytes = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.length);
    const cachedPayload = {
      cached: true,
      source: 'youtube',
      fileName: 'cached-track.mp3',
      info: {
        container: 'MP3', codec: 'MPEG-1 Layer III', bitrate: 320, mode: 'CBR',
        sampleRate: 44100, channels: 2, bitDepth: null, duration: 245.6, size: 9830400,
        tags: {
          version: 'ID3v2.3', size: 8192, artwork: true, artworkMime: 'image/jpeg',
          artworkSize: 40000, title: 'Alpha', artist: 'Chaîne A', album: 'Setlist',
          date: '2024', genre: 'Soul', track: '1',
          comments: [{ frame: 'COMM', description: 'description', text: 'Description complète conservée dans le MP3' }],
          userText: [{ frame: 'TXXX', description: 'purl', text: 'https://youtube.com/watch?v=AAAAAAAAAAA' }],
          ytwm: { version: 2, id: 'AAAAAAAAAAA', views: 12345, uploadDate: '2024-06-01' },
        },
      },
    };
    const infoEntries = [
      makeEntry(0, { id: 'AAAAAAAAAAA', title: 'Alpha', uploader: 'Chaîne A', duration: 246, cueAt: 12, cueEndAt: 240 }),
      makeEntry(1, { id: 'BBBBBBBBBBB', title: 'Beta', uploader: 'Chaîne B' }),
      makeEntry(2, { id: 'CCCCCCCCCCC', title: 'Gamma', uploader: '', thumbnailUrl: '' }),
      makeEntry(3, { src: 'local', id: 'Album/Delta.mp3', path: 'Album/Delta.mp3', title: 'Delta', uploader: '', thumbnailUrl: '' }),
    ];
    const rangeRequests = [];
    const youtubeMeta = {
      id: 'AAAAAAAAAAA', title: 'Alpha from YouTube', uploader: 'Channel A', duration: 246,
      views: 98765, uploadDate: '2024-04-05', description: 'Description distante complète',
    };
    iWin.fetch = (url, options) => {
      const href = String(url);
      const method = (options && options.method) || 'GET';
      if (href.indexOf('/api/meta/') === 0) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(youtubeMeta) });
      }
      if (href.indexOf('/api/audio-info/') === 0) {
        const id = href.split('/')[3].split('?')[0];
        if (id === 'CCCCCCCCCCC') {
          // Serveur embarqué de l'application Android : route non implémentée.
          return Promise.resolve({ ok: false, status: 501, json: () => Promise.resolve({ error: 'not_implemented' }) });
        }
        if (id === 'AAAAAAAAAAA') {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(cachedPayload) });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ cached: false, source: 'youtube' }) });
      }
      if (href.indexOf('/api/download-ready/') === 0) return Promise.resolve({ ok: true, status: 200 });
      if (href.indexOf('/api/audio/') === 0) {
        rangeRequests.push({ url: href, range: options && options.headers && options.headers.Range, method });
        return Promise.resolve({
          ok: true,
          status: 206,
          headers: { get: (name) => (String(name).toLowerCase() === 'content-range' ? 'bytes 0-416/4170' : null) },
          arrayBuffer: () => Promise.resolve(frameBytes),
        });
      }
      const snapshot = infoEntries.map((entry) => Object.assign({}, entry));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ok: true, count: snapshot.length, totals: { durationSec: 0 }, items: snapshot }),
      });
    };
    iWin.LocalAPI = { available: () => true, fetch: iWin.fetch, getToken: () => Promise.resolve('jeton') };
    iWin.FolderLibrary = {
      resolve: () => Promise.resolve({
        size: 4170,
        slice: () => ({ arrayBuffer: () => Promise.resolve(frameBytes) }),
      }),
    };
    iWin.I18n = win.I18n;
    iWin.PlaylistMix = win.PlaylistMix;
    // Pochette locale : la fiche lit celle de la playlist, jamais une seconde fois.
    const coverAsked = [];
    iWin.PlaylistCovers = {
      get(path) {
        coverAsked.push(path);
        return Promise.resolve(path === 'Album/Delta.mp3' ? 'blob:delta-cover' : null);
      },
    };
    const infoIdentifyCalls = [];
    iWin.IdentifySong = { identifyTrack(item) { infoIdentifyCalls.push(item); } };
    iWin.QueuePanel.init();
    await tick();
    iWin.QueuePanel.open();
    await waitFor(() => iWin.document.querySelectorAll('.queue-row').length === 4, 'rendu avant la fiche');
    const iRows = () => iWin.document.querySelectorAll('.queue-row');
    const infoList = () => iWin.document.getElementById('queue-info-list');
    const infoMore = () => iWin.document.getElementById('queue-info-more');
    const infoArtwork = () => iWin.document.getElementById('queue-info-artwork');
    const infoSubtitle = () => iWin.document.getElementById('queue-info-subtitle');
    const infoDialog = () => iWin.document.getElementById('queue-info-modal');
    const infoOpen = () => !infoDialog().hidden;

    ok(!infoOpen(), 'la fiche reste fermée avant tout clic');
    iRows()[0].querySelector('.queue-title').click();
    ok(infoOpen(), 'le clic sur le titre ouvre la fiche');
    await waitFor(() => infoList().textContent.indexOf('MPEG-1 Layer III') !== -1, 'fiche technique du MP3 en cache');
    ok(infoSubtitle().textContent.indexOf('AAAAAAAAAAA') !== -1, 'sous-titre : source et identifiant');
    ok(infoList().textContent.indexOf('cached-track.mp3') !== -1, 'nom du fichier en cache affiché');
    ok(infoList().textContent.indexOf('320 kbps') !== -1, 'débit du fichier affiché');
    ok(infoList().textContent.indexOf('Setlist') !== -1, 'tags ID3 du fichier affichés');
    ok(infoList().textContent.indexOf('0:12 → 4:00') !== -1, 'extrait de l’entrée affiché');
    const durationLabels = [...infoList().querySelectorAll('dt')]
      .filter((node) => node.textContent === 'identify.infoDuration').length;
    ok(durationLabels === 1, 'une seule ligne « Durée » : celle du fichier');
    ok(infoList().textContent.includes('98765'), 'les vues récupérées depuis YouTube sont affichées');
    ok(infoMore().textContent.includes('Description complète conservée dans le MP3'), 'le commentaire ID3 du MP3 est affiché intégralement, sous les deux colonnes');
    ok(!infoMore().hidden, 'la colonne du bas est visible dès qu’un commentaire existe');
    ok(infoArtwork().hidden === false && infoArtwork().getAttribute('src') === 'https://x/0.jpg',
      'la vignette de la source occupe la colonne de droite du haut');
    ok(iWin.document.getElementById('queue-info-description-body').textContent === 'Description distante complète',
      'la fiche garde la description complète récupérée');
    iWin.document.getElementById('queue-info-identify').click();
    ok(infoIdentifyCalls.length === 1 && infoIdentifyCalls[0].src === 'yt' && infoIdentifyCalls[0].id === 'AAAAAAAAAAA',
      'le bouton Identify transmet la piste distante depuis la fiche');

    iWin.document.getElementById('queue-info-close').click();
    ok(!infoOpen(), 'la croix referme la fiche');
    // Même mécanisme que les autres popups : le fond ferme aussi.
    iRows()[0].querySelector('.queue-title').click();
    iWin.document.querySelector('#queue-info-modal .modal-backdrop').click();
    ok(!infoOpen(), 'le fond de la popup referme la fiche');
    // Échap ferme la fiche sans fermer la playlist.
    iRows()[0].querySelector('.queue-title').click();
    iWin.document.dispatchEvent(new iWin.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    ok(!infoOpen() && iWin.document.getElementById('queue-modal').hidden === false,
      'Échap ferme la fiche et laisse la playlist ouverte');

    // MP3 pas encore extrait : le popup le dit, sans lancer d'extraction.
    iRows()[1].querySelector('.queue-thumb-wrap').click();
    ok(infoOpen(), 'le clic sur la vignette ouvre la fiche');
    await waitFor(() => infoList().textContent.indexOf('deck.streamInfoNotCached') !== -1,
      'flux sans MP3 en cache : mention explicite');
    ok([...infoList().querySelectorAll('dt')].filter((node) => node.textContent === 'identify.infoDuration').length === 1,
      'sans fiche technique : la durée annoncée reste affichée');
    ok(rangeRequests.length === 0, 'aucune lecture de fichier sans MP3 en cache');

    // Route /api/audio-info absente (serveur Android) : en-tête lu par plage.
    iRows()[2].querySelector('.queue-title').click();
    await waitFor(() => infoList().textContent.indexOf('MPEG-1 Layer III') !== -1,
      'route absente : fiche lue par plage sur /api/audio');
    ok(rangeRequests.length === 1 && rangeRequests[0].range === 'bytes=0-262143',
      'une seule plage bornée demandée');
    ok(infoList().textContent.indexOf('CCCCCCCCCCC.mp3') !== -1, 'nom du MP3 en cache du serveur embarqué');

    // MP3 local : en-tête lu dans le dossier associé.
    iRows()[3].querySelector('.queue-thumb-wrap').click();
    await waitFor(() => infoList().textContent.indexOf('MPEG-1 Layer III') !== -1, 'fiche du MP3 local');
    ok(infoSubtitle().textContent.indexOf('playlist.infoSourceLocal') === 0
      && infoSubtitle().textContent.indexOf('Album/Delta.mp3') !== -1, 'sous-titre du fichier local');
    ok(infoList().textContent.indexOf('Delta.mp3') !== -1, 'nom du fichier local affiché');
    await waitFor(() => infoArtwork().getAttribute('src') === 'blob:delta-cover',
      'pochette du MP3 local affichée dans la fiche');
    ok(coverAsked.indexOf('Album/Delta.mp3') !== -1, 'la fiche réutilise la pochette déjà lue pour la playlist');

    iWin.QueuePanel.close();
    await tick();
    await tick();
    infoDom.dom.window.close();
  }

  // Android's embedded queue API is a stub: adding a deck track must stay in
  // WebView state rather than calling /api/queue and surfacing 501.
  {
    const mobileQueue = makeDom();
    const mWin = mobileQueue.win;
    const requests = [];
    mWin.ReactNativeWebView = { postMessage() {} };
    mWin.LocalAPI = {
      available: () => true,
      fetch: (url, options) => {
        requests.push({ url: String(url), method: (options && options.method) || 'GET' });
        return Promise.resolve({ ok: false, status: 501, json: () => Promise.resolve({ error: 'not_implemented' }) });
      },
    };
    mWin.PlaylistMix = { init() {}, status: () => ({ running: false }) };
    mWin.QueuePanel.init();
    await tick();
    const added = await mWin.QueuePanel.add(makeEntry(0, {
      id: 'MOBILETRK01', title: 'Mobile deck track', cueAt: 26, cueEndAt: 90, included: false,
    }));
    ok(added && mWin.QueuePanel.items().length === 1
      && mWin.QueuePanel.items()[0].id === 'MOBILETRK01',
      'ajout depuis un deck reste dans la playlist locale Android');
    const mobileQueueKey = 'ytwm.mobileQueue.v1';
    const firstSave = mWin.localStorage.getItem(mobileQueueKey);
    ok(!!firstSave && JSON.parse(firstSave).items[0].id === 'MOBILETRK01',
      'les ajouts mobiles sont écrits dans localStorage');
    const folderEntries = Array.from({ length: 1586 }, (_, index) => ({
      id: 'Q' + String(index).padStart(10, '0'), src: 'yt', title: 'Folder track ' + index,
    }));
    await mWin.QueuePanel.importJson(JSON.stringify({ items: folderEntries }));
    const savedQueue = mWin.localStorage.getItem(mobileQueueKey);
    ok(savedQueue && JSON.parse(savedQueue).items.length === 1587,
      'la playlist mobile de 1586 pistes et son ajout de deck sont persistés ensemble');

    const restarted = makeDom();
    const rWin = restarted.win;
    rWin.ReactNativeWebView = { postMessage() {} };
    rWin.localStorage.setItem(mobileQueueKey, savedQueue || '');
    rWin.LocalAPI = mWin.LocalAPI;
    rWin.PlaylistMix = { init() {}, status: () => ({ running: false }) };
    rWin.QueuePanel.init();
    await tick();
    ok(rWin.QueuePanel.items().length === 1587
      && rWin.QueuePanel.items()[0].id === 'MOBILETRK01'
      && rWin.QueuePanel.items()[0].cueAt === 26
      && rWin.QueuePanel.items()[0].included === false
      && rWin.QueuePanel.items()[1586].id === 'Q0000001585',
      'la playlist complète et ses cues sont restaurés après redémarrage de la WebView');
    // Mêmes comportements que sur le desktop, sur la playlist embarquée :
    // suivre le morceau en cours, annoncer l'entrée à venir, forcer un rendu.
    rWin.QueuePanel.open();
    // Rendu par tranches : la popup ne construit pas 1 587 lignes d'un coup.
    await waitFor(() => rWin.document.querySelectorAll('.queue-row').length === 120,
      'rendu de la playlist mobile (première tranche)');
    const mobileScrolled = [];
    rWin.Element.prototype.scrollIntoView = function () { mobileScrolled.push(this.dataset.position); };
    rWin.DeckRuntime.set('A', { key: rWin.DeckRuntime.keyOf({ src: 'yt', id: 'Q0000001585' }) });
    // La dernière entrée n'était pas construite : la fenêtre s'ouvre autour
    // d'elle, sans construire les 1 587 lignes qui la précèdent.
    ok(rWin.document.querySelectorAll('.queue-row').length <= 130
      && rWin.document.querySelectorAll('.queue-row[data-position="1586"]').length === 1,
      'mobile : la fenêtre s’ouvre sur le morceau en cours, sans tout construire');
    ok(rWin.document.querySelectorAll('.queue-row[data-position="0"]').length === 0,
      'mobile : les lignes du haut ne sont pas construites pour rien');
    ok(mobileScrolled.length === 1 && mobileScrolled[0] === '1586',
      'mobile : la fenêtre playlist rejoint le morceau en cours');
    ok(rWin.QueuePanel.upcoming() === null, 'mobile : plus rien à venir après la dernière entrée');
    rWin.DeckRuntime.set('A', { key: rWin.DeckRuntime.keyOf({ src: 'yt', id: 'Q0000000000' }) });
    ok(rWin.QueuePanel.upcoming() && rWin.QueuePanel.upcoming().id === 'Q0000000001',
      'mobile : le bandeau des decks annonce l’entrée suivante');
    delete rWin.Element.prototype.scrollIntoView;
    const mobileStale = rWin.document.querySelectorAll('.queue-row')[0];
    await rWin.QueuePanel.invalidate();
    await waitFor(() => rWin.document.querySelectorAll('.queue-row')[0] !== mobileStale,
      'mobile : invalidate() reconstruit les lignes sans serveur');
    rWin.DeckRuntime.set('A', { key: '' });
    await rWin.QueuePanel.clearAll();
    ok(rWin.localStorage.getItem(mobileQueueKey) === null, 'Vider supprime aussi la playlist persistée');
    restarted.dom.window.close();
    ok(requests.length === 0, 'la playlist mobile n’appelle pas les routes queue non implémentées');
    mobileQueue.dom.window.close();
  }

  // Android : `<a download>` n'écrit rien dans une WebView. L'export JSON doit
  // partir au serveur local (fichier daté) ET mettre à jour le playlist.json du
  // dossier, sinon la playlist exportée et le fichier relu par le desktop
  // divergent. L'utilisateur doit savoir où le fichier a été déposé.
  {
    const expDom = makeDom();
    const eWin = expDom.win;
    eWin.ReactNativeWebView = { postMessage() {} };
    eWin.LocalAPI = {
      available: () => true,
      fetch: () => Promise.resolve({ ok: false, status: 501, json: () => Promise.resolve({ error: 'not_implemented' }) }),
    };
    eWin.PlaylistMix = { init() {}, status: () => ({ running: false }) };
    const playlistWrites = [];
    eWin.FolderLibrary = Object.assign({}, eWin.FolderLibrary, {
      hasDirectory: () => true,
      writePlaylist: (text) => { playlistWrites.push(text); return Promise.resolve(true); },
    });
    const saves = [];
    let failSave = false;
    eWin.MobileSave = {
      available: () => true,
      save: (blob, name) => {
        saves.push({ name, size: blob && blob.size });
        return failSave
          ? Promise.reject(new Error('save_failed'))
          : Promise.resolve({ ok: true, target: 'downloads', location: 'Download/' + name, name });
      },
      label: (result) => (result && (result.path || result.location)) || '',
    };
    eWin.QueuePanel.init();
    await tick();
    await eWin.QueuePanel.importJson(JSON.stringify({
      items: [{ id: 'EXPORTTRK01', src: 'yt', title: 'Export track' }],
    }));
    ok(eWin.QueuePanel.count() === 1, 'playlist mobile prête pour l’export JSON');
    const notice = eWin.document.getElementById('queue-notice');

    eWin.document.getElementById('queue-save-json').click();
    await waitFor(() => saves.length === 1 && playlistWrites.length === 1,
      'export mobile : fichier daté écrit et playlist.json du dossier réécrit');
    ok(/^playlist-\d{4}-\d{2}-\d{2}-\d{4}\.json$/.test(saves[0].name),
      'le fichier exporté porte la date complète (' + saves[0].name + ')');
    const exported = JSON.parse(playlistWrites[0]);
    ok(exported.items.length === 1 && exported.items[0].id === 'EXPORTTRK01',
      'playlist.json du dossier reçoit la playlist telle qu’elle est exportée');
    ok(!notice.hidden && notice.textContent.indexOf('Download/' + saves[0].name) !== -1,
      'la destination de l’export est annoncée, pas seulement tentée');

    failSave = true;
    const failedSaves = saves.length;
    eWin.document.getElementById('queue-save-json').click();
    await waitFor(() => saves.length === failedSaves + 1 && notice.textContent.indexOf('impossible') !== -1,
      'échec de l’export signalé dans la ligne de statut');
    ok(notice.textContent.indexOf('{{path}}') === -1 && notice.textContent.indexOf('playlist.exportFailed') === -1,
      'message d’échec traduit, sans clé ni gabarit brut');
    expDom.dom.window.close();
  }

  // --- Ordre aléatoire (🔀) --------------------------------------------
  {
    // DOM dédié : huit entrées stables, l'ordre de lecture est le seul objet
    // du test (le flux principal retire des lignes en cours de route).
    const titles = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => 'Piste ' + i);
    const entriesFor = () => titles.map((title, i) => makeEntry(i, { title, uploader: 'Artiste ' + i }));
    function shuffleDom(stored) {
      const sWin = makeDom().win;
      if (stored) sWin.localStorage.setItem('ytwm.queueShuffle.v1', JSON.stringify(stored));
      sWin.fetch = function () {
        const items = entriesFor();
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve({ ok: true, count: items.length, totals: { durationSec: 0 }, items }),
        });
      };
      sWin.LocalAPI = { available: () => true, fetch: sWin.fetch };
      return sWin;
    }

    const sWin = shuffleDom(null);
    const played = [];
    sWin.QueuePanel.init({ onPlayItem: (item) => { played.push(item.title); return Promise.resolve(true); } });
    sWin.QueuePanel.open();
    await waitFor(() => sWin.document.querySelectorAll('.queue-row').length === titles.length,
      'rendu de la playlist pour le mode aléatoire');

    const btn = sWin.document.getElementById('queue-shuffle');
    ok(btn !== null, 'bouton « 🔀 » présent dans l’en-tête');
    ok(btn.textContent.trim() === '🔀', 'icône seule « 🔀 » (deux flèches croisées), aucun libellé');
    ok(btn.getAttribute('aria-pressed') === 'false', '« 🔀 » inactif au départ');
    ok(sWin.QueuePanel.isShuffled() === false, 'mode aléatoire désactivé au départ');
    ok(sWin.QueuePanel.upcoming() && sWin.QueuePanel.upcoming().title === titles[0],
      'ordre normal : la tête de playlist est la première ligne');

    // Marche à travers la playlist par `upcoming()` : chaque pas est la
    // « suite » annoncée par les bandeaux des decks et par « >> ».
    function walk() {
      const seen = [];
      let head = sWin.QueuePanel.upcoming();
      let guard = 0;
      while (head && guard < 50) {
        seen.push(head.title);
        sWin.DeckRuntime.set('A', { key: sWin.DeckRuntime.keyOf({ src: head.src || 'yt', id: head.id }) });
        head = sWin.QueuePanel.upcoming();
        guard += 1;
      }
      sWin.DeckRuntime.set('A', { key: '' });
      return seen;
    }

    btn.click();
    ok(btn.getAttribute('aria-pressed') === 'true', '« 🔀 » actif après le clic');
    ok(sWin.QueuePanel.isShuffled() === true, 'QueuePanel.isShuffled() suit le bouton');
    const savedShuffle = JSON.parse(sWin.localStorage.getItem('ytwm.queueShuffle.v1') || 'null');
    ok(savedShuffle && savedShuffle.on === true && savedShuffle.seed > 0,
      'mode aléatoire mémorisé avec la graine du tirage');

    const firstWalk = walk();
    const secondWalk = walk();
    ok(firstWalk.length === titles.length,
      'ordre aléatoire : toutes les entrées annoncées (' + firstWalk.length + '/' + titles.length + ')');
    ok(new Set(firstWalk).size === titles.length, 'ordre aléatoire : aucune entrée annoncée deux fois');
    ok(firstWalk.join('|') === secondWalk.join('|'),
      'ordre aléatoire : la suite ne change pas d’un appel à l’autre');

    // Le tirage doit différer de la liste : si le hasard retombe sur l'ordre
    // naturel (1 chance sur 8!), on relance le mode pour tester autre chose.
    let shuffledWalk = firstWalk;
    const listOrder = titles.join('|');
    if (shuffledWalk.join('|') === listOrder) {
      btn.click();
      btn.click();
      shuffledWalk = walk();
    }
    ok(shuffledWalk.join('|') !== listOrder, 'ordre aléatoire : le tirage diffère de l’ordre de la liste');
    ok(sWin.QueuePanel.top() && sWin.QueuePanel.top().title === shuffledWalk[0],
      'top() : la tête de playlist suit le tirage');
    // Contrat de l'ordre de lecture : une permutation complète des positions
    // fournies (aucune perdue, aucune inventée), différente de la liste.
    let drawnPositions = sWin.QueuePanel.orderPositions([0, 1, 2, 3], sWin.QueuePanel.items());
    if (drawnPositions.join(',') === '0,1,2,3') {
      btn.click();
      btn.click();
      drawnPositions = sWin.QueuePanel.orderPositions([0, 1, 2, 3], sWin.QueuePanel.items());
    }
    ok(drawnPositions.slice().sort().join(',') === '0,1,2,3' && drawnPositions.join(',') !== '0,1,2,3',
      'orderPositions() : permutation complète des positions, différente de la liste');

    // « >> » part bien sur l'entrée annoncée, pas sur la ligne suivante.
    const playedBefore = played.length;
    sWin.document.getElementById('queue-next').click();
    await waitFor(() => played.length === playedBefore + 1, 'clic « >> » en mode aléatoire');
    ok(played[played.length - 1] === shuffledWalk[0], '« >> » joue la tête du tirage');

    // Le filtre reste un périmètre : il réduit le tirage, il ne le remplace pas.
    sWin.QueuePanel.setQuery('Piste 1');
    const filteredUpcoming = sWin.QueuePanel.upcoming();
    ok(filteredUpcoming && filteredUpcoming.title === 'Piste 1',
      'filtre + aléatoire : seule l’entrée trouvée reste dans le tirage');
    sWin.QueuePanel.setQuery('');

    btn.click();
    ok(btn.getAttribute('aria-pressed') === 'false', '« 🔀 » désactivé au second clic');
    ok(sWin.QueuePanel.upcoming() && sWin.QueuePanel.upcoming().title === titles[0],
      'ordre normal restauré après désactivation');
    ok(JSON.parse(sWin.localStorage.getItem('ytwm.queueShuffle.v1')).on === false,
      'la désactivation est mémorisée');
    sWin.close();

    // Rechargement : le mode et la graine sont relus à l'initialisation.
    const rWin = shuffleDom({ on: true, seed: 4242 });
    rWin.QueuePanel.init({});
    rWin.QueuePanel.open();
    await waitFor(() => rWin.document.querySelectorAll('.queue-row').length === titles.length,
      'rendu de la playlist après redémarrage');
    ok(rWin.document.getElementById('queue-shuffle').getAttribute('aria-pressed') === 'true',
      'mode aléatoire restauré au démarrage');
    const restoredWalk = (function walkRestored() {
      const seen = [];
      let head = rWin.QueuePanel.upcoming();
      let guard = 0;
      while (head && guard < 50) {
        seen.push(head.title);
        rWin.DeckRuntime.set('A', { key: rWin.DeckRuntime.keyOf({ src: head.src || 'yt', id: head.id }) });
        head = rWin.QueuePanel.upcoming();
        guard += 1;
      }
      rWin.DeckRuntime.set('A', { key: '' });
      return seen;
    })();
    ok(restoredWalk.length === titles.length && new Set(restoredWalk).size === titles.length,
      'graine persistée : le tirage rejoué après redémarrage couvre toute la liste');
    let restoredSecond = (function walkRestoredAgain() {
      const seen = [];
      let head = rWin.QueuePanel.upcoming();
      let guard = 0;
      while (head && guard < 50) {
        seen.push(head.title);
        rWin.DeckRuntime.set('A', { key: rWin.DeckRuntime.keyOf({ src: head.src || 'yt', id: head.id }) });
        head = rWin.QueuePanel.upcoming();
        guard += 1;
      }
      rWin.DeckRuntime.set('A', { key: '' });
      return seen;
    })();
    if (restoredSecond.join('|') !== restoredWalk.join('|')) restoredSecond = [];
    ok(restoredWalk.join('|') === restoredSecond.join('|'),
      'graine persistée : le tirage reste identique après un rechargement');
    rWin.close();
  }

  // --- Longue playlist : tête du mix hors fenêtre et ouverture en tête ---
  // Une playlist de 1 500 entrées n'est construite que par tranches de 120
  // lignes : la piste en cours tombe presque toujours hors du DOM. Elle doit
  // malgré tout être mise en évidence (bordure de gauche) et, à l'ouverture de
  // la popup, ramenée en tête de liste.
  {
    const longDom = makeDom();
    const w = longDom.win;
    const scrolls = [];
    w.Element.prototype.scrollIntoView = function (opts) {
      scrolls.push({ pos: this.dataset.position, block: opts && opts.block });
    };
    const many = [];
    for (let i = 0; i < 300; i++) {
      many.push(makeEntry(i, { id: 'long' + String(i).padStart(5, '0'), title: 'Piste ' + i }));
    }
    w.LocalAPI = {
      available: () => true,
      fetch: (url) => {
        const p = new URL(url, 'http://127.0.0.1:5400/').pathname;
        if (p === '/api/queue') {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ items: many.slice(), totals: { durationSec: 0 } }) });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      },
    };
    let longStatus = { running: false };
    let onLongMix = null;
    w.PlaylistMix = {
      init(options) { onLongMix = options.onChange; },
      status() { return longStatus; },
    };
    w.I18n = { t: (key) => key, bindText(node, key) { node.textContent = key; }, bindAttribute() {} };
    w.QueuePanel.init();
    await waitFor(() => w.QueuePanel.count() === 300, 'longue playlist : les 300 entrées sont lues');
    w.QueuePanel.open();
    await waitFor(() => w.document.querySelectorAll('.queue-row').length === 120, 'longue playlist : première tranche de 120 lignes');
    ok(w.document.querySelector('.queue-row[data-position="200"]') === null,
      'longue playlist : la ligne 200 n’est pas construite au départ');

    // Le mix joue la position 200 : hors des lignes d'abord construites.
    longStatus = { running: true, index: 200, total: 300, deck: 'A', title: 'Piste 200', position: 200, nextPosition: 201 };
    onLongMix();
    await waitFor(() => w.document.querySelector('.queue-row[data-position="200"]') !== null,
      'longue playlist : la fenêtre est reconstruite autour de la tête du mix');
    const head200 = w.document.querySelector('.queue-row[data-position="200"]');
    ok(head200 && head200.classList.contains('is-mixing'),
      'longue playlist : la tête du mix hors fenêtre est mise en évidence (bordure bleue)');
    ok(w.document.querySelectorAll('.queue-row.is-mixing').length === 1,
      'longue playlist : une seule ligne porte la teinte du morceau en cours');
    ok(scrolls.some((s) => s.pos === '200'), 'longue playlist : la ligne du mix est amenée à l’écran');

    // Fermeture puis réouverture : le morceau en cours vient en tête de liste.
    w.QueuePanel.close();
    await tick();
    scrolls.length = 0;
    w.QueuePanel.open();
    await waitFor(() => scrolls.some((s) => s.pos === '200' && s.block === 'start'),
      'ouverture : le morceau en cours est aligné en haut de la liste');
    const reopened = w.document.querySelector('.queue-row[data-position="200"]');
    ok(reopened && reopened.classList.contains('is-mixing'),
      'ouverture : la ligne du morceau en cours reste surlignée');
    ok(w.QueuePanel.items()[200].title === 'Piste 200', 'la playlist complète reste intacte après la réouverture');

    // Hors mix : la piste chargée sur une voie suit le même chemin.
    longStatus = { running: false };
    onLongMix();
    scrolls.length = 0;
    w.DeckRuntime.set('B', { key: w.DeckRuntime.keyOf({ src: 'yt', id: 'long00250' }) });
    await waitFor(() => w.document.querySelector('.queue-row[data-position="250"]') !== null,
      'voie : la ligne chargée hors fenêtre est construite');
    const deckRow = w.document.querySelector('.queue-row[data-position="250"]');
    ok(deckRow && deckRow.classList.contains('is-mixing'),
      'voie : la ligne chargée hors fenêtre est mise en évidence');
    await tick();
    await tick();
    longDom.dom.window.close();
    w.close();
  }

  // --- Filtre de recherche verrouillé pendant le mix ----------------------
  // Le mix travaille sur l'instantané de la liste filtrée pris à son démarrage :
  // changer le filtre en cours de route ferait annoncer par « >> » et les
  // bandeaux Playlist une suite que le mix ne jouera pas.
  {
    const lockDom = makeDom();
    const w = lockDom.win;
    const titles = ['Alpha', 'Beta', 'Gamma', 'Salif 1', 'Salif 2', 'Salif 3', 'Omega'];
    const lockItems = titles.map((title, i) => makeEntry(i, { id: 'lock' + i, title: title }));
    w.LocalAPI = {
      available: () => true,
      fetch: (url) => {
        const p = new URL(url, 'http://127.0.0.1:5400/').pathname;
        if (p === '/api/queue') {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ items: lockItems.slice(), totals: { durationSec: 0 } }) });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      },
    };
    let lockStatus = { running: false };
    let onLockMix = null;
    w.PlaylistMix = { init(options) { onLockMix = options.onChange; }, status() { return lockStatus; } };
    w.I18n = { t: (key) => key, bindText(node, key) { node.textContent = key; }, bindAttribute(node, attribute, key) { node.setAttribute(attribute, key); } };
    w.QueuePanel.init();
    await waitFor(() => w.QueuePanel.count() === 7, 'verrou : les 7 entrées sont lues');
    w.QueuePanel.open();
    await waitFor(() => w.document.querySelectorAll('.queue-row').length === 7, 'verrou : la liste est rendue');
    const searchInput = w.document.getElementById('queue-search-input');
    const searchClear = w.document.getElementById('queue-search-clear');
    const nextBtn = w.document.getElementById('queue-next');

    // Filtre posé avant le mix : « salif » retient les positions 3, 4 et 5.
    searchInput.value = 'salif';
    searchInput.dispatchEvent(new w.Event('input'));
    await tick();
    ok(w.QueuePanel.query() === 'salif', 'verrou : le filtre s’applique hors mix');
    ok(searchInput.disabled === false, 'verrou : champ actif hors mix');

    // Mix lancé sur ce périmètre, tête sur la dernière entrée filtrée.
    lockStatus = { running: true, index: 2, total: 3, deck: 'A', title: 'Salif 3', position: 5, nextPosition: null, query: 'salif' };
    onLockMix();
    await tick();
    ok(searchInput.disabled === true, 'verrou : champ désactivé pendant le mix');
    ok(searchClear.disabled === true, 'verrou : croix de recherche désactivée pendant le mix');
    ok(searchInput.getAttribute('title') === 'tooltips.playlist.searchLocked',
      'verrou : le champ annonce pourquoi il est verrouillé');
    ok(nextBtn.disabled === true, 'verrou : « >> » inactif, le mix est au bout de son périmètre');

    // Frappe, collage, remplissage programmatique : le filtre ne bouge pas.
    searchInput.value = '';
    searchInput.dispatchEvent(new w.Event('input'));
    await tick();
    ok(w.QueuePanel.query() === 'salif', 'verrou : vider le champ ne change pas le filtre du mix');
    ok(w.document.querySelectorAll('.queue-row:not([hidden])').length === 3,
      'verrou : la liste affichée reste celle du périmètre du mix');
    ok(nextBtn.disabled === true && w.QueuePanel.upcoming() === null,
      'verrou : « >> » et la suite restent ceux du mix');
    w.QueuePanel.setQuery('');
    ok(w.QueuePanel.query() === 'salif', 'verrou : setQuery direct refusé pendant le mix');
    searchInput.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await tick();
    ok(w.QueuePanel.query() === 'salif' && w.document.getElementById('queue-modal').hidden === false,
      'verrou : Échap n’efface pas le filtre et ne ferme pas la popup');

    // Fin du mix : le champ redevient actif et le filtre modifiable.
    lockStatus = { running: false };
    onLockMix();
    await tick();
    ok(searchInput.disabled === false, 'verrou : champ réactivé à l’arrêt du mix');
    ok(searchClear.disabled === false, 'verrou : croix de recherche réactivée');
    ok(!searchInput.hasAttribute('title') && !searchInput.hasAttribute('data-i18n-title'),
      'verrou : l’infobulle de verrouillage disparaît');
    searchInput.value = '';
    searchInput.dispatchEvent(new w.Event('input'));
    await tick();
    ok(w.QueuePanel.query() === '', 'verrou : le filtre redevient modifiable après le mix');
    await tick();
    lockDom.dom.window.close();
    w.close();
  }

  // Android : renommage d'un fichier local après identification. La playlist vit
  // dans la WebView, le chemin et le titre se réécrivent sur place — aucun appel
  // à `/api/queue` (la route n'existe pas sur le serveur embarqué).
  {
    const renameDom = makeDom();
    const w = renameDom.win;
    w.ReactNativeWebView = { postMessage() {} };
    const calls = [];
    w.LocalAPI = {
      available: () => true,
      fetch: (url) => {
        calls.push(String(url));
        return Promise.resolve({ ok: false, status: 501, json: () => Promise.resolve({ error: 'not_implemented' }) });
      },
    };
    w.PlaylistMix = { init() {}, status: () => ({ running: false }) };
    w.QueuePanel.init();
    await tick();
    await w.QueuePanel.add({ src: 'local', id: 'Album/ancien.mp3', path: 'Album/ancien.mp3', title: 'Ancien titre' });
    const before = calls.length;
    const moved = await w.QueuePanel.renameLocal('Album/ancien.mp3', 'Album/nouveau.mp3',
      { title: 'Nouveau titre', uploader: 'Artiste', size: 4096 });
    const rows = w.QueuePanel.items();
    ok(moved === true && rows.length === 1 && rows[0].path === 'Album/nouveau.mp3'
      && rows[0].id === 'Album/nouveau.mp3' && rows[0].title === 'Nouveau titre'
      && rows[0].size === 4096,
      'mobile : le renommage réécrit le chemin, l’identifiant et le titre de la ligne locale');
    ok(!rows.some((row) => row.path === 'Album/ancien.mp3'), 'l’ancien chemin disparaît de la playlist');
    ok(JSON.parse(w.localStorage.getItem('ytwm.mobileQueue.v1') || '{}').items[0].path === 'Album/nouveau.mp3',
      'le nouveau chemin est persisté pour le prochain lancement');
    ok(calls.length === before, 'mobile : aucun appel serveur pour un renommage de fichier local');
    ok(await w.QueuePanel.renameLocal('', 'Album/x.mp3', {}) === false, 'un chemin vide n’est pas renommé');
    w.close();
  }

  // --- Une écriture refusée revient en arrière et se réessaie -----------
  // Le cas signalé : une panne serveur laissait l'écran optimiste (case cochée,
  // ligne atténuée) sans que rien ne soit enregistré, et sans un mot.
  {
    const failDom = makeDom();
    const fw = failDom.win;
    const attempts = [];
    let failNextPatch = true;
    let included = true;
    fw.fetch = function (url, options) {
      const method = (options && options.method) || 'GET';
      if (method === 'POST' && /\/chapters\/resolve$/.test(String(url))) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, unchanged: true, source: 'none' }) });
      }
      if (method === 'PATCH') {
        const failed = failNextPatch;
        failNextPatch = false;
        attempts.push({ failed });
        if (failed) {
          return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ error: 'indisponible' }) });
        }
        const body = JSON.parse(String(options.body || '{}'));
        if (body.included !== undefined) included = body.included !== false;
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
      }
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({
          ok: true, count: 1, totals: { durationSec: 200 },
          items: [makeEntry(0, { included: included })],
        }),
      });
    };
    fw.LocalAPI = { available: () => true, fetch: fw.fetch };
    fw.PlaylistMix = { init() {}, status: () => ({ running: false }), isRunning: () => false };
    fw.I18n = { t: (key) => key, bindText() {}, bindAttribute() {} };
    fw.QueuePanel.init();
    fw.QueuePanel.open();
    await tick();
    await tick();

    const boxAt = () => fw.document.querySelector('.queue-row[data-position="0"] .queue-include');
    const notice = fw.document.getElementById('queue-notice');
    ok(boxAt() && boxAt().checked === true, 'scénario de panne : une entrée cochée');

    boxAt().click();
    await waitFor(() => attempts.length === 1, 'la tentative d’écriture part');
    await waitFor(() => !notice.hidden && notice.textContent.indexOf('playlist.serverRefused') !== -1,
      'le refus est annoncé dans la popup');
    ok(boxAt().checked === true, 'la case revient à son état réel après le refus');
    ok(!fw.document.querySelector('.queue-row[data-position="0"]').classList.contains('is-excluded'),
      'la ligne n’est pas laissée atténuée');
    const retry = notice.querySelector('.queue-notice-retry');
    ok(retry && retry.textContent === 'playlist.retry', 'un bouton « Réessayer » accompagne le refus');

    retry.click();
    await waitFor(() => attempts.length === 2, 'la reprise écrit à nouveau');
    await waitFor(() => notice.hidden === true, 'l’avis disparaît une fois l’écriture acceptée');
    await waitFor(() => boxAt().checked === false, 'la reprise applique enfin la coche');
    ok(included === false, 'le serveur a bien reçu la coche après la reprise');
    fw.close();
  }

  // --- Deux onglets : version périmée relue, action rejouée UNE fois ------
  // Le cas : cet onglet a lu la ligne en version 6, l'autre onglet l'a cochée
  // (version 7). Sans jeton, l'écriture écrasait la sienne en silence.
  {
    const vDom = makeDom();
    const vw = vDom.win;
    const attempts = [];
    let other = { included: false, ver: 7 };   // l'autre fenêtre a déjà écrit
    let alwaysConflict = false;
    vw.fetch = function (url, options) {
      const method = (options && options.method) || 'GET';
      if (method !== 'PATCH') {
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve({
            ok: true, count: 1, totals: { durationSec: 200 },
            // Ce que CET onglet a lu : encore la version 6.
            items: [makeEntry(0, { included: true, ver: 6 })],
          }),
        });
      }
      const body = JSON.parse(String(options.body || '{}'));
      attempts.push({ ifVer: body.ifVer, included: body.included });
      if (alwaysConflict || body.ifVer !== other.ver) {
        return Promise.resolve({
          ok: false, status: 409,
          json: () => Promise.resolve({
            ok: false, conflict: true, code: 'version-conflict',
            entry: makeEntry(0, { included: other.included, ver: other.ver }),
          }),
        });
      }
      other = { included: body.included, ver: other.ver + 1 };
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
    };
    vw.LocalAPI = { available: () => true, fetch: vw.fetch };
    vw.PlaylistMix = { init() {}, status: () => ({ running: false }), isRunning: () => false };
    vw.I18n = { t: (key) => key, bindText() {}, bindAttribute() {} };
    vw.QueuePanel.init();
    vw.QueuePanel.open();
    await tick();
    await tick();

    const box = () => vw.document.querySelector('.queue-row[data-position="0"] .queue-include');
    const notice = vw.document.getElementById('queue-notice');
    ok(box() && box().checked === true, 'version : cet onglet affiche encore la coche lue en version 6');

    box().click();
    await waitFor(() => attempts.length === 2, 'le 409 est suivi d’une seule reprise');
    ok(attempts[0].ifVer === 6, 'la première écriture envoie la version lue');
    ok(attempts[1].ifVer === 7, 'la reprise envoie la version fraîche renvoyée par le 409');
    ok(attempts.length === 2, 'pas de troisième tentative : aucune boucle entre deux fenêtres');
    ok(other.included === false, 'l’action demandée est bien appliquée sur la version fraîche');
    await waitFor(() => notice.textContent.indexOf('playlist.changedElsewhere') !== -1,
      'le bandeau dit que la playlist a changé ailleurs');

    // Conflit permanent : deux tentatives, puis retour à l'état réel du serveur.
    attempts.length = 0;
    alwaysConflict = true;
    other = { included: false, ver: 9 };
    box().click();
    await waitFor(() => attempts.length === 2, 'un conflit permanent ne boucle pas');
    await tick();
    ok(attempts.length === 2, 'exactement deux écritures, jamais davantage');
    ok(box().checked === false, 'l’écran garde l’état réel du serveur, pas la coche optimiste');
    vw.close();
  }

  // --- Identité et rangs : deux « Meme » distincts, filtre + ▶ -----------
  // Deux entrées de même titre et de même durée mais de chemins différents
  // sont deux entrées : déplier l'une ne doit pas déplier l'autre, et un ▶ sur
  // une ligne filtrée doit jouer l'entrée de CETTE ligne (le rang affiché
  // n'est pas le rang serveur dès qu'un filtre est actif).
  {
    const idDom = makeDom();
    const idw = idDom.win;
    const chapter = (title, start, end) => ({ title, start, end });
    const rows = [
      makeEntry(0, { src: 'local', path: 'Alpha/meme.mp3', title: 'Meme', duration: 120,
        chapters: [chapter('Un', 0, 60), chapter('Deux', 60, 120)] }),
      makeEntry(1, { src: 'local', path: 'Beta/meme.mp3', title: 'Meme', duration: 120,
        chapters: [chapter('Un', 0, 60), chapter('Deux', 60, 120)] }),
      makeEntry(2, { src: 'yt', id: 'ZZZZZZZZZZZ', title: 'Autre', duration: 90 }),
      makeEntry(3, { src: 'yt', id: 'YYYYYYYYYYY', title: 'Autre aussi', duration: 88 }),
    ];
    const played = [];
    idw.fetch = function (url, options) {
      const method = (options && options.method) || 'GET';
      if (method === 'DELETE') {
        const gone = Number(String(url).split('/').pop());
        if (Number.isInteger(gone)) rows.splice(gone, 1);
        // Comme le serveur : les rangs se resserrent après un retrait.
        rows.forEach((row, i) => { row.index = i; });
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
      }
      if (method !== 'GET') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({
          ok: true, count: rows.length,
          totals: { durationSec: rows.reduce((sum, r) => sum + r.duration, 0) },
          items: rows.map((r) => Object.assign({}, r, { included: true })),
        }),
      });
    };
    idw.LocalAPI = { available: () => true, fetch: idw.fetch };
    idw.PlaylistMix = { init() {}, status: () => ({ running: false }), isRunning: () => false };
    idw.I18n = { t: (key) => key, bindText() {}, bindAttribute() {} };
    idw.QueuePanel.init({ onPlayItem: (item) => { played.push(item); return Promise.resolve(); } });
    idw.QueuePanel.open();
    await tick();
    await tick();

    const rowAt = (position) => idw.document.querySelector('.queue-row[data-position="' + position + '"]');
    const chapterRows = (position) => idw.document.querySelectorAll('.queue-chapter-row[data-position="' + position + '"]');
    ok(rowAt(0) && rowAt(1), 'les deux entrées « Meme » sont affichées séparément');
    ok(chapterRows(0).length === 2 && chapterRows(1).length === 2, 'les deux compilations arrivent dépliées');

    rowAt(0).querySelector('.queue-expand').click();
    await tick();
    ok(chapterRows(0).length === 0, 'replier la première compilation masque ses pistes');
    ok(chapterRows(1).length === 2, 'la seconde compilation reste dépliée (l’état suit l’entrée, pas le rang)');

    rowAt(1).querySelector('.queue-expand').click();
    rowAt(0).querySelector('.queue-expand').click();
    await tick();
    ok(chapterRows(0).length === 2 && chapterRows(1).length === 0,
      'chaque compilation garde son propre état déplié');

    // Retirer la ligne du dessus décale tous les rangs : l'état replié doit
    // suivre l'entrée, sinon la compilation se rouvre toute seule.
    // (« Meme » Beta est déjà replié par le clic ci-dessus.)
    rowAt(0).querySelector('.queue-del').click();
    await waitFor(() => !rowAt(2) || rows.length === 3, 'la ligne du dessus est retirée');
    await tick();
    await tick();
    ok(Number(rowAt(0) && rowAt(0).dataset.position) === 0
      && chapterRows(0).length === 0,
      'après le retrait d’une ligne au-dessus, la compilation reste repliée');
    ok(rowAt(0).textContent.indexOf('Meme') !== -1,
      'la compilation repliée est bien celle qui a glissé en tête');

    // Filtre : seules les deux « Autre » restent affichées. Après le retrait,
    // leurs rangs serveur sont 1 et 2 : la seconde ligne affichée est l'entrée
    // 2, pas l'entrée 1 qu'un rang affiché confondrait avec elle.
    const search = idw.document.getElementById('queue-search-input');
    search.value = 'Autre';
    search.dispatchEvent(new idw.Event('input', { bubbles: true }));
    await tick();
    await tick();
    const visible = idw.document.querySelectorAll('.queue-row');
    ok(visible.length === 2, 'le filtre ne laisse que deux lignes');

    const target = visible[1];
    const expectedIndex = Number(target.dataset.position);
    target.querySelector('.queue-play').click();
    await waitFor(() => played.length === 1, 'le ▶ filtré déclenche la lecture');
    ok(expectedIndex === 2 && played[0] && played[0].index === 2,
      'filtre + ▶ : c’est l’entrée de la ligne cliquée qui est jouée (index serveur 2, pas le rang affiché 1)');
    ok(played[0].title === 'Autre aussi', 'filtre + ▶ : le bon titre part en lecture');
    idw.close();
  }

  if (failures) { console.error(failures + ' assertion(s) en échec.'); process.exit(1); }
  console.log('Popup file d’attente : toutes les assertions passent.');
})().catch((err) => { console.error(err); process.exit(1); });
