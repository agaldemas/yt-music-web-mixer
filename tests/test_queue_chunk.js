/*
 * test_queue_chunk.js — une playlist de 1 500 entrées ne bloque pas la page.
 *
 * Constat qui a motivé ce test : ouvrir la popup avec 1 500 entrées construisait
 * 21 000 nœuds d'un seul coup (~440 ms de thread principal sur une machine
 * rapide). Sur un poste modeste, Windows affichait « la page ne répond pas ».
 *
 * Le rendu se fait donc par tranches de ROW_CHUNK lignes ; la sentinelle de bas
 * de liste ajoute la tranche suivante. Ce test vérifie les trois conséquences
 * observables : nombre de lignes borné à l'ouverture, extension par la
 * sentinelle, et filtre qui ne construit que les correspondances.
 */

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
      <button id="queue-open-btn" class="header-btn" type="button" aria-haspopup="dialog" aria-controls="queue-modal">♫ Playlist<span id="queue-open-count" class="header-btn-count" hidden></span></button>
    </div>
  </header>
  <div id="queue-modal" class="modal queue-modal" hidden>
    <div class="modal-backdrop" data-close-modal="queue"></div>
    <div class="modal-content">
      <header class="modal-header">
        <h2 id="queue-title">♫ Playlist</h2>
        <button id="queue-mix-toggle" class="queue-file-btn" aria-pressed="false"><span class="queue-mix-icon" aria-hidden="true">▶</span> <span id="queue-mix-label" class="queue-mix-label">Lancer le mix</span></button>
        <button id="queue-shuffle" class="queue-file-btn" aria-pressed="false" hidden>🔀</button>
        <button id="queue-folder-json" class="queue-file-btn" type="button">📂 Dossier</button>
        <span id="queue-totals" class="queue-totals"></span>
        <button id="queue-next" class="queue-file-btn" type="button" hidden>>></button>
        <button id="queue-clear" class="queue-file-btn" type="button" hidden>Vider</button>
        <button id="queue-close" class="modal-close" type="button" data-close-modal="queue">✕</button>
      </header>
      <div class="queue-search-row">
        <input id="queue-search" type="search" />
        <button id="queue-search-clear" type="button" hidden>✕</button>
        <span id="queue-search-count"></span>
        <button id="queue-include-visible" type="button" hidden>tout cocher</button>
      </div>
      <div id="queue-body" class="queue-body"></div>
    </div>
  </div>
  <div id="queue-info-modal" class="modal" hidden><div class="modal-content"><dl id="queue-info-list"></dl></div></div>`;

const TOTAL = 1500;

function makeEntry(index) {
  return {
    index,
    id: 'vid' + String(index).padStart(8, '0'),
    src: 'local',
    title: 'Morceau ' + index + (index === TOTAL - 1 ? ' Salif Keita' : ''),
    uploader: 'Artiste ' + index,
    path: 'track-' + index + '.mp3',
    duration: 180 + (index % 60),
    cueAt: 0,
    cueEndAt: 0,
    included: true,
    resolved: true,
    status: 'ready',
    progress: null,
  };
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
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return true;
    await tick();
  }
  ok(false, label + ' (délai dépassé)');
  return false;
}

(async function () {
  const { win } = makeDom();
  const doc = win.document;

  const items = Array.from({ length: TOTAL }, (_, i) => makeEntry(i));
  win.LocalAPI = {
    available: () => true,
    getToken: () => Promise.resolve('jeton'),
    fetch: () => Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        ok: true,
        count: items.length,
        totals: { durationSec: items.reduce((s, x) => s + x.duration, 0) },
        items,
      }),
    }),
  };

  // Pochettes : on compte les demandes. Une ligne construite réclame son image
  // tout de suite — elle ne doit pas attendre d'être peinte pour la demander.
  const coverCalls = [];
  win.PlaylistCovers = {
    get: (coverPath) => { coverCalls.push(coverPath); return Promise.resolve(null); },
    forget: () => false,
    clear: () => {},
  };

  const rows = () => doc.querySelectorAll('#queue-body .queue-row');
  const body = doc.getElementById('queue-body');

  win.QueuePanel.init({ onPlayItem: () => Promise.resolve(true), onCountChange() {} });
  await waitFor(() => win.QueuePanel.count() === TOTAL, 'la playlist est lue');
  win.QueuePanel.open();
  await waitFor(() => rows().length > 0, 'la popup affiche des lignes');

  ok(rows().length === 120, 'ouverture : 120 lignes construites, pas ' + TOTAL);
  ok(doc.querySelectorAll('#queue-body *').length < 3000,
    'ouverture : moins de 3 000 nœuds au lieu de 21 000');
  ok(win.QueuePanel.count() === TOTAL, 'le compte annoncé reste la playlist entière');
  ok(!!body.querySelector('.queue-more'), 'une sentinelle de bas de liste attend la suite');
  ok(coverCalls.length === 120, 'les 120 lignes construites demandent leur pochette aussitôt ('
    + coverCalls.length + ')');

  // Fin de liste atteinte (défilement) → tranche suivante. jsdom n'a pas de
  // mise en page : scrollHeight/clientHeight valent 0, donc tout défilement
  // est « en bas de liste ».
  body.dispatchEvent(new win.Event('scroll'));
  await waitFor(() => rows().length === 240, 'défilement : tranche suivante');
  ok(rows().length === 240, 'défilement : 120 lignes de plus (240)');
  ok(coverCalls.length === 240, 'défilement : les nouvelles lignes demandent aussi leur pochette ('
    + coverCalls.length + ')');

  // Le filtre ne construit que les correspondances, même hors première tranche.
  win.QueuePanel.setQuery('salif');
  await waitFor(() => rows().length === 1, 'filtre : une seule ligne construite');
  ok(rows().length === 1, 'filtre : la 1 500e entrée est trouvée sans construire les autres');
  ok(Number(rows()[0].dataset.position) === TOTAL - 1, 'filtre : c’est bien la dernière entrée');
  ok(win.QueuePanel.filteredCount() === 1, 'le nombre filtré vient du calcul, pas du DOM');

  // Saut vers une piste éloignée : la fenêtre s'ouvre autour d'elle.
  win.QueuePanel.setQuery('');
  await waitFor(() => rows().length === 120, 'liste complète avant le saut');
  win.DeckRuntime.set('A', { key: win.DeckRuntime.keyOf({ src: 'local', path: 'track-' + (TOTAL - 1) + '.mp3' }) });
  await waitFor(() => !!doc.querySelector('.queue-row[data-position="' + (TOTAL - 1) + '"]'),
    'la piste en cours est atteinte');
  ok(rows().length <= 130, 'saut : la fenêtre reste bornée (' + rows().length + ' lignes)');
  ok(!doc.querySelector('.queue-row[data-position="0"]'), 'saut : les lignes du haut ne sont pas construites');

  // Un filtre puis son effacement ramènent la fenêtre au début de la liste.
  win.QueuePanel.setQuery('salif');
  await waitFor(() => rows().length === 1, 'filtre appliqué après le saut');
  // Plus aucune piste en cours : le rendu repart du haut de la liste.
  win.DeckRuntime.set('A', { key: '' });
  win.QueuePanel.setQuery('morceau 1');
  await waitFor(() => rows().length === 120, 'filtre large : une tranche suffit');
  ok(rows().length === 120, 'filtre large : 120 lignes, pas les 1 500 correspondances');
  // Première correspondance = « Morceau 1 » (l'entrée 0 s'appelle « Morceau 0 »).
  ok(Number(rows()[0].dataset.position) === 1, 'filtre large : la fenêtre repart de la première correspondance');
  win.QueuePanel.setQuery('');
  await waitFor(() => rows().length === 120, 'liste complète : retour à 120 lignes');
  ok(rows().length === 120 && Number(rows()[0].dataset.position) === 0,
    'retour à la première tranche après effacement du filtre');

  console.log('\nPlaylist volumineuse : ' + (failures === 0 ? 'toutes les assertions passent.' : failures + ' échec(s).'));
  process.exit(failures === 0 ? 0 : 1);
})();
