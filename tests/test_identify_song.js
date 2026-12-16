/* English summary: Verify the local-song identification dialog and confirmed tag flow. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const html = `<!doctype html><html><body>
  <button id="deck-identify-song-a" data-deck="A" hidden></button>
  <button id="deck-identify-song-b" data-deck="B" hidden></button>
  <dialog id="identify-song-dialog">
    <ol id="identify-song-process"></ol><p id="identify-song-status"></p>
    <details id="identify-audio-info" hidden><summary><span></span><span id="identify-audio-info-brief"></span></summary><dl id="identify-audio-info-list"></dl></details>
    <select id="identify-song-candidate"></select>
    <img id="identify-song-artwork" hidden><input id="identify-file-name">
    <div id="identify-song-fields" hidden>
      <input id="identify-tag-title"><input id="identify-tag-artist"><input id="identify-tag-album">
      <input id="identify-tag-date"><input id="identify-tag-genre"><input id="identify-tag-track">
    </div>
    <button id="identify-song-cancel"></button><button id="identify-song-save" disabled></button>
    <button id="identify-song-close"></button>
  </dialog>
</body></html>`;
const dom = new JSDOM(html, { url: 'http://127.0.0.1:5400/', runScripts: 'outside-only', pretendToBeVisual: true });
const win = dom.window;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const wait = async () => { for (let i = 0; i < 5; i += 1) await tick(); };
const requests = [];
let written = null;
let permissionPath = '';
const file = new win.File([new Uint8Array(20)], 'piste 1.mp3', { type: 'audio/mpeg' });

win.I18n = { t: (key) => key, getLanguage: () => 'fr' };
win.YT_CONFIG = { STORAGE_KEYS: { ACOUSTID_APP_KEY: 'acoustidAppKey', ACOUSTID_USER_KEY: 'acoustidUserKey' } };
win.localStorage.setItem('acoustidAppKey', 'client-test-key');
win.localStorage.setItem('acoustidUserKey', 'user-test-key');
const dialog = win.document.getElementById('identify-song-dialog');
dialog.showModal = function () { this.open = true; };
dialog.close = function () { this.open = false; };
win.LocalAPI = {
  available: () => true,
  fetch: async (url, options) => {
    requests.push({ url, options: options || {} });
    if (url === '/api/identify') return { ok: true, json: async () => ({
      matched: true,
      acoustidFallbackAvailable: true,
      hasArtwork: false,
      existingTags: { artist: 'Artiste déjà présent' },
      matches: [{ recordingId: 'shazam-93293428', title: 'Titre trouvé', artist: 'Artiste proposé', provider: 'Shazam' }],
    }) };
    if (url === '/api/identify/recording') return { ok: true, json: async () => ({ tags: {
      title: 'Titre Shazam', artist: 'Artiste Shazam', album: 'Album trouvé', date: '2002', genre: 'Pop', track: '3',
    }, artwork: { mimeType: 'image/jpeg', data: 'AAECAw==' } }) };
    if (url === '/api/identify/save') {
      playlistSaveRequest = JSON.parse(options.body);
      return { ok: true, json: async () => ({ path: 'Album/Artiste Shazam-Titre Shazam.mp3', fileName: 'Artiste Shazam-Titre Shazam.mp3' }) };
    }
    if (url === '/api/identify/tagged-file') return {
      ok: true,
      blob: async () => new win.Blob(['tagged mp3 bytes'], { type: 'audio/mpeg' }),
    };
    if (url === '/api/queue/local-path') return { ok: true, json: async () => ({ updated: 1 }) };
    throw new Error('Unexpected endpoint ' + url);
  },
};
// Fiche technique : en-tête lu localement, indépendamment de l'identification.
// La mise en forme est celle du module réel (`AudioInfo.format`), partagée avec
// le bandeau now-playing.
const inspected = [];
const audioInfoModule = require('../js/audio-info');
win.AudioInfo = Object.assign({}, audioInfoModule, {
  inspect: async (source) => {
    inspected.push(source);
    return {
      container: 'MP3', codec: 'MPEG-1 Layer III', bitrate: 320, mode: 'CBR',
      sampleRate: 44100, channels: 2, bitDepth: null, duration: 225, size: 7400000,
      tags: { version: 'ID3v2.3', size: 12000, artwork: true, artworkMime: 'image/jpeg', artworkSize: 42000,
        title: 'Titre intégré', artist: 'Artiste intégré', album: '', date: '', genre: '', track: '' },
    };
  },
});
win.state = {
  sourceKind: { A: 'local', B: 'youtube' },
  localFiles: { A: file },
  localQueuePaths: { A: '__picked__/one/piste 1.mp3' },
  players: {
    A: { lastLocalPath: '', lastLocalTitle: '', lastLocalArtist: '' },
    B: { lastLocalPath: '', lastLocalTitle: '', lastLocalArtist: '' },
  },
};
win.FolderLibrary = {
  requestWriteAccess: async (p) => { permissionPath = p; return true; },
  writeFile: async (p, blob) => { written = { path: p, blob }; return true; },
  renameFile: async (p, name, blob) => {
    written = { path: p, name: name, blob };
    return { path: p.replace(/[^/]+$/, name), file: { name: name, type: 'audio/mpeg', size: 100, arrayBuffer: async () => new ArrayBuffer(20) } };
  },
};
let updateCalls = 0;
let playlistRefreshes = 0;
let playlistSaveRequest = null;
const playlistItem = { src: 'local', id: 'Album/piste.mp3', path: 'Album/piste.mp3', title: 'piste' };
win.QueuePanel = {
  items: () => [playlistItem],
  refresh: () => { playlistRefreshes += 1; return Promise.resolve(); },
};
win.updateNowPlaying = () => { updateCalls += 1; };
win.eval(fs.readFileSync(path.join(ROOT, 'js/identify-song.js'), 'utf8'));
win.IdentifySong.init();

(async function main() {
  const buttonA = win.document.getElementById('deck-identify-song-a');
  const buttonB = win.document.getElementById('deck-identify-song-b');
  assert.strictEqual(buttonA.hidden, false, 'le bouton apparaît pour un MP3 chargé en local');
  assert.strictEqual(buttonB.hidden, true, 'le bouton reste caché pour une piste distante');

  win.IdentifySong.identify('A');
  await wait();
  assert.strictEqual(dialog.open, true, 'la fenêtre d’identification s’ouvre');
  const identifyApiRequest = requests.find((item) => item.url === '/api/identify');
  assert.strictEqual(identifyApiRequest.options.headers['Acoustid-App-Key'], 'client-test-key', 'la clé d’application est transmise au backend via un en-tête');
  assert.strictEqual(identifyApiRequest.options.headers['Acoustid-User-Key'], 'user-test-key', 'la clé personnelle est transmise séparément pour les requêtes AcoustID');
  assert.strictEqual(win.document.getElementById('identify-song-status').textContent, 'identify.review');
  assert.strictEqual(win.document.getElementById('identify-tag-title').value, 'Titre Shazam');
  assert.strictEqual(win.document.getElementById('identify-song-artwork').hidden, false, 'la pochette est prévisualisée');
  assert(win.document.getElementById('identify-song-process').children.length >= 5, 'les étapes d’identification restent tracées');
  const artist = win.document.getElementById('identify-tag-artist');
  assert.strictEqual(artist.value, 'Artiste déjà présent', 'un tag existant reste affiché');
  assert.strictEqual(artist.readOnly, false, 'un tag existant reste éditable');

  const title = win.document.getElementById('identify-tag-title');
  title.value = 'Titre corrigé par l’utilisateur';
  title.dispatchEvent(new win.Event('input', { bubbles: true }));
  const save = win.document.getElementById('identify-song-save');
  assert.strictEqual(win.document.getElementById('identify-file-name').value, 'Artiste déjà présent-Titre corrigé par l’utilisateur.mp3');
  assert.strictEqual(save.disabled, false, 'l’action attend un aperçu complet');
  save.click();
  await wait();

  assert.strictEqual(permissionPath, '__picked__/one/piste 1.mp3', 'la permission d’écriture du handle est demandée');
  assert(written && written.path === permissionPath, 'le fichier du handle est renommé après écriture');
  assert.strictEqual(written.name, 'Artiste déjà présent-Titre corrigé par l’utilisateur.mp3');
  assert.strictEqual(written.blob.type, 'audio/mpeg');
  const tagRequest = requests.find((item) => item.url === '/api/identify/tagged-file');
  assert(tagRequest, 'les tags sont envoyés au backend local pour édition binaire');
  assert.strictEqual(tagRequest.options.headers['Content-Type'], 'application/x-ytwm-tagged',
    'tags et pochette voyagent dans le corps encadré, pas dans les en-têtes');
  const frame = Buffer.from(await tagRequest.options.body.arrayBuffer());
  const jsonLength = frame.readUInt32BE(0);
  const payload = JSON.parse(frame.subarray(8, 8 + jsonLength).toString('utf8'));
  const tags = payload.tags;
  assert.strictEqual(tags.title, 'Titre corrigé par l’utilisateur');
  assert.strictEqual(tags.artist, 'Artiste déjà présent', 'tous les champs édités sont envoyés');
  assert.strictEqual(tags.album, 'Album trouvé');
  assert.strictEqual(payload.fileName, 'Artiste déjà présent-Titre corrigé par l’utilisateur.mp3');
  assert.strictEqual(payload.recordingId, 'shazam-93293428');
  assert.strictEqual(payload.artwork.data, 'AAECAw==', 'la pochette accompagne la requête');
  assert.strictEqual(frame.subarray(8 + jsonLength).length, 20, 'le MP3 complet suit la charge utile');
  assert(!('X-ID3-Tags' in tagRequest.options.headers), 'aucun tag dans les en-têtes');
  assert(requests.some((item) => item.url === '/api/queue/local-path'), 'la ligne de playlist est mise à jour sans la retirer');
  assert.strictEqual(win.document.getElementById('identify-song-status').textContent, 'identify.saved');
  assert.strictEqual(save.disabled, true, 'l’action n’est plus réactivée après succès');
  assert.strictEqual(win.state.players.A.lastLocalTitle, 'Titre corrigé par l’utilisateur');
  assert.strictEqual(win.state.localQueuePaths.A, '__picked__/one/Artiste déjà présent-Titre corrigé par l’utilisateur.mp3');
  assert.strictEqual(updateCalls, 1, 'le nom affiché du deck est rafraîchi après écriture');

  win.state.sourceKind.A = 'youtube';
  win.IdentifySong.syncDeck('A');
  assert.strictEqual(buttonA.hidden, true, 'le bouton se cache quand la source change');

  win.IdentifySong.identifyPlaylistItem(playlistItem);
  await wait();
  const playlistIdentifyRequests = requests.filter((item) => item.url === '/api/identify');
  assert.strictEqual(playlistIdentifyRequests.length, 2, 'une entrée locale de playlist peut être identifiée sans être chargée sur un deck');
  assert.deepStrictEqual(JSON.parse(playlistIdentifyRequests[1].options.body), { path: 'Album/piste.mp3' });
  assert.strictEqual(win.document.getElementById('identify-song-status').textContent, 'identify.review');
  const playlistSaveButton = win.document.getElementById('identify-song-save');
  assert.strictEqual(playlistSaveButton.disabled, false, 'la sauvegarde de la piste playlist est disponible après aperçu');
  playlistSaveButton.click();
  await wait();
  assert.strictEqual(playlistSaveRequest.path, 'Album/piste.mp3', 'l’écriture vise le fichier local de la playlist');
  assert.strictEqual(playlistSaveRequest.fileName, 'Artiste déjà présent-Titre Shazam.mp3');
  assert.strictEqual(playlistRefreshes, 1, 'la playlist est relue après le renommage');
  assert.strictEqual(updateCalls, 1, 'l’identification depuis la playlist ne modifie pas le deck');
  assert.strictEqual(win.document.getElementById('identify-song-status').textContent, 'identify.saved');
  // --- Fiche technique du fichier ------------------------------------
  const sheet = win.document.getElementById('identify-audio-info');
  const sheetList = win.document.getElementById('identify-audio-info-list');
  const sheetBrief = win.document.getElementById('identify-audio-info-brief');
  assert(inspected.length >= 1, 'l’en-tête audio est lu à l’ouverture');
  assert.strictEqual(sheet.hidden, false, 'la fiche technique est affichée avec le résultat de la recherche');
  assert(/MP3/.test(sheetBrief.textContent) && /320/.test(sheetBrief.textContent),
    'le résumé annonce le format et le débit');
  const sheetLabels = [...sheetList.querySelectorAll('dt')].map((node) => node.textContent);
  const sheetValues = [...sheetList.querySelectorAll('dd')].map((node) => node.textContent);
  assert(sheetValues.some((value) => value === '320 kbps'), 'le débit est affiché');
  assert(sheetValues.some((value) => /44/.test(value) && /unitKhz/.test(value)), 'l’échantillonnage est affiché');
  assert(sheetValues.some((value) => value === 'identify.channelStereo'), 'les canaux sont affichés');
  assert(sheetValues.includes('3:45'), 'la durée est affichée');
  assert(sheetValues.some((value) => /ID3v2\.3/.test(value)), 'la version du tag est affichée');
  assert(sheetValues.includes('Titre intégré'), 'les tags intégrés sont repris dans la fiche');
  assert(sheetValues.some((value) => /image\/jpeg/.test(value)), 'la pochette intégrée est décrite');
  assert(sheetLabels.length >= 8, 'la fiche liste les champs techniques');

  // Un format non MP3 : identification autorisée, écriture des tags non.
  win.state.sourceKind.A = 'local';
  win.state.localFiles.A = { name: 'piste.flac', type: 'audio/flac', size: 20, arrayBuffer: async () => new ArrayBuffer(20) };
  win.state.localQueuePaths.A = 'Album/piste.flac';
  const requestsBefore = requests.length;
  win.IdentifySong.identify('A');
  await wait();
  assert.strictEqual(dialog.open, true, 'la fenêtre s’ouvre aussi pour un FLAC');
  const flacRequests = requests.slice(requestsBefore);
  const flacIdentify = flacRequests.find((item) => item.url === '/api/identify');
  assert(flacIdentify, 'un FLAC est envoyé à l’identification');
  assert.strictEqual(flacIdentify.options.headers['Content-Type'], 'audio/flac', 'le type MIME réel du fichier est transmis');
  assert.strictEqual(win.document.getElementById('identify-song-status').textContent, 'identify.tagsMp3Only',
    'format non MP3 : les tags restent en lecture seule');
  assert.strictEqual(win.document.getElementById('identify-tag-title').readOnly, true, 'les champs trouvés ne sont pas éditables sans MP3');
  assert.strictEqual(win.document.getElementById('identify-tag-title').value, 'Titre Shazam', 'les métadonnées trouvées restent affichées');
  assert.strictEqual(win.document.getElementById('identify-file-name').parentElement.hidden, true, 'aucun renommage proposé hors MP3');
  assert.strictEqual(win.document.getElementById('identify-song-save').disabled, true, 'pas d’enregistrement de tags hors MP3');
  assert.strictEqual(sheet.hidden, false, 'format non MP3 : la fiche technique reste affichée');

  win.IdentifySong.identify('A');
  await wait();

  // --- Croix de fermeture en haut à droite ----------------------------
  const closeButton = win.document.getElementById('identify-song-close');
  assert(closeButton, 'la fenêtre porte une croix de fermeture');
  assert.strictEqual(dialog.open, true, 'la fenêtre est ouverte avant le clic');
  closeButton.click();
  assert.strictEqual(dialog.open, false, 'la croix ferme la fenêtre');

  console.log('Identify UI: deck et playlist locale, aperçu, non-écrasement et sauvegarde confirmés.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => dom.window.close());
