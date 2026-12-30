/* English summary: Verify now-playing updates and stale-response handling across player modes. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const firstId = 'UD5y5SbQaos';
const nextId = 'j9QXpfvgSVk';
const dom = new JSDOM(read('index.html'), {
  url: 'http://127.0.0.1:5400/', runScripts: 'outside-only', pretendToBeVisual: true,
});
const win = dom.window;
const players = {};
const saveInfo = {};
const openedInfo = [];
// La playlist fournit l'identité : une entrée SoundCloud est identifiée par son
// id, alors que la voie ne retient que l'URL du morceau.
const scEntry = { src: 'sc', id: '74897251705', url: 'https://soundcloud.com/artist/track', title: 'SC Track' };
win.QueuePanel = {
  init: () => {},
  openTrackInfo: (item, source) => openedInfo.push({ item, source }),
  items: () => [scEntry],
};
win.LocalSave = { updateSaveButtonState: (deck, info) => { saveInfo[deck] = info; } };
win.YT = { Player: function (id, opts) {
  players[id] = this;
  this.ready = () => opts.events.onReady({ target: this });
  this.playing = () => opts.events.onStateChange({ data: 1 });
  this.getVideoData = () => this.metadata;
  this.loadVideoById = videoId => { this.requestedId = videoId; };
  this.mute = this.unMute = this.setVolume = () => {};
  this.getCurrentTime = this.getDuration = () => 0;
} };
win.fetch = async () => ({ ok: true, json: async () => ({ items: [
  { url: '/watch?v=' + nextId, title: 'Kind of Blue (résultat)', uploaderName: 'Miles Davis', duration: 60 },
] }) });
win.LocalAPI = {
  available: () => true,
  fetch: async (url, options) => url.startsWith('/api/')
    ? { ok: url === '/api/video-info/' + firstId, json: async () => ({ title: 'Frank Zappa (oEmbed)' }) }
    : win.fetch(url, options),
};
for (const name of ['config', 'id3', 'audio-info', 'youtube', 'deck-controls', 'search', 'mixer', 'settings-modal', 'message-send', 'deck-mode', 'deck-dj-controls', 'deck-runtime', 'deck-playback', 'app']) win.eval(read('js/' + name + '.js'));
win.localStorage.setItem(win.YT_CONFIG.STORAGE_KEYS.LAST_VIDEO_A, firstId);

(async function () {
  try {
    await new Promise(resolve => win.document.addEventListener('DOMContentLoaded', resolve, { once: true }));
    await Promise.resolve(); // Résolution du mode auto avant création des lecteurs.
    const player = players['player-A'];
    assert.ok(player);
    const panel = win.document.querySelector('.deck-nowplaying[data-deck="A"]');
    const title = () => panel.querySelector('.np-title').textContent;
    const status = panel.querySelector('.np-download-status');
    win.DeckTransport.setNowPlaying('A', { id: '', title: 'Piste 1', uploader: '', thumbnailUrl: '', modeLabel: 'Fichier local', sourceKind: 'local', fileName: 'Piste 1.mp3' });
    const infoButton = panel.querySelector('.np-info-btn');
    assert.ok(infoButton && infoButton.textContent === '!', 'un bouton ! info s’affiche aussi pour un fichier local');
    infoButton.click();
    assert.strictEqual(openedInfo.at(-1).item.src, 'local', 'la fiche reçoit la source locale');
    win.DeckTransport.setNowPlaying('A', { id: nextId, title: 'Distant', uploader: '', thumbnailUrl: '', modeLabel: 'YT IFrame', sourceKind: 'youtube', provider: 'youtube', fileName: '' });
    assert.ok(panel.querySelector('.np-info-btn'), 'le même bouton ! reste présent pour YouTube');
    assert.equal(panel.querySelector('.np-identify-btn'), null, 'aucune loupe Identify indépendante du panneau');
    panel.querySelector('.np-info-btn').click();
    assert.strictEqual(openedInfo.at(-1).item.src, 'yt', 'la fiche reçoit la source YouTube');
    win.DeckTransport.setNowPlaying('A', { id: '74897251705', title: 'SC Track', uploader: 'SC Artist', url: 'https://soundcloud.com/artist/track', sourceKind: 'soundcloud', provider: 'soundcloud' });
    panel.querySelector('.np-info-btn').click();
    assert.strictEqual(openedInfo.at(-1).item.src, 'sc', 'le bouton commun ouvre aussi la fiche SoundCloud');
    assert.strictEqual(openedInfo.at(-1).item.url, 'https://soundcloud.com/artist/track');
    win.DeckTransport.setNowPlaying('A', { id: nextId, title: 'Distant', uploader: '', thumbnailUrl: '', modeLabel: 'YT IFrame', sourceKind: 'youtube', provider: 'youtube', fileName: '' });
    player.ready();
    assert.notEqual(title(), firstId);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(title(), 'Frank Zappa (oEmbed)', 'Repli quand l’IFrame ne fournit pas de titre');
    assert.equal(saveInfo.A.title, title(), 'La sauvegarde reçoit le même titre oEmbed que le bandeau');
    player.metadata = { video_id: firstId, title: 'Frank Zappa - Live in Barcelona', author: 'Jorge Navarro' };
    player.playing();
    assert.equal(title(), player.metadata.title);
    assert.match(panel.querySelector('.np-meta').textContent, /Jorge Navarro.*YT IFrame/);

    await win.state.searches.A.search('miles davis');
    win.document.querySelector('.deck-results[data-deck="A"] .search-result button').click();
    assert.equal(player.requestedId, nextId);
    assert.equal(title(), 'Kind of Blue (résultat)', 'Le titre de recherche arrive avant les métadonnées IFrame');
    assert.equal(status.hidden, true, 'Pas de préparation audio en mode IFrame');
    player.playing(); // YouTube renvoie encore les données de la vidéo précédente.
    assert.equal(title(), 'Kind of Blue (résultat)');
    player.metadata = { video_id: nextId, title: 'Miles Davis - BnF collection sonore' };
    player.playing();
    assert.equal(title(), player.metadata.title);

    win.DeckTransport.setDownloadProgress('A', 0);
    assert.match(status.textContent, /Préparation/);
    assert.equal(status.hidden, false);
    assert.equal(title(), player.metadata.title, 'La préparation ne remplace jamais le titre');
    win.DeckTransport.clearDownloadStatus('A');
    assert.equal(status.hidden, true);
    assert.equal(title(), player.metadata.title);
    // La fiche commune reçoit les métadonnées distantes complètes du morceau.
    win.state.videoIds.A = nextId;
    win.state.videoInfo.A = {
      id: nextId, title: 'Kind of Blue', uploader: 'Miles Davis', provider: 'youtube',
      description: 'Description entière', views: 123456, uploadDate: '1959-08-17',
    };
    win.DeckTransport.setNowPlaying('A', {
      id: nextId, title: 'Kind of Blue', uploader: 'Miles Davis', provider: 'youtube',
      sourceKind: 'youtube', description: 'Description entière', views: 123456, uploadDate: '1959-08-17',
    });
    panel.querySelector('.np-info-btn').click();
    assert.strictEqual(openedInfo.at(-1).item.description, 'Description entière', 'la fiche conserve la description YouTube complète');
    assert.strictEqual(openedInfo.at(-1).item.views, 123456, 'les vues connues sont transmises à la fiche');
    assert.strictEqual(openedInfo.at(-1).item.uploadDate, '1959-08-17', 'la date connue est transmise à la fiche');
    // --- Clé de la voie : celle de l'ENTRÉE, pas l'URL du lecteur ---------
    // Une piste SoundCloud est chargée par son URL (c'est ce que `videoIds`
    // retient) alors que la playlist identifie l'entrée par son id. Sans
    // rapprochement, la ligne ne se surligne jamais et le mix perd sa tête.
    win.state.videoIds.A = 'https://soundcloud.com/artist/track';
    win.state.sourceKind.A = 'soundcloud';
    win.updateNowPlaying('A');
    assert.strictEqual(win.DeckRuntime.get('A').key, 'sc:74897251705',
      'une piste SoundCloud porte la clé de son entrée de playlist');
    win.state.videoIds.A = nextId;
    win.state.sourceKind.A = 'youtube';
    win.updateNowPlaying('A');
    assert.strictEqual(win.DeckRuntime.get('A').key, 'yt:' + nextId,
      'et une piste YouTube garde la sienne');
    console.log('Bandeau : un bouton ! par source, métadonnées complètes transmises, statut indépendant du titre vérifiés.');
  } finally { win.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
