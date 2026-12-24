/* English summary: Verify the local-song identification dialog and confirmed tag flow. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const html = `<!doctype html><html><body>
  <div id="queue-info-modal" hidden>
    <div id="queue-info-description"><div id="queue-info-description-body"></div></div>
    <dl id="queue-info-list"></dl>
    <button id="queue-info-identify"></button>
    <section id="identify-song-panel" hidden>
      <ol id="identify-song-process"></ol><p id="identify-song-status"></p>
      <div id="identify-song-candidate"></div>
      <img id="identify-song-artwork" hidden><label id="identify-file-row"><input id="identify-file-name"></label>
      <div id="identify-song-fields" hidden>
        <input id="identify-tag-title"><input id="identify-tag-artist"><input id="identify-tag-album">
        <input id="identify-tag-date"><input id="identify-tag-genre"><input id="identify-tag-track">
        <label id="identify-folder-row" hidden><input id="identify-source-folder" readonly></label>
      </div>
      <button id="identify-song-cancel"></button><button id="identify-song-save" disabled></button>
    </section>
  </div>
</body></html>`;
const dom = new JSDOM(html, { url: 'http://127.0.0.1:5400/', runScripts: 'outside-only', pretendToBeVisual: true });
const win = dom.window;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const wait = async () => { for (let i = 0; i < 5; i += 1) await tick(); };
const requests = [];
let identifyMatches = [{ recordingId: 'shazam-93293428', title: 'Titre trouvé', artist: 'Artiste proposé', provider: 'Shazam' }];
let written = null;
let permissionPath = '';
// MP3 du dossier SAF servi pendant le test (rempli par le bloc Android).
let folderFileBlob = null;
const file = new win.File([new Uint8Array(20)], 'piste 1.mp3', { type: 'audio/mpeg' });

win.I18n = { t: (key) => (key === 'identify.confirmedBy' ? 'confirmé par {{provider}}' : key), getLanguage: () => 'fr' };
win.YT_CONFIG = { STORAGE_KEYS: { ACOUSTID_APP_KEY: 'acoustidAppKey', ACOUSTID_USER_KEY: 'acoustidUserKey' } };
win.localStorage.setItem('acoustidAppKey', 'client-test-key');
win.localStorage.setItem('acoustidUserKey', 'user-test-key');
const identifyPanel = win.document.getElementById('identify-song-panel');
win.LocalAPI = {
  available: () => true,
  fetch: async (url, options) => {
    requests.push({ url, options: options || {} });
    if (url === '/api/identify') return { ok: true, json: async () => ({
      matched: true,
      acoustidFallbackAvailable: true,
      startSec: 0,
      acoustid: { checked: true, confirmed: true, added: 0 },
      hasArtwork: false,
      existingTags: { artist: 'Artiste déjà présent' },
      matches: identifyMatches,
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
    if (url.indexOf('/api/mobile-save?name=') === 0) {
      return { ok: true, json: async () => ({ ok: true, target: 'downloads', location: 'Download/' + decodeURIComponent(url.split('name=')[1]) }) };
    }
    if (url.indexOf('/api/mobile-artwork?url=') === 0) {
      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
      return {
        ok: true,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => jpeg.buffer,
      };
    }
    if (url.indexOf('/api/mobile-folder/file?path=') === 0) {
      // Le document SAF se lit par le serveur : octets pour l'identification,
      // blob pour la réécriture.
      return {
        ok: true,
        status: 200,
        arrayBuffer: () => folderFileBlob.arrayBuffer(),
        blob: async () => folderFileBlob,
      };
    }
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
let playlistInvalidations = 0;
let playlistSaveRequest = null;
const playlistItem = { src: 'local', id: 'Album/piste.mp3', path: 'Album/piste.mp3', title: 'piste' };
const queueItems = [playlistItem];
win.QueuePanel = {
  items: () => queueItems,
  refresh: () => { playlistRefreshes += 1; return Promise.resolve(); },
  invalidate: () => { playlistRefreshes += 1; playlistInvalidations += 1; return Promise.resolve(); },
};
win.updateNowPlaying = () => { updateCalls += 1; };
// Écriture sur l'appareil : le writer ID3 et la sauvegarde mobile réels.
win.eval(fs.readFileSync(path.join(ROOT, 'js/id3-write.js'), 'utf8'));
win.eval(fs.readFileSync(path.join(ROOT, 'js/mobile-save.js'), 'utf8'));
win.eval(fs.readFileSync(path.join(ROOT, 'js/identify-song.js'), 'utf8'));
win.IdentifySong.init();

(async function main() {
  assert.strictEqual(identifyPanel.hidden, true, 'le panneau d’identification reste replié dans la fiche partagée');
  win.IdentifySong.identify('A');
  await wait();
  assert.strictEqual(identifyPanel.hidden, false, 'l’identification s’affiche dans la fiche de morceau');
  const identifyApiRequest = requests.find((item) => item.url === '/api/identify');
  assert.strictEqual(identifyApiRequest.options.headers['Acoustid-App-Key'], 'client-test-key', 'la clé d’application est transmise au backend via un en-tête');
  assert.strictEqual(identifyApiRequest.options.headers['Acoustid-User-Key'], 'user-test-key', 'la clé personnelle est transmise séparément pour les requêtes AcoustID');
  assert.strictEqual(win.document.getElementById('identify-song-status').textContent, 'identify.review');
  assert.strictEqual(win.document.getElementById('identify-tag-title').value, 'Titre Shazam');
  assert.strictEqual(win.document.getElementById('identify-song-artwork').hidden, false, 'la pochette est prévisualisée');
  assert(win.document.getElementById('identify-song-process').children.length >= 5, 'les étapes d’identification restent tracées');
  // --- La correspondance est du TEXTE, plus un menu déroulant ----------
  const candidates = win.document.getElementById('identify-song-candidate');
  assert.strictEqual(candidates.tagName, 'DIV', 'la correspondance n’est plus un menu déroulant');
  assert.strictEqual(win.document.querySelectorAll('#identify-song-panel select').length, 0,
    'plus aucun <select> dans la fenêtre d’identification');
  assert.strictEqual(candidates.querySelectorAll('.identify-candidate-value').length, 1,
    'une seule correspondance s’affiche en clair');
  assert.strictEqual(candidates.querySelectorAll('.identify-candidate-choice').length, 0,
    'aucune ligne cliquable quand il n’y a rien à choisir');
  assert.strictEqual(candidates.querySelector('.identify-candidate-value').textContent,
    'Titre trouvé — Artiste proposé — Shazam', 'le libellé reprend titre, artiste et fournisseur');
  assert.strictEqual(candidates.hidden, false, 'la correspondance est visible');

  const processText = [...win.document.getElementById('identify-song-process').children]
    .map((node) => node.textContent);
  assert(processText.includes('identify.acoustidConfirmed'),
    'la contre-vérification AcoustID est tracée quand elle confirme');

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
  assert.strictEqual(playlistRefreshes, 1,
    'la sauvegarde depuis un deck relit aussi la playlist : nouveau titre et nouvelle pochette');

  win.state.sourceKind.A = 'youtube';

  win.IdentifySong.identifyPlaylistItem(playlistItem);
  // Le dossier d'origine est proposé dès l'ouverture, avant même la réponse.
  const folderField = win.document.getElementById('identify-source-folder');
  assert.strictEqual(folderField.value, 'Album/', 'le dossier d’origine s’affiche dès l’ouverture');
  assert.strictEqual(folderField.parentElement.hidden, false, 'la ligne du dossier est visible dès l’ouverture');
  await wait();
  const playlistIdentifyRequests = requests.filter((item) => item.url === '/api/identify');
  assert.strictEqual(playlistIdentifyRequests.length, 2, 'une entrée locale de playlist peut être identifiée sans être chargée sur un deck');
  assert.deepStrictEqual(JSON.parse(playlistIdentifyRequests[1].options.body), { path: 'Album/piste.mp3', startSec: 0 },
    'la position de la signature accompagne le chemin');
  assert.strictEqual(win.document.getElementById('identify-song-status').textContent, 'identify.review');
  // Dossier d'origine : il est proposé tel quel, c'est là que le MP3 réécrit
  // est déposé sous le nouveau nom (l'ancien y est supprimé).
  assert.strictEqual(folderField.value, 'Album/', 'le dossier d’origine du fichier est proposé');
  assert.strictEqual(folderField.parentElement.hidden, false, 'la ligne du dossier est visible pour un MP3');
  assert.strictEqual(folderField.readOnly, true, 'le dossier d’origine ne se modifie pas');
  const playlistSaveButton = win.document.getElementById('identify-song-save');
  assert.strictEqual(playlistSaveButton.disabled, false, 'la sauvegarde de la piste playlist est disponible après aperçu');
  // Le même fichier est chargé sur la voie A : elle doit suivre la sauvegarde.
  win.state.players.A.lastLocalPath = 'Album/piste.mp3';
  win.state.players.A.lastLocalTitle = 'piste';
  win.state.players.A.lastLocalCover = null;
  win.state.localQueuePaths.A = 'Album/piste.mp3';
  const updatesBeforeSave = updateCalls;
  playlistSaveButton.click();
  await wait();
  assert.strictEqual(playlistSaveRequest.path, 'Album/piste.mp3', 'l’écriture vise le fichier local de la playlist');
  assert.strictEqual(playlistSaveRequest.fileName, 'Artiste déjà présent-Titre Shazam.mp3');
  assert.strictEqual(playlistRefreshes, 2, 'la playlist est relue après chaque renommage');
  assert.strictEqual(playlistInvalidations, 2,
    'chaque sauvegarde force le rendu des lignes (vignette relue, pas seulement les champs)');
  // Deck qui lit le fichier réécrit : titre, chemin et pochette suivent.
  assert.strictEqual(win.state.players.A.lastLocalTitle, playlistSaveRequest.tags.title,
    'le deck qui joue le fichier prend le nouveau titre');
  assert.strictEqual(win.state.players.A.lastLocalPath, 'Album/Artiste Shazam-Titre Shazam.mp3',
    'le deck suit le fichier renommé');
  assert.strictEqual(win.state.players.A.lastLocalCover, 'data:image/jpeg;base64,AAECAw==',
    'le deck prend la nouvelle pochette enregistrée');
  assert.strictEqual(updateCalls, updatesBeforeSave + 1, 'le bandeau du deck est redessiné une fois');
  assert.strictEqual(win.document.getElementById('identify-song-status').textContent, 'identify.saved');
  assert.strictEqual(identifyPanel.previousElementSibling.id, 'queue-info-identify',
    'les résultats d’identification restent sous les informations connues et son bouton');
  assert.strictEqual(inspected.length, 0, 'l’identification ne remplace pas les informations déjà chargées dans la fiche');
  // --- Plusieurs correspondances (repli AcoustID) : lignes cliquables --
  identifyMatches = [
    { recordingId: 'mb-11111111-1111-4111-8111-111111111111', title: 'Premier titre', artist: 'Premier artiste', provider: 'Shazam', confirmedBy: 'AcoustID' },
    { recordingId: 'mb-22222222-2222-4222-8222-222222222222', title: 'Second titre', artist: 'Second artiste', provider: 'AcoustID', score: 0.98 },
    { recordingId: 'mb-33333333-3333-4333-8333-333333333333', title: 'Troisième titre', artist: 'Troisième artiste', provider: 'AcoustID', score: 0.95 },
  ];
  win.state.sourceKind.A = 'local';
  win.state.localFiles.A = file;
  win.state.localQueuePaths.A = '__picked__/one/piste 1.mp3';
  const beforeChoice = requests.length;
  win.IdentifySong.identify('A');
  await wait();
  const choices = [...candidates.querySelectorAll('.identify-candidate-choice')];
  assert.strictEqual(choices.length, 3, 'trois correspondances deviennent trois lignes cliquables');
  assert.strictEqual(choices[0].textContent, 'Premier titre — Premier artiste — Shazam · confirmé par AcoustID',
    'la contre-vérification AcoustID est annoncée sur la ligne confirmée');
  assert.strictEqual(choices[1].textContent, 'Second titre — Second artiste — 98%',
    'une piste AcoustID supplémentaire affiche son score');
  assert.strictEqual(candidates.querySelectorAll('.identify-candidate-value').length, 0,
    'aucune ligne passive quand il y a un choix à faire');
  assert.strictEqual(choices[0].getAttribute('aria-pressed'), 'true', 'la meilleure correspondance est retenue');
  assert.strictEqual(choices[1].getAttribute('aria-pressed'), 'false');
  choices[1].click();
  await wait();
  const recordingRequests = requests.slice(beforeChoice).filter((item) => item.url === '/api/identify/recording');
  assert.strictEqual(recordingRequests.length, 2, 'chaque correspondance recharge sa fiche');
  assert.strictEqual(JSON.parse(recordingRequests[1].options.body).recordingId,
    'mb-22222222-2222-4222-8222-222222222222', 'le clic charge bien la seconde correspondance');
  assert.strictEqual(choices[1].getAttribute('aria-pressed'), 'true', 'la ligne cliquée devient la ligne retenue');
  assert.strictEqual(choices[0].getAttribute('aria-pressed'), 'false');
  identifyMatches = [{ recordingId: 'shazam-93293428', title: 'Titre trouvé', artist: 'Artiste proposé', provider: 'Shazam' }];

  // --- Signature prise au cue, après le silence de tête (§40) ----------
  {
    win.state.sourceKind.A = 'local';
    win.state.localFiles.A = null;
    win.state.localQueuePaths.A = 'Album/set.mp3';
    win.state.players.A.lastLocalPath = 'Album/set.mp3';
    win.state.players.A.getCurrentTime = () => 47;
    win.state.players.A.getDuration = () => 245;
    win.state.cue = { A: 30, B: null };
    win.TrackSilence = { measure: async () => ({ headSilence: 2.5, audibleEnd: 240, tailSilence: 0, measured: 'exact' }) };
    const beforeProbe = requests.length;
    win.IdentifySong.identify('A');
    await wait();
    const probeRequest = requests.slice(beforeProbe).find((item) => item.url === '/api/identify');
    assert.deepStrictEqual(JSON.parse(probeRequest.options.body), { path: 'Album/set.mp3', startSec: 49.5 },
      'la signature part de la lecture en cours, silences de tête sautés');
    const probeProcess = [...win.document.getElementById('identify-song-process').children]
      .map((node) => node.textContent);
    assert(probeProcess.some((line) => line.indexOf('identify.signatureWindow') !== -1),
      'la position retenue pour la signature est annoncée');

    // Deck arrêté au début mais cue mémorisé : on part du cue.
    win.state.players.A.getCurrentTime = () => 0;
    win.TrackSilence = { measure: async () => ({ headSilence: 0, audibleEnd: 240, tailSilence: 0, measured: 'none' }) };
    const beforeCue = requests.length;
    win.IdentifySong.identify('A');
    await wait();
    const cueRequest = requests.slice(beforeCue).find((item) => item.url === '/api/identify');
    assert.strictEqual(JSON.parse(cueRequest.options.body).startSec, 30,
      'sans lecture en cours, la signature part du cue mémorisé');
    delete win.TrackSilence;
    win.state.cue = { A: null, B: null };
  }

  // Remote playlist entries use the same embedded result panel; they stay read-only.
  const remoteItem = { src: 'yt', id: 'abcdefghijk', title: 'YouTube track', uploader: 'Channel' };
  queueItems.push(remoteItem);
  const beforeRemote = requests.length;
  win.IdentifySong.identifyTrack(remoteItem);
  await wait();
  const remoteRequest = requests.slice(beforeRemote).find((item) => item.url === '/api/identify');
  assert.deepStrictEqual(JSON.parse(remoteRequest.options.body), { id: 'abcdefghijk', src: 'yt', startSec: 0 },
    'la piste distante identifie son MP3 en cache par source et identifiant');
  assert.strictEqual(identifyPanel.hidden, false, 'les candidats distants restent sous les métadonnées connues');
  assert.strictEqual(win.document.getElementById('identify-tag-title').readOnly, true,
    'les tags d’un MP3 distant en cache sont consultables, sans écriture locale');
  assert.strictEqual(win.document.getElementById('identify-song-save').disabled, true,
    'aucun bouton d’application de tags pour la copie distante');

  // Un format non MP3 : identification autorisée, écriture des tags non.
  win.state.sourceKind.A = 'local';
  win.state.localFiles.A = { name: 'piste.flac', type: 'audio/flac', size: 20, arrayBuffer: async () => new ArrayBuffer(20) };
  win.state.localQueuePaths.A = 'Album/piste.flac';
  const requestsBefore = requests.length;
  win.IdentifySong.identify('A');
  await wait();
  assert.strictEqual(identifyPanel.hidden, false, 'le panneau s’ouvre aussi pour un FLAC');
  const flacRequests = requests.slice(requestsBefore);
  const flacIdentify = flacRequests.find((item) => item.url === '/api/identify');
  assert(flacIdentify, 'un FLAC est envoyé à l’identification');
  assert.strictEqual(flacIdentify.options.headers['Content-Type'], 'audio/flac', 'le type MIME réel du fichier est transmis');
  assert.strictEqual(win.document.getElementById('identify-song-status').textContent, 'identify.tagsMp3Only',
    'format non MP3 : les tags restent en lecture seule');
  assert.strictEqual(win.document.getElementById('identify-tag-title').readOnly, true, 'les champs trouvés ne sont pas éditables sans MP3');
  assert.strictEqual(win.document.getElementById('identify-tag-title').value, 'Titre Shazam', 'les métadonnées trouvées restent affichées');
  assert.strictEqual(win.document.getElementById('identify-file-name').parentElement.hidden, true, 'aucun renommage proposé hors MP3');
  assert.strictEqual(folderField.parentElement.hidden, true, 'aucun dossier proposé hors MP3');
  assert.strictEqual(win.document.getElementById('identify-song-save').disabled, true, 'pas d’enregistrement de tags hors MP3');

  // Fichier à la racine de la bibliothèque : le dossier est le nom du dossier
  // ouvert, pas le chemin relatif.
  win.MusicLibrary = { folderName: () => 'Ma musique' };
  win.IdentifySong.identifyPlaylistItem({ src: 'local', path: 'racine.mp3', title: 'Racine' });
  assert.strictEqual(win.document.getElementById('identify-source-folder').value, 'Ma musique/',
    'un fichier à la racine propose le dossier de la bibliothèque');
  await wait();
  delete win.MusicLibrary;


  win.IdentifySong.identify('A');
  await wait();

  // Le bouton Identifier reste dans la fiche et replie seulement le panneau.
  const cancelButton = win.document.getElementById('identify-song-cancel');
  assert(cancelButton, 'le panneau d’identification permet de revenir aux informations');
  assert.strictEqual(identifyPanel.hidden, false, 'le panneau est ouvert avant Annuler');
  cancelButton.click();
  assert.strictEqual(identifyPanel.hidden, true, 'Annuler replie le panneau sans fermer la fiche');

  // --- Application Android : signature dans la page, aucun /api/identify ----
  {
    const mobileFile = new win.File([new Uint8Array(2048)], 'piste mobile.mp3', { type: 'audio/mpeg' });
    win.state.sourceKind.A = 'local';
    win.state.localFiles.A = mobileFile;
    win.state.localQueuePaths.A = 'Album/piste mobile.mp3';
    win.state.players.A.getCurrentTime = () => 0;
    let healthCalls = 0;
    win.LocalAPI.getHealth = async () => {
      healthCalls += 1;
      return { ok: true, ready: true, capabilities: { metadata: true, audio: true, shazamLookup: true } };
    };
    const localCalls = { signature: 0, lookup: 0, bytes: 0, args: null };
    win.ShazamLocal = {
      available: () => true,
      signature: async (bytes) => {
        localCalls.signature += 1;
        localCalls.bytes = bytes.length;
        return { uri: 'data:audio/vnd.shazam.sig;base64,AAAA', samplems: 11997 };
      },
      lookup: async (uri, samplems) => {
        localCalls.lookup += 1;
        localCalls.args = { uri, samplems };
        return { matches: [{ id: '1' }], track: { key: 'abc-1' } };
      },
      normalize: () => [{
        recordingId: 'shazam-abc-1', title: 'Titre local', artist: 'Artiste local', album: 'Album local',
        date: '1998', genre: 'Rock', track: '', provider: 'Shazam',
        artworkUrl: 'https://is1-ssl.mzstatic.com/cover.jpg',
      }],
    };
    const beforeLocal = requests.length;
    win.ReactNativeWebView = {};
    win.IdentifySong.identify('A');
    await wait();
    assert.strictEqual(healthCalls, 1, 'la capacité du serveur embarqué décide du chemin d’identification');
    assert.strictEqual(requests.slice(beforeLocal).filter((item) => item.url === '/api/identify').length, 0,
      'sur l’appareil, aucun POST vers /api/identify (route absente du serveur embarqué)');
    assert.strictEqual(localCalls.signature, 1, 'la signature Shazam est calculée dans la page');
    assert.strictEqual(localCalls.bytes, 2048, 'les octets du fichier local sont passés au moteur embarqué');
    assert.deepStrictEqual(localCalls.args, { uri: 'data:audio/vnd.shazam.sig;base64,AAAA', samplems: 11997 },
      'seule la signature part au relais Shazam');
    const mobileTitle = win.document.getElementById('identify-tag-title');
    const mobileSave = win.document.getElementById('identify-song-save');
    assert.strictEqual(mobileTitle.value, 'Titre local');
    assert.strictEqual(win.document.getElementById('identify-tag-album').value, 'Album local');
    // L'appareil réécrit désormais le MP3 : les champs sont éditables et le
    // bouton d'application est actif (la page pose les tags elle-même).
    assert.strictEqual(mobileTitle.readOnly, false, 'les champs sont éditables sur l’appareil');
    assert.strictEqual(mobileSave.disabled, false, 'l’écriture des tags est proposée sur l’appareil');
    assert.strictEqual(win.document.getElementById('identify-song-artwork').src, 'https://is1-ssl.mzstatic.com/cover.jpg',
      'la pochette renvoyée par Shazam est prévisualisée');
    const mobileProcess = [...win.document.getElementById('identify-song-process').children].map((node) => node.textContent);
    assert(mobileProcess.includes('identify.processStartedLocal'), 'le processus annonce le calcul sur l’appareil');

    // Sauvegarde sur l'appareil : MP3 retagué dans la page, écrit par le serveur local.
    mobileTitle.value = 'Titre écrit sur le téléphone';
    mobileTitle.dispatchEvent(new win.Event('input', { bubbles: true }));
    mobileSave.click();
    await wait();
    const deviceSave = requests.slice(beforeLocal).find((item) => item.url.indexOf('/api/mobile-save?name=') === 0);
    assert(deviceSave, 'le MP3 retagué part vers la sauvegarde de l’appareil');
    const taggedBytes = Buffer.from(await deviceSave.options.body.arrayBuffer());
    assert.strictEqual(taggedBytes.subarray(0, 3).toString('latin1'), 'ID3', 'les tags sont écrits dans la page');
    assert(taggedBytes.includes(Buffer.from('Titre écrit sur le téléphone', 'utf8')),
      'le nouveau titre est dans le fichier envoyé');
    assert(taggedBytes.includes(Buffer.from([0xff, 0xd8, 0xff, 0xe0])),
      'la pochette Shazam est embarquée dans le tag');
    assert(requests.slice(beforeLocal).some((item) => item.url.indexOf('/api/mobile-artwork?url=') === 0),
      'la pochette distante est récupérée par le serveur local (pas de CORS dans la page)');
    assert.strictEqual(win.document.getElementById('identify-song-status').textContent, 'identify.savedTo',
      'l’état nomme l’emplacement du fichier écrit');
    assert(mobileProcess.length > 0);

    // Sans la capacité, on revient au serveur desktop : le POST reparaît.
    delete win.ReactNativeWebView;
    win.LocalAPI.getHealth = async () => ({ ok: true, ready: true, capabilities: { metadata: true, audio: true } });
    const beforeDesktop = requests.length;
    win.IdentifySong.identify('A');
    await wait();
    assert(requests.slice(beforeDesktop).some((item) => item.url === '/api/identify'),
      'sans capacité Shazam locale, l’identification repasse par le serveur');
    delete win.ShazamLocal;
  }

  // --- Android, MP3 du dossier SAF : réécriture dans le dossier d'origine ---
  // Le morceau vient du dossier associé (pas d'objet File en mémoire) : le
  // nouveau nom doit rester dans le même sous-dossier, l'ancien document être
  // supprimé et la ligne de playlist suivre.
  {
    let renameCall = null;
    let queueRename = null;
    folderFileBlob = new win.File([new Uint8Array(2048)], 'ancien.mp3', { type: 'audio/mpeg' });
    win.LocalAPI.getHealth = async () => ({ ok: true, ready: true, capabilities: { metadata: true, audio: true, shazamLookup: true } });
    win.ReactNativeWebView = {};
    win.ShazamLocal = {
      available: () => true,
      signature: async () => ({ uri: 'data:audio/vnd.shazam.sig;base64,AAAA', samplems: 11997 }),
      lookup: async () => ({ matches: [{ id: '1' }], track: { key: 'abc-2' } }),
      normalize: () => [{
        recordingId: 'shazam-folder', title: 'Titre dossier', artist: 'Artiste dossier', album: '', date: '',
        genre: '', track: '', provider: 'Shazam', artworkUrl: '',
      }],
    };
    win.FolderLibrary = {
      isMobileFolder: () => true,
      folderLabel: () => 'Ma musique',
      resolve: async () => '/api/mobile-folder/file?path=Album%2Fancien.mp3',
      renameFile: async (path, name, blob) => {
        renameCall = { path, name, size: blob.size };
        return { path: 'Album/' + name, file: new win.File([new Uint8Array(blob.size)], name, { type: 'audio/mpeg' }) };
      },
    };
    win.QueuePanel.renameLocal = (from, to, patch) => {
      queueRename = { from, to, patch };
      return Promise.resolve(true);
    };
    win.state.sourceKind.A = 'local';
    // Pas d'arrayBuffer : la source est le document SAF servi par le serveur.
    win.state.localFiles.A = { name: 'ancien.mp3' };
    win.state.localQueuePaths.A = 'Album/ancien.mp3';
    win.state.players.A.lastLocalPath = 'Album/ancien.mp3';
    win.state.players.A.getCurrentTime = () => 0;

    const beforeFolder = requests.length;
    win.IdentifySong.identify('A');
    await wait();
    assert.strictEqual(win.document.getElementById('identify-source-folder').value, 'Album/',
      'le dossier d’origine du fichier est proposé avant la sauvegarde');

    const folderTitle = win.document.getElementById('identify-tag-title');
    folderTitle.value = 'Titre renommé';
    folderTitle.dispatchEvent(new win.Event('input', { bubbles: true }));
    win.document.getElementById('identify-song-save').click();
    await wait();

    assert(renameCall, 'le fichier du dossier est réécrit, pas copié ailleurs');
    assert.strictEqual(renameCall.path, 'Album/ancien.mp3', 'le nouveau document remplace l’ancien');
    assert.strictEqual(renameCall.name, 'Artiste dossier-Titre renommé.mp3');
    assert(!requests.slice(beforeFolder).some((item) => item.url.indexOf('/api/mobile-save') === 0),
      'dans le dossier : réécriture sur place, jamais un second fichier dans Téléchargements');
    assert(queueRename, 'la ligne de playlist suit le renommage');
    assert.strictEqual(queueRename.from, 'Album/ancien.mp3');
    assert.strictEqual(queueRename.to, 'Album/Artiste dossier-Titre renommé.mp3',
      'le nouveau chemin reste dans le sous-dossier d’origine');
    assert.strictEqual(queueRename.patch.title, 'Titre renommé',
      'la ligne prend le nouveau titre, pas seulement le nouveau chemin');
    assert.strictEqual(win.state.players.A.lastLocalPath, 'Album/Artiste dossier-Titre renommé.mp3',
      'le deck lit le nouveau chemin sans rechargement manuel');
    assert.strictEqual(win.document.getElementById('identify-song-status').textContent, 'identify.savedTo');
    delete win.ReactNativeWebView;
    delete win.ShazamLocal;
  }

  console.log('Identify UI: deck et playlist locale, aperçu, non-écrasement et sauvegarde confirmés.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => dom.window.close());
