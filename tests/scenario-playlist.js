#!/usr/bin/env node
/* English summary: Replay playlist invariants in a real Chrome over CDP. */
/* tests/scenario-playlist.js — Filet de la playlist (phase 0 de optimise-playlist).
 *
 * Les suites jsdom ne prouvent pas la lecture : aucun décodage, aucun
 * `requestAnimationFrame`, aucun `stopAtTick`. Ce scénario rejoue des gestes
 * de lecture dans un vrai Chrome sur une vraie compilation locale.
 *
 *   1. Jouer une plage      : le ▶ d'une piste démarre à son cue, jamais à 0,
 *                             le son avance et la voie s'arrête à la fin.
 *   2. Enchaîner            : la piste suivante démarre sur l'AUTRE voie.
 *   3. Suivre               : une seule ligne de piste porte `.is-playing`,
 *                             c'est celle qui joue.
 *   4. Retrouver            : playlist vidée puis compilation remise → les
 *                             pistes reviennent.
 *   5. Réouvrir             : fermer/rouvrir la popup → les pistes sont là.
 *   6. Filtre verrouillé    : pendant le mix, la recherche est désactivée.
 *   7. Jouer une ligne      : une première demande de déverrouillage en attente
 *                             ne bloque pas le lancement et la lecture avance.
 *
 * Invariants de sûreté :
 *   - SKIP (succès, code 0) si aucun Chrome n'est disponible, si la fixture
 *     est absente, ou si un serveur de l'utilisateur écoute déjà sur 5400.
 *   - Ne touche JAMAIS `cache/queue.json` : le serveur est monté dans ce
 *     processus avec `QUEUE_FILE` dans un dossier temporaire.
 *   - Silencieux : Chrome dédié, profil temporaire, `--mute-audio`.
 *   - Aucune fenêtre visible : `--headless=new`.
 *
 * Usage : node tests/scenario-playlist.js
 *         CHROME_CDP_URL=http://127.0.0.1:9222 node tests/scenario-playlist.js  (attach)
 */
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SAMPLE = path.join(ROOT, 'tests', 'samples', '08-piste-8.mp3');
const ENTRY_PATH = 'Culture/compil.mp3';
// Trois plages de 60 s : assez pour jouer, forcer la fin et enchaîner.
const TRACKS = [
  { start: 0, end: 60, title: 'Love Shine Bright' },
  { start: 60, end: 120, title: 'Mind Who You Beg For Help' },
  { start: 120, end: 180, title: 'Calling Rasta For I' },
];
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'google-chrome',
  'chromium',
];

const results = [];
let cdp = null;
let chrome = null;
let app = null;
let tmpRoot = null;

function skip(reason) {
  console.log('SKIP:', reason);
  process.exit(0);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- Chrome ---------------------------------------------------------------

function findChrome() {
  if (process.env.CHROME_CDP_URL) return null; // on s'attache à un navigateur existant
  for (const candidate of CHROME_CANDIDATES) {
    if (!candidate) continue;
    if (candidate.indexOf('/') !== -1) {
      if (fs.existsSync(candidate)) return candidate;
      continue;
    }
    const which = spawnSync('which', [candidate], { encoding: 'utf8' });
    if (which.status === 0) return String(which.stdout).trim();
  }
  return 'missing';
}

async function launchChrome(binary) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-scenario-chrome-'));
  const child = spawn(binary, [
    '--headless=new',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  // --remote-debugging-port=0 écrit le port réel dans DevToolsActivePort.
  const portFile = path.join(profile, 'DevToolsActivePort');
  let url = null;
  for (let i = 0; i < 80; i += 1) {
    try {
      const raw = fs.readFileSync(portFile, 'utf8').split('\n');
      if (raw[0] && raw[1]) {
        url = 'ws://127.0.0.1:' + String(raw[0]).trim() + String(raw[1]).trim();
        break;
      }
    } catch (_) { /* pas encore écrit */ }
    await sleep(125);
  }
  if (!url) throw new Error('Chrome: port DevTools introuvable');
  return { child, profile, url };
}

function attach(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    let nextId = 0;
    socket.onerror = () => reject(new Error('CDP injoignable: ' + url));
    socket.onopen = () => {
      socket.onmessage = (event) => {
        let message = null;
        try { message = JSON.parse(event.data); } catch (_) { return; }
        const waiter = message.id && pending.get(message.id);
        if (!waiter) return;
        pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.method + ': ' + message.error.message));
        else waiter.resolve(message.result);
      };
      resolve({
        send(method, params, sessionId) {
          return new Promise((res, rej) => {
            const id = (nextId += 1);
            pending.set(id, { resolve: res, reject: rej });
            const envelope = { id, method, params: params || {} };
            if (sessionId) envelope.sessionId = sessionId;
            socket.send(JSON.stringify(envelope));
            setTimeout(() => {
              if (pending.delete(id)) rej(new Error(method + ': délai dépassé'));
            }, 30000);
          });
        },
        close() { try { socket.close(); } catch (_) { /* ignore */ } },
      });
    };
  });
}

// --- Serveur applicatif ---------------------------------------------------

async function startApp() {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-scenario-'));
  const musicRoot = path.join(tmpRoot, 'music');
  fs.mkdirSync(path.join(musicRoot, 'Culture'), { recursive: true });

  // `server/config` lit ces variables au chargement et reste en cache : les
  // poser avant le PREMIER require du serveur, sinon `limits.musicRoot` reste
  // vide et `/api/library/chapters` répond 404 (aucun dossier configuré).
  process.env.MUSIC_ROOT = musicRoot;
  process.env.QUEUE_FILE = path.join(tmpRoot, 'queue.json');
  process.env.HOST = '127.0.0.1';
  process.env.PREFETCH_ENABLED = '0';

  const { embedFileChapters } = require(path.join(ROOT, 'server', 'youtube-chapters'));
  const fixture = path.join(musicRoot, ENTRY_PATH);
  fs.copyFileSync(SAMPLE, fixture);
  if (!embedFileChapters(fixture, TRACKS, { topLevelTitle: 'Compilation de test' })) {
    throw new Error('fixture: écriture des chapitres impossible');
  }

  const { createApp } = require(path.join(ROOT, 'server', 'server'));
  const express = createApp();
  const server = express.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const session = await fetch(base + '/api/session').then((response) => response.json());
  return { base, token: session.token, server, musicRoot, queueFile: process.env.QUEUE_FILE };
}

function api(pathname, options) {
  const opts = Object.assign({}, options || {});
  opts.headers = Object.assign({ 'X-Local-Token': app.token }, opts.headers || {});
  if (opts.body) opts.headers['Content-Type'] = 'application/json';
  return fetch(app.base + pathname, opts).then(async (response) => ({
    status: response.status,
    body: await response.json().catch(() => null),
  }));
}

async function seedQueue() {
  const posted = await api('/api/queue', {
    method: 'POST',
    body: JSON.stringify({ items: [{ src: 'local', path: ENTRY_PATH, title: 'Compilation de test' }] }),
  });
  if (posted.status !== 201) throw new Error('POST /api/queue: HTTP ' + posted.status);
}

// --- Page -----------------------------------------------------------------

async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  }, cdp.session);
  if (result.exceptionDetails) {
    const described = result.exceptionDetails.exception && result.exceptionDetails.exception.description;
    throw new Error(described || result.exceptionDetails.text || 'exception de page');
  }
  return result.result ? result.result.value : null;
}

const PAGE_HELPERS = `window.__scn = {
  sleep: function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); },
  until: async function (fn, ms) {
    var t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (fn()) return true; } catch (e) {}
      await new Promise(function (r) { setTimeout(r, 100); });
    }
    return false;
  },
  rows: function () { return Array.prototype.slice.call(document.querySelectorAll('#queue-body .queue-chapter-row')); },
  plays: function () { return Array.prototype.slice.call(document.querySelectorAll('#queue-body .queue-chapter-play')); },
  player: function (deck) { return (window.state && window.state.players) ? window.state.players[deck] : null; },
  cur: function (deck) {
    var p = window.__scn.player(deck);
    return (p && typeof p.getCurrentTime === 'function') ? p.getCurrentTime() : null;
  },
  stopAt: function () {
    return (window.state && window.state.stopAt) ? JSON.parse(JSON.stringify(window.state.stopAt)) : null;
  },
  owners: function () {
    var at = window.__scn.stopAt() || {};
    return Object.keys(at).filter(function (k) { return at[k] != null; });
  },
  playing: function () { return Array.prototype.slice.call(document.querySelectorAll('#queue-body .queue-chapter-row.is-playing')); },
  titles: function () { return window.__scn.rows().map(function (r) { return (r.textContent || '').trim(); }); },
}; true`;

async function bootPage() {
  const target = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const attached = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  cdp.session = attached.sessionId;
  await cdp.send('Page.enable', {}, cdp.session);
  await cdp.send('Runtime.enable', {}, cdp.session);
  await cdp.send('Page.navigate', { url: app.base + '/' }, cdp.session);

  const ready = await evaluate(`(async function () {
    var t0 = Date.now();
    while (Date.now() - t0 < 25000) {
      if (window.state && window.QueuePanel && document.getElementById('queue-open-btn')) return true;
      await new Promise(function (r) { setTimeout(r, 100); });
    }
    return false;
  })()`);
  if (!ready) throw new Error('la page n\'a pas fini de charger');
  await evaluate(PAGE_HELPERS);
}

// --- Invariants -----------------------------------------------------------

function record(name, verdict) {
  results.push({ name, ok: !!verdict.ok, detail: verdict.detail });
  const label = verdict.ok ? 'OK  ' : 'FAIL';
  console.log(label + '  ' + name + '  ' + JSON.stringify(verdict.detail));
}

// 1. Le ▶ d'une piste démarre à son cue, avance, et la voie s'arrête à la fin.
async function invariantPlayRange() {
  const verdict = await evaluate(`(async function () {
    var s = window.__scn;
    if (!(await s.until(function () { return s.plays().length >= 2; }, 20000))) {
      return { ok: false, detail: { reason: 'lignes de piste absentes', rows: s.rows().length } };
    }
    s.plays()[1].click();                       // 2e piste : cue 60 s, fin 120 s
    var started = await s.until(function () { return s.owners().length > 0; }, 10000);
    if (!started) return { ok: false, detail: { reason: 'aucune voie ne démarre' } };
    var deck = s.owners()[0];
    // La borne d'arrêt est posée avant que le média n'ait appliqué son seek :
    // on attend d'être réellement au cue avant de mesurer (sinon on lit 0).
    var atCue = await s.until(function () { return s.cur(deck) >= 59; }, 5000);
    var first = s.cur(deck);
    await s.sleep(1200);
    var second = s.cur(deck);
    var end = s.stopAt()[deck];
    var paused = !(second > first);
    return {
      ok: atCue && first >= 59 && first <= 64 && !paused && Math.abs(Number(end) - 120) < 0.01,
      detail: { deck: deck, cueReached: first, after: second, stopAt: end, advancing: !paused },
    };
  })()`);
  record('1. jouer une plage au cue', verdict);
  return verdict.ok;
}

// 3. La piste en cours est mise en avant, une seule, la bonne.
async function invariantFollowTrack() {
  const verdict = await evaluate(`(async function () {
    var s = window.__scn;
    var marked = await s.until(function () {
      var on = s.playing();
      return on.length === 1 && on[0].getAttribute('data-chapter') === '1';
    }, 8000);
    var on = s.playing();
    return {
      ok: marked && on[0].getAttribute('aria-current') === 'true',
      detail: {
        count: on.length,
        chapters: on.map(function (r) { return r.getAttribute('data-chapter'); }),
        aria: on[0] ? on[0].getAttribute('aria-current') : null,
        title: on[0] ? (on[0].textContent || '').trim().slice(0, 40) : null,
      },
    };
  })()`);
  record('3. suivre la piste en cours', verdict);
  return verdict.ok;
}

// 2. À la fin d'une plage, la suivante démarre sur l'autre voie.
async function invariantChain() {
  const verdict = await evaluate(`(async function () {
    var s = window.__scn;
    var owners = s.owners();
    if (owners.length !== 1) return { ok: false, detail: { reason: 'voie attendue unique', owners: owners } };
    var from = owners[0];
    var to = from === 'A' ? 'B' : 'A';
    var player = s.player(from);
    if (!player || typeof player.seekTo !== 'function') return { ok: false, detail: { reason: 'lecteur absent' } };
    player.seekTo(118.8);                       // 1,2 s avant la fin : la chaîne doit partir
    var chained = await s.until(function () {
      var at = s.stopAt();
      return at[to] != null;
    }, 12000);
    if (!chained) return { ok: false, detail: { reason: 'aucune bascule de voie', stopAt: s.stopAt() } };
    // La borne d'arrêt est posée avant que le média n'ait appliqué son seek :
    // on attend d'être réellement au cue de la piste enchaînée avant de mesurer
    // (même précaution que l'invariant 1, qui avait le même défaut).
    await s.until(function () { return s.cur(to) >= 119; }, 5000);
    var startTo = s.cur(to);
    await s.sleep(900);
    var afterTo = s.cur(to);
    // La voie sortante s'efface pendant 1,2 s : elle joue ENCORE pendant le
    // fondu. On attend la fin du fondu pour vérifier qu'elle est bien arrêtée.
    await s.sleep(1600);
    var beforeFrom = s.cur(from);
    await s.sleep(400);
    var afterFrom = s.cur(from);
    var at = s.stopAt();
    // La piste enchaînée doit démarrer à SON cue (120 s), pas au début du
    // fichier : sans cela, le morceau entendu n'est pas celui de la ligne.
    var startedAtCue = Math.abs(Number(startTo) - 120) < 5;
    return {
      ok: afterTo > startTo && startedAtCue
        && Math.abs(afterFrom - beforeFrom) < 0.3 && Math.abs(Number(at[to]) - 180) < 0.01,
      detail: {
        from: from, to: to, stopAt: at,
        nextStart: startTo, nextAfter: afterTo, startedAtCue: startedAtCue,
        outgoingStopped: Math.abs(afterFrom - beforeFrom) < 0.3,
      },
    };
  })()`);
  record('2. enchaîner sur l\'autre voie', verdict);
  return verdict.ok;
}

// 4. Playlist vidée puis compilation remise : les pistes reviennent.
async function invariantRestore() {
  await evaluate(`window.QueuePanel.clearAll()`);
  const emptied = await evaluate(`window.__scn.until(function () { return window.__scn.rows().length === 0; }, 8000)`);
  await seedQueue();
  const verdict = await evaluate(`(async function () {
    var s = window.__scn;
    await window.QueuePanel.refresh();
    var back = await s.until(function () { return s.rows().length === 3; }, 25000);
    return {
      ok: back,
      detail: { emptiedFirst: ${emptied}, rows: s.rows().length, titles: s.titles() },
    };
  })()`);
  record('4. retrouver les pistes après un vidage', verdict);
  return verdict.ok;
}

// 5. Fermer puis rouvrir la popup : les pistes sont déployées.
async function invariantReopen() {
  const verdict = await evaluate(`(async function () {
    var s = window.__scn;
    window.QueuePanel.close();
    await s.sleep(200);
    window.QueuePanel.open();
    var shown = await s.until(function () {
      var rows = s.rows();
      return rows.length === 3 && rows.every(function (r) { return r.offsetParent !== null; });
    }, 8000);
    return { ok: shown, detail: { rows: s.rows().length, visible: s.rows().filter(function (r) { return r.offsetParent !== null; }).length } };
  })()`);
  record('5. réouvrir la playlist', verdict);
  return verdict.ok;
}

// 6. Pendant le mix, le filtre est verrouillé.
async function invariantSearchLocked() {
  const verdict = await evaluate(`(async function () {
    var s = window.__scn;
    var toggle = document.getElementById('queue-mix-toggle');
    var input = document.getElementById('queue-search-input');
    if (!toggle || !input) return { ok: false, detail: { reason: 'contrôles absents' } };
    toggle.click();
    var locked = await s.until(function () { return input.disabled === true; }, 20000);
    var before = window.QueuePanel.query();
    window.QueuePanel.setQuery('zzz');
    var after = window.QueuePanel.query();
    var refused = after === before;
    toggle.click();
    var released = await s.until(function () { return input.disabled === false; }, 15000);
    return { ok: locked && refused && released, detail: { locked: locked, refused: refused, released: released, query: { before: before, after: after } } };
  })()`);
  record('6. filtrer verrouillé pendant le mix', verdict);
  return verdict.ok;
}

// Parent row play must not wait indefinitely for the first audio unlock.
async function invariantRowPlayWhileUnlockPending() {
  const verdict = await evaluate(`(async function () {
    var s = window.__scn;
    var button = document.querySelector('#queue-body .queue-row .queue-play');
    if (!button) return { ok: false, detail: { reason: 'bouton de ligne absent' } };
    ['A', 'B'].forEach(function (deck) {
      var player = s.player(deck);
      if (player && player.pauseVideo) player.pauseVideo();
    });
    var original = window.AudioEngine.resume;
    var calls = 0;
    window.AudioEngine.resume = function () {
      calls += 1;
      if (calls === 1) return new Promise(function () {});
      return original.apply(this, arguments);
    };
    try {
      button.click();
      var started = await s.until(function () {
        return ['A', 'B'].some(function (deck) {
          var player = s.player(deck);
          return window.DeckRuntime.get(deck).owner === 'manual'
            && player && player.getPlayerState() === 1 && s.cur(deck) > 0;
        });
      }, 10000);
      var deck = ['A', 'B'].find(function (d) { return window.DeckRuntime.get(d).owner === 'manual'; });
      var first = deck ? s.cur(deck) : null;
      await s.sleep(1000);
      var second = deck ? s.cur(deck) : null;
      return { ok: started && second > first, detail: { deck: deck || null, first: first, after: second, resumeCalls: calls } };
    } finally {
      window.AudioEngine.resume = original;
    }
  })()`);
  record('7. ▶ de ligne avec déverrouillage en attente', verdict);
  return verdict.ok;
}

// --- Déroulé --------------------------------------------------------------

// Le serveur journalise chaque requête (`requestLogger`). Ce scénario fait des
// dizaines d'appels : on masque ces lignes pour que le verdict reste lisible,
// sans toucher au serveur ni à son journal quand c'est lui qui tourne.
function quietRequestLog() {
  const print = console.log.bind(console);
  console.log = function (...args) {
    if (/^(API|HTTP) /.test(String(args[0] === undefined ? '' : args[0]))) return;
    print(...args);
  };
}

async function run() {
  if (!fs.existsSync(SAMPLE)) skip('fixture absente : ' + path.relative(ROOT, SAMPLE));
  quietRequestLog();

  const binary = findChrome();
  if (binary === 'missing') skip('aucun Chrome trouvé (CHROME_BIN pour en désigner un)');

  app = await startApp();
  await seedQueue();

  if (binary) {
    chrome = await launchChrome(binary);
    cdp = await attach(chrome.url);
  } else {
    const endpoint = process.env.CHROME_CDP_URL.replace(/\/$/, '');
    const version = await fetch(endpoint + '/json/version').then((response) => response.json());
    cdp = await attach(version.webSocketDebuggerUrl);
  }

  await bootPage();
  await evaluate('window.QueuePanel.open(); true');

  await invariantPlayRange();
  await invariantFollowTrack();
  await invariantChain();
  await invariantRestore();
  await invariantReopen();
  await invariantSearchLocked();
  await invariantRowPlayWhileUnlockPending();

  const failed = results.filter((entry) => !entry.ok);
  console.log('');
  console.log(failed.length
    ? '✗ ' + failed.length + '/' + results.length + ' invariants en échec.'
    : '✓ ' + results.length + '/' + results.length + ' invariants verts.');
  return failed.length ? 1 : 0;
}

async function cleanup() {
  try { if (cdp) cdp.close(); } catch (_) { /* ignore */ }
  try { if (chrome) chrome.child.kill(); } catch (_) { /* ignore */ }
  try { if (chrome) fs.rmSync(chrome.profile, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  try { if (app) app.server.close(); } catch (_) { /* ignore */ }
  try { if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
}

run()
  .then((code) => cleanup().then(() => process.exit(code)))
  .catch(async (error) => {
    console.error('ERREUR:', error && error.message ? error.message : error);
    await cleanup();
    process.exit(1);
  });
