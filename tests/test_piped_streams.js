/* English summary: Exhaustive contract tests for js/piped-streams.js — selection, CORS URLs,
 *   cache/refresh, local-backend fallback and error classification. */
'use strict';
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let failures = 0;
function check(name, fn) {
  try { fn(); } catch (e) { failures += 1; console.error('✗ ' + name + ' : ' + e.message); }
}
function eq(name, actual, expected) {
  check(name, function () {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new Error('attendu ' + b + ' obtenu ' + a);
  });
}
function ok(name, cond) {
  check(name, function () { if (!cond) throw new Error('condition fausse'); });
}

// ---------------------------------------------------------------- harnais réseau
global.window = { location: { protocol: 'http:' } };
global.localStorage = { getItem() { return null; }, setItem() {}, removeItem() {} };

const fetched = [];
let localReply = null;       // null | Response-like | Error | function(url)
let pipedReply = null;       // function(url) -> Response-like | Error

function response(status, body, opts) {
  opts = opts || {};
  return {
    ok: status >= 200 && status < 300,
    status: status,
    text: async function () {
      if (opts.textThrows) throw new Error('corps illisible');
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
    json: async function () {
      if (opts.badJson) throw new SyntaxError('Unexpected token');
      return typeof body === 'string' ? JSON.parse(body) : body;
    },
  };
}

function hanging(opts) {
  return new Promise(function (_resolve, reject) {
    if (opts && opts.signal) {
      opts.signal.addEventListener('abort', function () {
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      });
    }
  });
}

let hangLocal = false;
async function fakeFetch(url, opts) {
  fetched.push(String(url));
  if (opts && opts.signal && opts.signal.aborted) {
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    throw abort;
  }
  const u = String(url);
  if (u.indexOf('/api/streams/') === 0) {
    if (hangLocal) return hanging(opts);
    if (localReply instanceof Error) throw localReply;
    if (typeof localReply === 'function') return localReply(u);
    if (!localReply) throw new Error('appel local inattendu');
    return localReply;
  }
  if (typeof pipedReply === 'function') {
    const r = pipedReply(u);
    if (r instanceof Error) throw r;
    return r;
  }
  throw new Error('appel Piped inattendu : ' + u);
}

global.fetch = fakeFetch;

require(path.join(ROOT, 'js/config.js'));
const CFG = window.YT_CONFIG;
CFG.PIPED_INSTANCES = ['a.piped.test', 'b.piped.test'];
CFG.PIPED_STREAM_TTL_MS = 60000;
CFG.PIPED_INSTANCE_TIMEOUT_MS = 50;
CFG.LOCAL_BACKEND_TIMEOUT_MS = 50;
require(path.join(ROOT, 'js/piped-streams.js'));
const P = window.PipedStreams;

// LocalAPI : présent par défaut, `available` pilotable.
let localAvailable = true;
window.LocalAPI = {
  available: function () { return localAvailable; },
  fetch: function (url, opts) { return fakeFetch(url, opts); },
};

function okBody(over) {
  return Object.assign({
    title: ' Piste ',
    duration: 120,
    uploader: 'Tester',
    thumbnailUrl: 'https://x/img.jpg',
    proxyUrl: 'https://a.piped.test/proxy/',
    audioStreams: [{ url: 'https://rr1.googlevideo.com/a', format: 'M4A', bitrate: 128, mimeType: 'audio/mp4' }],
    videoStreams: [],
  }, over || {});
}

function reset() {
  fetched.length = 0;
  localReply = null;
  pipedReply = null;
  hangLocal = false;
  localAvailable = true;
  P.clearCache();
}

(async function main() {
  // ======================================================= selectBestAudio
  eq('selectBestAudio(null) → null', P.selectBestAudio(null), null);
  eq('listes absentes → null', P.selectBestAudio({}), null);
  eq('listes vides → null', P.selectBestAudio({ audioStreams: [], videoStreams: [] }), null);

  const streams = [
    { url: 'https://x/a.webm', format: 'WEBMA', bitrate: 900 },
    { url: 'https://x/b.m4a', format: 'M4A', bitrate: 300 },
    { url: 'https://x/c.opus', format: 'OPUS', bitrate: 100 },
    { url: 'https://x/d.m4a', format: 'M4A', bitrate: 400 },
  ];
  const best = P.selectBestAudio({ audioStreams: streams, videoStreams: [] });
  eq('OPUS gagne malgré un bitrate plus faible', best.stream.url, 'https://x/c.opus');
  eq('kind audio', best.kind, 'audio');

  const noOpus = P.selectBestAudio({ audioStreams: [streams[1], streams[3]], videoStreams: [] });
  eq('à format égal, bitrate le plus haut', noOpus.stream.url, 'https://x/d.m4a');

  const withMuxed = [
    { url: 'https://x/mp4', format: 'MP4', bitrate: 50, mimeType: 'video/mp4' },
    { url: 'https://x/odd', format: 'weird', mimeType: 'x/y', bitrate: 10 },
  ];
  eq('mp4 muxé classé avant un format inconnu',
    P.selectBestAudio({ audioStreams: withMuxed, videoStreams: [] }).stream.url, 'https://x/mp4');

  eq('sans url → ignoré',
    P.selectBestAudio({ audioStreams: [{ format: 'OPUS' }], videoStreams: [] }), null);
  eq('videoOnly ignoré dans audioStreams',
    P.selectBestAudio({ audioStreams: [{ url: 'https://x/v', videoOnly: true }], videoStreams: [] }), null);

  const muxedOnly = P.selectBestAudio({
    audioStreams: [],
    videoStreams: [
      { url: 'https://x/big', bitrate: 2000 },
      { url: 'https://x/small', bitrate: 300 },
      { url: 'https://x/vonly', bitrate: 100, videoOnly: true },
      { url: 'https://x/nobitrate' },
    ],
  });
  eq('repli muxé : plus petit bitrate', muxedOnly.stream.url, 'https://x/small');
  eq('kind video-fallback', muxedOnly.kind, 'video-fallback');
  const noBitrates = P.selectBestAudio({ videoStreams: [{ url: 'https://x/1' }, { url: 'https://x/2' }] });
  ok('bitrate absent → Infinity comparé sans planter', !!noBitrates.stream);

  // ==================================================== buildCorsSafeUrl
  eq('pas de flux → ""', P.buildCorsSafeUrl(null, 'https://p'), '');
  eq('flux sans url → ""', P.buildCorsSafeUrl({}, 'https://p'), '');
  eq('pipedproxy conservé',
    P.buildCorsSafeUrl({ url: 'https://pipedproxy.kavin.rocks/x?h=1' }, 'https://p'),
    'https://pipedproxy.kavin.rocks/x?h=1');
  eq('proxy inline conservé',
    P.buildCorsSafeUrl({ url: 'https://proxy.a.piped.test/videoplayback?itag=251' }, 'https://p'),
    'https://proxy.a.piped.test/videoplayback?itag=251');
  eq('proxy inline hors piped mais /videoplayback + proxy.',
    P.buildCorsSafeUrl({ url: 'https://proxy.cdn.io/videoplayback?id=1' }, 'https://p'),
    'https://proxy.cdn.io/videoplayback?id=1');
  eq('googlevideo direct → proxifié',
    P.buildCorsSafeUrl({ url: 'https://rr3.googlevideo.com/videoplayback?a=b' }, 'https://proxy.a.piped.test/'),
    'https://proxy.a.piped.test/?url=' + encodeURIComponent('https://rr3.googlevideo.com/videoplayback?a=b'));
  eq('youtube.com direct → proxifié sans double slash',
    P.buildCorsSafeUrl({ url: 'https://www.youtube.com/x' }, 'https://piped.test/'),
    'https://piped.test/?url=' + encodeURIComponent('https://www.youtube.com/x'));
  eq('odycdn direct → proxifié',
    P.buildCorsSafeUrl({ url: 'https://cdn.odycdn.com/y' }, 'https://piped.test'),
    'https://piped.test/?url=' + encodeURIComponent('https://cdn.odycdn.com/y'));
  eq('lbry direct → proxifié',
    P.buildCorsSafeUrl({ url: 'https://player.lbry.com/z' }, 'https://piped.test'),
    'https://piped.test/?url=' + encodeURIComponent('https://player.lbry.com/z'));
  eq('direct sans proxyUrl → tel quel',
    P.buildCorsSafeUrl({ url: 'https://rr1.googlevideo.com/x' }, ''),
    'https://rr1.googlevideo.com/x');
  eq('relative /api/audio → telle quelle',
    P.buildCorsSafeUrl({ url: '/api/audio/abc' }, 'https://piped.test'), '/api/audio/abc');
  eq('URL inconnue → telle quelle',
    P.buildCorsSafeUrl({ url: 'https://elsewhere.test/x' }, 'https://piped.test'), 'https://elsewhere.test/x');
  eq('url non-chaîne laissée telle quelle (comportement actuel)', P.buildCorsSafeUrl({ url: 42 }, 'https://p'), 42);

  eq('corsUrl déjà calculée', P.getCorsSafeUrl({}, { corsUrl: 'https://c' }), 'https://c');
  eq('getCorsSafeUrl recalcule', P.getCorsSafeUrl({ proxyUrl: 'https://p' }, { url: '/api/audio/1' }), '/api/audio/1');
  eq('getCorsSafeUrl sans argument → ""', P.getCorsSafeUrl(null, null), '');

  // ==================================================== formatFrenchDate
  eq('date ISO', P.formatFrenchDate('2008-04-18'), '18 avr. 2008');
  eq('date compacte', P.formatFrenchDate('20080418'), '18 avr. 2008');
  eq('timestamp secondes', P.formatFrenchDate(1208476800), '18 avr. 2008');
  eq('chaîne vide', P.formatFrenchDate(''), '');
  eq('invalide', P.formatFrenchDate('pas une date'), '');
  eq('timestamp hors plage rejeté', P.formatFrenchDate(9999999999999), '');
  eq('null', P.formatFrenchDate(null), '');
  eq('mois inconnu → libellé vide', P.formatFrenchDate('2008-13-01'), '1  2008');

  // ================================================= varianles de réponse
  reset();
  localReply = response(200, okBody());
  const entry = await P.fetchStreamInfo('abc123XYZ_-');
  eq('source locale marquée', entry.instance, 'local');
  eq('titre trimé', entry.title, 'Piste');
  eq('durée M:SS', entry.duration, '2:00');
  eq('secondes brutes', entry.durationSeconds, 120);
  eq('scratchEligible vrai', entry.scratchEligible, true);
  eq('uploader', entry.uploader, 'Tester');
  eq('vignette', entry.thumbnailUrl, 'https://x/img.jpg');
  eq('proxyUrl conservé tel quel', entry.proxyUrl, 'https://a.piped.test/proxy/');
  eq('corsUrl annoté sur le flux',
    entry.audioStreams[0].corsUrl,
    'https://a.piped.test/proxy/?url=' + encodeURIComponent('https://rr1.googlevideo.com/a'));
  eq('bestAudio pré-calculé', entry.bestAudio.stream.format, 'M4A');
  eq('expiration = TTL', entry.expiresAt - entry.fetchedAt, CFG.PIPED_STREAM_TTL_MS);
  eq('chémin exporté //api/streams', fetched[0], '/api/streams/abc123XYZ_-');

  const durations = [[0, '0:00', false], [59, '0:59', true], [61, '1:01', true], [3725, '1:02:05', false], [600, '10:00', true], [601, '10:01', false]];
  for (const [sec, label, eligible] of durations) {
    reset();
    localReply = response(200, okBody({ duration: sec }));
    const e = await P.fetchStreamInfo('abc123XYZ_-');
    eq('durée ' + sec, e.duration, label);
    eq('scratchEligible ' + sec, e.scratchEligible, eligible);
  }

  reset();
  localAvailable = false;
  pipedReply = function () {
    return response(200, okBody({
      title: '', uploader: '', uploaderName: 'NomPiped', duration: 'abc',
      thumbnailUrl: 'ftp://nope', thumbnails: 'https://x/fallback.jpg',
      views: '42', uploadDate: '2024-01-31', description: '  une description  ',
      audioStreams: null, videoStreams: [{ url: 'https://v/mux', bitrate: 400 }],
    }));
  };
  const loose = await P.fetchStreamInfo('loose1');
  eq('audioStreams absent → []', loose.audioStreams, []);
  eq('uploaderName en repli', loose.uploader, 'NomPiped');
  eq('vignette repli thumbnails', loose.thumbnailUrl, 'https://x/fallback.jpg');
  eq('durée invalide → ""', loose.duration, '');
  eq('durée 0 → non scratch', loose.durationSeconds, 0);
  eq('views numérique', loose.views, 42);
  eq('date française', loose.uploadDateLabel, '31 janv. 2024');
  eq('description trimée', loose.description, 'une description');
  eq('repli vidéo sélectionné', loose.bestAudio.kind, 'video-fallback');
  eq('videoStreams annotés', loose.videoStreams[0].corsUrl, 'https://v/mux');

  // ============================================== backend local en échec
  reset();
  localReply = response(503, { error: 'yt-dlp absent' });
  pipedReply = function () { return response(200, okBody({ title: 'Piped' })); };
  const after503 = await P.fetchStreamInfo('fallback1');
  eq('503 local → cascade Piped', after503.title, 'Piped');
  eq('instance Piped retenue', after503.instance, 'a.piped.test');

  reset();
  localReply = response(500, 'Sign in to confirm you\'re not a bot');
  pipedReply = function () { return response(500, { error: 'Sign in to confirm' }); };
  let antiErr = null;
  try { await P.fetchStreamInfo('antibot1'); } catch (e) { antiErr = e; }
  eq('anti-bot prime sur l\'erreur réseau', antiErr.kind, 'piped-streams');
  eq('signature anti-bot propagée', antiErr.isAntiBot, true);
  ok('message anti-bot conservé', /Sign in/.test(antiErr.message));

  reset();
  localReply = new Error('ECONNREFUSED');
  pipedReply = function () { return response(200, okBody()); };
  eq('réseau local KO → Piped', (await P.fetchStreamInfo('fallback2')).instance, 'a.piped.test');

  reset();
  localReply = response(200, { audioAvailable: false, audioStreams: [] });
  pipedReply = function () { return response(200, okBody()); };
  eq('aucun flux local → Piped', (await P.fetchStreamInfo('fallback3')).instance, 'a.piped.test');

  reset();
  localReply = response(200, okBody(), { badJson: true });
  pipedReply = function () { return response(200, okBody()); };
  eq('JSON local illisible → Piped', (await P.fetchStreamInfo('fallback4')).instance, 'a.piped.test');

  reset();
  localReply = response(500, 'oops', { textThrows: true });
  pipedReply = function () { return response(200, okBody()); };
  eq('corps d\'erreur illisible → Piped', (await P.fetchStreamInfo('fallback5')).instance, 'a.piped.test');

  // =================================================== cascade Piped
  reset();
  localAvailable = false;
  pipedReply = function (url) {
    if (url.indexOf('a.piped.test') !== -1) return response(502, { error: 'down' });
    return response(200, okBody({ title: 'Deuxième' }));
  };
  const second = await P.fetchStreamInfo('cascade1');
  eq('première instance KO → seconde', second.title, 'Deuxième');
  eq('instance retenue = seconde', second.instance, 'b.piped.test');
  eq('deux appels réseau', fetched.length, 2);

  reset();
  localAvailable = false;
  pipedReply = function (url) {
    if (url.indexOf('a.piped.test') !== -1) return response(500, 'down', { textThrows: true });
    return response(200, okBody());
  };
  eq('corps d\'erreur Piped illisible → instance suivante',
    (await P.fetchStreamInfo('cascade2')).instance, 'b.piped.test');

  reset();
  localAvailable = false;
  pipedReply = function () { return response(200, { error: 'Video unavailable' }); };
  let noneErr = null;
  try { await P.fetchStreamInfo('cascade3'); } catch (e) { noneErr = e; }
  eq('aucun flux → kind piped-streams', noneErr.kind, 'piped-streams');
  eq('videoId conservé', noneErr.videoId, 'cascade3');
  eq('pas anti-bot', noneErr.isAntiBot, false);
  ok('message = dernière instance', /aucun flux/.test(noneErr.message));

  reset();
  localAvailable = false;
  pipedReply = function () { return new Error('réseau coupé'); };
  let netErr = null;
  try { await P.fetchStreamInfo('cascade4'); } catch (e) { netErr = e; }
  ok('échec réseau partout → message dernier', /réseau coupé/.test(netErr.message));
  eq('reason absente tolérée', netErr.reason, undefined);

  reset();
  localAvailable = false;
  CFG.PIPED_INSTANCES = [];
  let noSource = null;
  try { await P.fetchStreamInfo('cascade5'); } catch (e) { noSource = e; }
  ok('aucune source → message générique', /Aucune source disponible/.test(noSource.message));
  CFG.PIPED_INSTANCES = ['a.piped.test', 'b.piped.test'];

  reset();
  localReply = response(200, okBody(), { badJson: true });
  localAvailable = false;
  pipedReply = function () { return response(200, okBody(), { badJson: true }); };
  let nonJson = null;
  try { await P.fetchStreamInfo('cascade6'); } catch (e) { nonJson = e; }
  ok('les deux JSON illisibles → échec classé', /réponse non JSON/.test(nonJson.message));

  // ============================================ LocalAPI indisponible / cassé
  reset();
  window.LocalAPI.available = function () { throw new Error('boom'); };
  pipedReply = function () { return response(200, okBody()); };
  eq('available() qui lève → Piped', (await P.fetchStreamInfo('nolocal1')).instance, 'a.piped.test');
  window.LocalAPI.available = function () { return localAvailable; };

  reset();
  window.LocalAPI = undefined;
  localAvailable = true;
  pipedReply = function () { return response(200, okBody()); };
  eq('sans LocalAPI → Piped direct', (await P.fetchStreamInfo('nolocal2')).instance, 'a.piped.test');
  window.LocalAPI = {
    available: function () { return localAvailable; },
    fetch: function (url, opts) { return fakeFetch(url, opts); },
  };

  // ======================================================== annulation
  reset();
  hangLocal = true;
  pipedReply = function () { return response(200, okBody()); };
  const ctrl = new AbortController();
  const pending = P.fetchStreamInfo('abort0001', ctrl.signal);
  await Promise.resolve();
  ctrl.abort();
  let abortErr = null;
  try { await pending; } catch (e) { abortErr = e; }
  eq('annulation en vol → AbortError, pas piped-streams', abortErr && abortErr.name, 'AbortError');
  eq('aucune cascade Piped après annulation', fetched.filter(function (u) { return u.indexOf('https://') === 0; }).length, 0);
  hangLocal = false;

  reset();
  localReply = response(200, okBody());
  const pre = new AbortController();
  pre.abort();
  let preErr = null;
  try { await P.fetchStreamInfo('abort0002', pre.signal); } catch (e) { preErr = e; }
  eq('signal déjà annulé → AbortError', preErr && preErr.name, 'AbortError');

  reset();
  localAvailable = false;
  let pipedCalls = 0;
  pipedReply = function () { pipedCalls += 1; return response(200, okBody()); };
  const ctrl2 = new AbortController();
  ctrl2.abort();
  let abortPiped = null;
  try { await P.fetchStreamInfo('abort0003', ctrl2.signal); } catch (e) { abortPiped = e; }
  eq('signaux annulés transmis à Piped → AbortError', abortPiped && abortPiped.name, 'AbortError');
  eq('aucune instance sollicitée pour un signal déjà annulé', pipedCalls, 0);

  // ======================================================== délai dépassé
  reset();
  hangLocal = true;
  pipedReply = function () { return response(200, okBody()); };
  eq('timeout local → Piped', (await P.fetchStreamInfo('timeout1')).instance, 'a.piped.test');
  hangLocal = false;

  // ============================================================ cache
  reset();
  localReply = response(200, okBody());
  const e1 = await P.fetchStreamInfo('cache001');
  const e2 = await P.fetchStreamInfo('cache001');
  ok('cache : même objet', e1 === e2);
  eq('cache : un seul fetch', fetched.length, 1);
  eq('getCachedStream lit', P.getCachedStream('cache001').videoId, 'cache001');
  eq('getCachedStream sans id → null', P.getCachedStream(''), null);
  eq('getCachedStream inconnu → null', P.getCachedStream('inconnu'), null);

  CFG.PIPED_STREAM_TTL_MS = 5;
  reset();
  localReply = response(200, okBody());
  await P.fetchStreamInfo('cache002');
  await new Promise(function (r) { setTimeout(r, 12); });
  eq('entrée expirée évincée', P.getCachedStream('cache002'), null);
  localReply = response(200, okBody({ title: 'Refetch' }));
  const refreshed = await P.fetchStreamInfo('cache002');
  eq('re-fetch après expiration', refreshed.title, 'Refetch');
  eq('deux fetches', fetched.length, 2);
  CFG.PIPED_STREAM_TTL_MS = 60000;

  reset();
  localReply = response(200, okBody());
  await P.fetchStreamInfo('cache003');
  P.clearCache('cache003');
  eq('clearCache(id) vide une entrée', P.getCachedStream('cache003'), null);
  await P.fetchStreamInfo('cache004');
  P.clearCache();
  eq('clearCache() vide tout', P.getCachedStream('cache004'), null);

  // ==================================================== refreshStream
  reset();
  localReply = response(200, okBody({ title: 'V1' }));
  await P.fetchStreamInfo('refresh01');
  localReply = response(200, okBody({ title: 'V2' }));
  const re = await P.refreshStream('refresh01');
  eq('refresh ignore le cache', re.title, 'V2');
  eq('refresh a re-fetché', fetched.length, 2);
  let refreshErr = null;
  try { await P.refreshStream('!!'); } catch (e) { refreshErr = e; }
  eq('refresh id invalide', refreshErr.kind, 'invalid-id');

  // ==================================================== classifyError
  eq('abort silencieux', P.classifyError({ name: 'AbortError' }), { kind: 'abort', message: '' });
  eq('invalid-id', P.classifyError({ kind: 'invalid-id' }).kind, 'invalid-id');
  eq('piped-streams', P.classifyError({ kind: 'piped-streams' }).kind, 'piped-streams');
  ok('message piped-streams orienté', /Aucun flux Piped/.test(P.classifyError({ kind: 'piped-streams' }).message));
  const anti = P.classifyError({ kind: 'piped-streams', isAntiBot: true });
  eq('anti-bot classé à part', anti.kind, 'piped-antibot');
  ok('anti-bot oriente vers IFrame', /IFrame/.test(anti.message));
  const net = P.classifyError(new Error('x'));
  eq('défaut réseau', net.kind, 'network');
  ok('message réseau', /réseau ou CORS/.test(net.message));
  eq('null → network', P.classifyError(null).kind, 'network');
  eq('constantes de format', P.FORMATS, { OPUS: 'opus', M4A: 'm4a', WEBMA: 'webma' });

  // ==================================================== id normalisation
  for (const bad of ['', '   ', 'abc', '!bad!', 'x'.repeat(16), null, undefined, 'abc def']) {
    let err = null;
    try { await P.fetchStreamInfo(bad); } catch (e) { err = e; }
    eq('id refusé : ' + JSON.stringify(bad), err && err.kind, 'invalid-id');
  }
  reset();
  localReply = response(200, okBody());
  eq('id avec espaces autour accepté', (await P.fetchStreamInfo('  abc123XYZ_-  ')).videoId, 'abc123XYZ_-');

  if (failures) {
    console.error(failures + ' vérification(s) en échec.');
    process.exit(1);
  }
  console.log('PipedStreams : contrat complet vérifié.');
})().catch(function (e) { console.error(e); process.exit(1); });
