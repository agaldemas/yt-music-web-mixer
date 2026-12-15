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
for (const name of ['config', 'id3', 'audio-info', 'youtube', 'deck-controls', 'search', 'mixer', 'app']) win.eval(read('js/' + name + '.js'));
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
    const identifyButton = panel.querySelector('#deck-identify-song-a');
    assert.ok(identifyButton && !identifyButton.hidden, 'le bouton Identifier est aligné dans les actions du bandeau pour un MP3 local');
    win.DeckTransport.setNowPlaying('A', { id: nextId, title: 'Distant', uploader: '', thumbnailUrl: '', modeLabel: 'YT IFrame', sourceKind: 'youtube', fileName: '' });
    assert.equal(panel.querySelector('#deck-identify-song-a'), null, 'le bouton Identifier disparaît sur une piste distante');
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
    // --- Fiche technique du flux dans le popup « ! » --------------------
    // Catalogue minimal : les libellés partagés viennent de `identify.*`/`deck.*`.
    const labels = {
      'deck.streamInfo': 'Informations techniques du flux',
      'deck.streamInfoLoading': 'Lecture de l’en-tête audio…',
      'deck.streamInfoFile': 'MP3 du cache local : {{file}}',
      'deck.streamInfoNotCached': 'Flux distant : aucun fichier audio local.',
      'deck.streamInfoUnavailable': 'Informations techniques indisponibles.',
      'infoFormat': 'Format', 'infoBitrate': 'Débit', 'infoSampleRate': 'Échantillonnage',
      'infoChannels': 'Canaux', 'infoBitDepth': 'Résolution', 'infoDuration': 'Durée', 'infoSize': 'Taille',
      'infoTags': 'Tags', 'infoArtwork': 'Pochette', 'infoNoTags': 'aucun', 'infoNoArtwork': 'aucune',
      'channelMono': 'mono', 'channelStereo': 'stéréo', 'channelMulti': '{{count}} canaux',
      'unitBytes': 'octets', 'unitKb': 'Ko', 'unitMb': 'Mo', 'unitKhz': 'kHz',
    };
    win.I18n = {
      t: (key) => labels[key] || labels[String(key).replace(/^identify\./, '')] || key,
      getLanguage: () => 'fr',
      bindAttribute: () => {},
      bindText: () => {},
    };
    const techInfo = {
      container: 'MP3', codec: 'MPEG-1 Layer III', bitrate: 128, mode: 'CBR',
      sampleRate: 44100, channels: 2, bitDepth: null, duration: 245, size: 4100000,
      tags: { version: 'ID3v2.3', size: 4000, artwork: false },
    };
    let techPayload = { cached: true, source: 'youtube', fileName: nextId + '.mp3', info: techInfo };
    win.LocalAPI.fetch = async (url) => {
      if (url.startsWith('/api/audio-info/')) return { ok: true, json: async () => techPayload };
      if (url.startsWith('/api/description/')) return { ok: true, json: async () => ({ description: 'Tracklist' }) };
      return { ok: true, json: async () => ({}) };
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    win.state.videoIds.A = nextId;
    win.DeckTransport.setNowPlaying('A', { id: nextId, title: 'Kind of Blue', uploader: '', thumbnailUrl: '', modeLabel: 'YT IFrame', sourceKind: 'youtube', fileName: '' });
    const infoBtn = panel.querySelector('.np-info-btn');
    assert.ok(infoBtn, 'le bouton « ! » est présent pour une vidéo distante');
    infoBtn.click();
    await settle();
    const tech = win.document.querySelector('.np-desc-tech');
    assert.ok(tech && !tech.hidden, 'la fiche technique apparaît sous la description');
    assert.equal(tech.querySelector('.np-desc-tech-title').textContent, 'Informations techniques du flux');
    assert.match(tech.querySelector('.np-desc-tech-note').textContent, new RegExp(nextId + '\\.mp3'), 'le fichier du cache est nommé');
    const techLabels = [...tech.querySelectorAll('dt')].map((n) => n.textContent);
    const techValues = [...tech.querySelectorAll('dd')].map((n) => n.textContent);
    assert.ok(techLabels.includes('Format') && techLabels.includes('Débit') && techLabels.includes('Échantillonnage'), 'les champs techniques du flux sont listés');
    assert.ok(techValues.includes('128 kbps'), 'le débit du flux est affiché');
    assert.ok(!techLabels.includes('Tags') && !techLabels.includes('Pochette'), 'la fiche du flux ne répète pas les tags du fichier local');

    techPayload = { cached: false, source: 'youtube' };
    win.state.videoIds.A = firstId;
    win.DeckTransport.setNowPlaying('A', { id: firstId, title: 'Autre morceau', uploader: '', thumbnailUrl: '', modeLabel: 'YT IFrame', sourceKind: 'youtube', fileName: '' });
    panel.querySelector('.np-info-btn').click();
    await settle();
    const techMissing = win.document.querySelector('.np-desc-tech');
    assert.equal(techMissing.querySelector('.np-desc-tech-note').textContent, 'Flux distant : aucun fichier audio local.', 'sans MP3 en cache, la fiche explique pourquoi');

    win.DeckTransport.setNowPlaying('A', { id: '', title: 'Piste locale', uploader: '', thumbnailUrl: '', modeLabel: 'Fichier local', sourceKind: 'local', fileName: 'Piste locale.mp3' });
    panel.querySelector('.np-info-btn');
    const localNote = win.document.querySelector('.np-desc-tech');
    assert.ok(!localNote || localNote.hidden, 'aucune fiche de flux pour un fichier local');
    console.log('Bandeau : titre IFrame tardif, réponse périmée, statut indépendant et fiche technique du flux vérifiés.');
  } finally { win.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
