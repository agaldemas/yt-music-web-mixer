/* English summary: Verify local-track preparation, cache readiness, and MP3 downloads. */
'use strict';
const assert = require('node:assert/strict');
const { randomBytes, randomInt } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { createApp } = require('../server/server');

(async function () {
  const id = randomBytes(8).toString('base64url');
  const missingId = randomBytes(8).toString('base64url');
  const cacheFile = path.join(__dirname, '..', 'cache', 'audio', id + '.mp3');
  const scId = String(randomInt(10000000000, 99999999999));
  const scFile = path.join(path.dirname(cacheFile), 'sc.' + scId + '.mp3');
  const fixture = Buffer.from('MP3 de test');
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const { token } = await (await fetch(base + '/api/session')).json();
  const dom = new JSDOM('<button id="deck-save-local-a" disabled>Save local</button>', {
    url: base, runScripts: 'outside-only',
  });
  try {
    const win = dom.window;
    win.fetch = (url, options) => fetch(new URL(url, base), options);
    win.eval(await fs.readFile(path.join(__dirname, '..', 'js', 'i18n.js'), 'utf8'));
    await win.I18n.setLanguage('en');
    win.state = { backendMode: { A: 'iframe' }, sourceKind: { A: 'youtube' }, videoIds: { A: '' } };
    win.TextEncoder = TextEncoder;
    win.AbortController = AbortController; // Le signal est consommé par fetch de Node.
    let probes = 0;
    const readinessStatuses = [];
    win.LocalAPI = {
      available: () => true,
      fetch: (url, options) => {
        const readiness = url.startsWith('/api/download-ready/');
        if (readiness) probes++;
        return fetch(base + url, { ...options, headers: { 'X-Local-Token': token } }).then(res => {
          if (readiness) readinessStatuses.push(res.status);
          return res;
        });
      },
    };
    for (const name of ['mp3-filename', 'local-save']) {
      win.eval(await fs.readFile(path.join(__dirname, '..', 'js', name + '.js'), 'utf8'));
    }
    const btn = win.document.querySelector('button');
    win.state.videoIds.A = id;
    await win.LocalSave.updateSaveButtonState('A');
    assert.equal(btn.disabled, true, 'Cache absent : Save reste désactivé');
    assert.deepEqual(readinessStatuses, [204], 'Un MP3 non prêt est un état normal, pas un 404');
    assert.equal((await win.LocalAPI.fetch('/api/download/' + id)).status, 404, 'GET ne lance pas d’extraction');

    await win.LocalSave.updateSaveButtonState('A');
    assert.equal(probes, 1, 'Les mises à jour du bandeau ne relancent pas le HEAD');
    await fs.writeFile(cacheFile, fixture, { flag: 'wx' });
    await win.LocalSave.updateSaveButtonState('A', null, true);
    assert.equal(btn.disabled, false, 'Le MP3 en cache active Save même en IFrame');
    const head = await win.LocalAPI.fetch('/api/download-ready/' + id, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '', 'HEAD ne transfère pas le fichier');
    const resp = await win.LocalAPI.fetch('/api/download/' + id);
    assert.equal(resp.headers.get('Content-Type'), 'audio/mpeg');
    assert.equal(resp.headers.get('Content-Disposition'), `attachment; filename="audio-${id}.mp3"`);
    const buildMp3Filename = require('../js/mp3-filename');
    assert.equal(buildMp3Filename('', '', '-ISJ5GtLB50'), 'audio--ISJ5GtLB50.mp3');
    assert.equal(buildMp3Filename('Titre', '', id), 'Titre.mp3');
    assert.deepEqual(Buffer.from(await resp.arrayBuffer()), fixture);

    const probesWhenReady = probes;
    for (const mode of ['iframe', 'piped']) {
      win.state.backendMode.A = mode;
      win.LocalSave.updateSaveButtonState('A', { id, title: 'Été / Live', uploader: 'Artiste' });
      let downloaded;
      let downloadName;
      let pickerOpened = false;
      win.showSaveFilePicker = async () => { pickerOpened = true; throw new Error('Sélecteur inattendu'); };
      win.URL.createObjectURL = blob => { downloaded = blob; return 'blob:' + base + '/test'; };
      win.URL.revokeObjectURL = () => {};
      win.HTMLAnchorElement.prototype.click = function () { downloadName = this.download; };
      await win.LocalSave.saveCurrent('A');
      assert.equal(pickerOpened, false, 'Le navigateur gère le téléchargement sans passer par son API d’écriture de fichiers');
      assert.equal(downloadName, 'Été - Live-Artiste.mp3');
      assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), fixture, 'Save local copie le fichier du cache');
    }
    await win.LocalSave.updateSaveButtonState('A', null, true);
    assert.equal(probes, probesWhenReady, 'Ni sauvegarde, ni rafraîchissement ne relancent le HEAD si le MP3 est prêt');
    assert.equal(win.state.videoIds.A, id, 'La sauvegarde ne remplace pas le morceau courant');

    win.state.videoIds.A = missingId;
    const check = win.LocalSave.updateSaveButtonState('A');
    assert.equal(btn.disabled, true, 'Un changement de morceau invalide immédiatement Save');
    await check;
    assert.equal(btn.disabled, true);
    win.state.videoIds.A = scId;
    win.state.sourceKind.A = 'soundcloud';
    const scBytes = Buffer.from('MP3 SoundCloud de test');
    await fs.writeFile(scFile, scBytes, { flag: 'wx' });
    await win.LocalSave.updateSaveButtonState('A', { id: scId, title: 'SoundCloud' });
    assert.equal(btn.disabled, false);
    let saved;
    win.URL.createObjectURL = blob => { saved = blob; return 'blob:' + base + '/test-sc'; };
    await win.LocalSave.saveCurrent('A');
    assert.deepEqual(Buffer.from(await saved.arrayBuffer()), scBytes);
    win.state.sourceKind.A = 'youtube';
    await win.LocalSave.updateSaveButtonState('A');
    assert.equal(btn.disabled, true, 'Même ID, autre source : la disponibilité SC n’est pas réutilisée');

    // --- Mise en cache automatique (tous modes) : flèche ⬇ + pourcentage ---
    const autoId = 'AutoPrepare1';
    win.state.videoIds.A = autoId;
    win.state.sourceKind.A = 'youtube';
    let prepareCalls = 0;
    let progressCalls = 0;
    const realFetch = win.LocalAPI.fetch;
    win.LocalAPI.fetch = (url, options) => {
      if (url.startsWith('/api/prepare/')) {
        prepareCalls++;
        return Promise.resolve({ ok: true, status: 202, json: async () => ({ ready: false }) });
      }
      if (url.startsWith('/api/progress/')) {
        progressCalls++;
        return Promise.resolve({ ok: true, status: 200, json: async () => {
          if (progressCalls === 1) return { ready: false, progress: { percent: 42, stage: 'download', label: '⏳ Téléchargement… 46%' } };
          if (progressCalls === 2) return { ready: false, progress: { percent: 99, stage: 'convert', label: '⏳ Encodage MP3…' } };
          return { ready: true, progress: null };
        } });
      }
      return realFetch(url, options);
    };
    await win.LocalSave.updateSaveButtonState('A', { id: autoId, title: 'Auto' });
    assert.equal(prepareCalls, 1, 'La préparation démarre dès qu’un morceau distant est chargé');
    await new Promise(resolve => setTimeout(resolve, 550));
    assert.equal(prepareCalls, 1, 'Un seul POST par piste, quel que soit le nombre de rafraîchissements');
    assert.match(btn.innerHTML, /save-dl-arrow/, 'Flèche de téléchargement dans le bouton');
    assert.match(btn.textContent, /42 %/, 'Pourcentage d’avancement affiché dans le bouton');
    assert.equal(btn.classList.contains('is-converting'), false);
    assert.equal(btn.disabled, true, 'Save reste inactif pendant la mise en cache');
    assert.equal(btn.getAttribute('aria-busy'), 'true');
    await new Promise(resolve => setTimeout(resolve, 450));
    assert.match(btn.textContent, /MP3/, 'La phase d’encodage MP3 s’affiche au même endroit');
    assert.equal(btn.classList.contains('is-converting'), true, 'Teinte dédiée à la conversion');
    assert.equal(btn.title, 'Encoding MP3…');
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(btn.textContent, '💾 Save local', 'Le bouton retrouve son libellé une fois le MP3 prêt');
    assert.equal(btn.disabled, false, 'Save devient actif sans passer par le mode DJ');
    assert.equal(btn.getAttribute('aria-busy'), null);
    win.LocalAPI.fetch = realFetch;

    // --- Android : « Save local » écrit sur l'appareil, pas via <a download> --
    // Une WebView ne télécharge rien : les octets repartent au serveur local
    // (`/api/mobile-save`), qui écrit dans le dossier SAF ou Téléchargements.
    const mobileRequests = [];
    win.LocalAPI.fetch = (url, options) => {
      if (url.indexOf('/api/mobile-save?name=') === 0) {
        mobileRequests.push({ url, body: options.body });
        const name = decodeURIComponent(url.split('name=')[1]);
        return Promise.resolve({ ok: true, status: 200, json: async () => ({
          ok: true, target: 'downloads', location: 'Download/' + name, name,
        }) });
      }
      return realFetch(url, options);
    };
    win.ReactNativeWebView = {};
    win.eval(await fs.readFile(path.join(__dirname, '..', 'js', 'mobile-save.js'), 'utf8'));
    win.state.videoIds.A = id;
    win.state.sourceKind.A = 'youtube';
    let anchorClicks = 0;
    win.HTMLAnchorElement.prototype.click = function () { anchorClicks += 1; };
    await win.LocalSave.updateSaveButtonState('A', { id, title: 'Titre mobile', uploader: '' }, true);
    await win.LocalSave.saveCurrent('A');
    assert.equal(anchorClicks, 0, 'aucun lien de téléchargement cliqué dans une WebView');
    assert.equal(mobileRequests.length, 1, 'le MP3 part une seule fois au serveur local');
    assert.deepEqual(Buffer.from(await mobileRequests[0].body.arrayBuffer()), fixture,
      'les octets du cache sont ceux écrits sur l’appareil');
    assert.match(decodeURIComponent(mobileRequests[0].url), /Titre mobile\.mp3$/,
      'le nom du fichier accompagne la requête');
    assert.equal(btn.textContent, '💾 Enregistré', 'le bouton confirme l’écriture');
    assert.match(btn.title, /Download\/Titre mobile\.mp3/, 'l’emplacement écrit est rappelé dans l’infobulle');
    await new Promise(resolve => setTimeout(resolve, 6300));
    assert.equal(btn.textContent, '💾 Save local', 'la confirmation s’efface et le libellé revient');
    delete win.ReactNativeWebView;
    win.LocalAPI.fetch = realFetch;
    console.log('Save local : cache seul, téléchargement et disponibilité YouTube/SoundCloud vérifiés.');
  } finally {
    dom.window.close();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(cacheFile, { force: true });
    await fs.rm(scFile, { force: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
