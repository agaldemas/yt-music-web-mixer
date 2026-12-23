// English summary: Verify static locale catalogs and FR/EN rendering over HTTP and file://.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const lookup = (catalog, key) => key.split('.').reduce((value, part) => value && value[part], catalog);
const catalogs = {
  fr: JSON.parse(read('locales/web/fr.json')),
  en: JSON.parse(read('locales/web/en.json')),
};
const dynamicSettingsKeys = [
  'settings.mode.detecting',
  'settings.mode.autoDjAvailable',
  'settings.mode.autoDjUnavailable',
  'settings.mode.enabled',
  'settings.mode.switchFailed',
  'settings.apiKey.invalidFormat',
  'settings.apiKey.saved',
  'settings.apiKey.deletedSearchDisabled',
  'settings.apiKey.deleted',
  'settings.server.loadFailed',
  'settings.server.saveSuccess',
  'settings.server.saveFailed',
  'settings.server.saveFailedHttp',
];
const dynamicDeckKeys = ['deck.muteEnable', 'deck.muteEnabled'];
const deckUiKeys = [
  'deck.titleA', 'deck.titleB', 'deck.noVideoLoaded', 'deck.loadLocal', 'deck.saveLocal',
  'deck.addToPlaylist', 'deck.transportPlayPause', 'deck.position', 'deck.duration', 'deck.positionSlider',
];
const searchUiKeys = ['search.placeholder', 'search.inputAriaA', 'search.inputAriaB', 'search.submitAria', 'search.youtubeMode', 'search.pipedModeEnabled'];
const playlistUiKeys = ['playlist.mixStart', 'playlist.mixStop', 'playlist.linkFolder', 'playlist.createFromFolder', 'playlist.saveJson', 'playlist.loadJson', 'playlist.clear',
  'tooltips.playlist.shuffle', 'tooltips.playlist.shuffleOn'];
const html = '<!doctype html><html lang="fr"><body>' +
  '<label for="language-select" data-i18n="common.language">Langue</label>' +
  '<select id="language-select" data-i18n-aria-label="common.language"><option value="fr">Français</option><option value="en">English</option></select>' +
  '<button id="playlist" title="Ouvrir la playlist" data-i18n-title="header.playlistOpenTitle">Playlist</button>' +
  '<button id="settings" data-i18n="header.settings">Paramètres</button>' +
  '<span id="tooltip-help" data-tooltip="Aide" data-i18n-tooltip="common.help"></span>' +
  '<span id="dynamic-text"></span>' +
  '</body></html>';

function createDom(url, fileMode) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  const win = dom.window;
  if (fileMode) {
    let fileScriptLoads = 0;
    let storedLanguage = 'fr';
    Object.defineProperty(win, 'localStorage', {
      configurable: true,
      value: { getItem: () => storedLanguage, setItem: (key, value) => { storedLanguage = value; } },
    });
    win._getFileScriptLoadCount = () => fileScriptLoads;
    const append = win.document.head.appendChild.bind(win.document.head);
    win.document.head.appendChild = function (node) {
      const match = node.tagName === 'SCRIPT' && node.src.match(/\/locales\/web\/generated\/(fr|en)\.js$/);
      if (match) {
        fileScriptLoads += 1;
        win.eval(read('locales/web/generated/' + match[1] + '.js'));
        setTimeout(() => node.onload(), 0);
        return node;
      }
      return append(node);
    };
    win.fetch = () => { throw new Error('file mode must use generated script resources'); };
  } else {
    win.fetch = async requested => ({
      ok: true,
      json: async () => catalogs[requested.endsWith('/en.json') ? 'en' : 'fr'],
    });
  }
  win.eval(read('js/i18n.js'));
  return { dom, win };
}

(async function () {
  let dom;
  try {
    for (const key of dynamicSettingsKeys) {
      assert.equal(typeof lookup(catalogs.fr, key), 'string', 'FR dynamic settings key: ' + key);
      assert.equal(typeof lookup(catalogs.en, key), 'string', 'EN dynamic settings key: ' + key);
    }
    for (const key of dynamicDeckKeys.concat(deckUiKeys, searchUiKeys, playlistUiKeys)) {
      assert.equal(typeof lookup(catalogs.fr, key), 'string', 'FR playlist/deck/search key: ' + key);
      assert.equal(typeof lookup(catalogs.en, key), 'string', 'EN playlist/deck/search key: ' + key);
    }
    ({ dom } = createDom('http://127.0.0.1:5400/', false));
    const win = dom.window;
    win.localStorage.setItem('ytwm.language', 'fr');
    await win.I18n.init();
    const cueTooltip = win.document.createElement('button');
    win.document.body.appendChild(cueTooltip);
    win.I18n.bindAttribute(cueTooltip, 'title', 'tooltips.playlist.loadCue', { deck: 'A', cue: '1:20' });
    win.I18n.bindAttribute(cueTooltip, 'data-tooltip', 'tooltips.playlist.loadCue', { deck: 'A', cue: '1:20' });
    const dynamicText = win.document.querySelector('#dynamic-text');
    win.I18n.bindText(dynamicText, 'settings.mode.enabled', { mode: 'DJ' });
    const muteText = win.document.createElement('span');
    win.document.body.appendChild(muteText);
    win.I18n.bindText(muteText, 'deck.muteEnable');
    const muteEnabledText = win.document.createElement('span');
    win.document.body.appendChild(muteEnabledText);
    win.I18n.bindText(muteEnabledText, 'deck.muteEnabled');
    const pipedText = win.document.createElement('span');
    win.document.body.appendChild(pipedText);
    win.I18n.bindText(pipedText, 'search.pipedModeEnabled');
    const mixStopText = win.document.createElement('span');
    win.document.body.appendChild(mixStopText);
    win.I18n.bindText(mixStopText, 'playlist.mixStop');
    // Bouton « >> » de la playlist : infobulle et nom accessible viennent des
    // catalogues, jamais du HTML (icône seule).
    const nextTooltip = win.document.createElement('button');
    win.document.body.appendChild(nextTooltip);
    win.I18n.bindAttribute(nextTooltip, 'title', 'tooltips.playlist.next');
    win.I18n.bindAttribute(nextTooltip, 'aria-label', 'tooltips.playlist.nextAria');
    // Bouton « 🔀 » (ordre aléatoire) : l'infobulle change avec l'état, donc
    // elle est liée deux fois, comme le fait `syncShuffleButton()`.
    const shuffleTooltip = win.document.createElement('button');
    win.document.body.appendChild(shuffleTooltip);
    win.I18n.bindAttribute(shuffleTooltip, 'title', 'tooltips.playlist.shuffle');
    win.I18n.bindAttribute(shuffleTooltip, 'aria-label', 'tooltips.playlist.shuffle');
    assert.equal(win.document.documentElement.lang, 'fr');
    assert.equal(win.document.querySelector('#settings').textContent, 'Paramètres');
    assert.equal(win.document.querySelector('#tooltip-help').getAttribute('data-tooltip'), 'Aide');
    assert.equal(cueTooltip.title, 'Charger dans la voie A, en pause à 1:20 — retire la piste de la playlist');
    assert.equal(cueTooltip.getAttribute('data-tooltip'), cueTooltip.title);
    assert.equal(dynamicText.textContent, 'Mode « DJ » activé.');
    assert.equal(muteText.textContent, 'Activer le son');
    assert.equal(muteEnabledText.textContent, 'Son activé');
    assert.equal(pipedText.textContent, '🟢 Recherche Piped');
    assert.equal(mixStopText.textContent, 'Arrêter le mix');
    assert.equal(nextTooltip.title, 'Passer au morceau suivant de la playlist, avec un fondu entre les voies');
    assert.equal(nextTooltip.getAttribute('aria-label'), 'Passer au morceau suivant de la playlist');
    assert.equal(shuffleTooltip.title, 'Jouer la playlist dans un ordre aléatoire, tiré au hasard');
    assert.equal(shuffleTooltip.getAttribute('aria-label'), shuffleTooltip.title);
    assert.equal(win.document.querySelector('#playlist').title, 'Ouvrir la playlist');
    assert.equal(win.document.querySelector('#language-select').getAttribute('aria-label'), 'Langue');
    win.document.querySelector('#language-select').value = 'en';
    win.document.querySelector('#language-select').dispatchEvent(new win.Event('change', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(win.document.documentElement.lang, 'en');
    assert.equal(win.document.querySelector('#settings').textContent, 'Settings');
    assert.equal(win.document.querySelector('#tooltip-help').getAttribute('data-tooltip'), 'Help');
    assert.equal(cueTooltip.title, 'Load on deck A paused at 1:20 — remove the track from the playlist');
    assert.equal(cueTooltip.getAttribute('data-tooltip'), cueTooltip.title);
    assert.equal(dynamicText.textContent, 'Mode “DJ” enabled.');
    assert.equal(muteText.textContent, 'Enable sound');
    assert.equal(muteEnabledText.textContent, 'Sound on');
    assert.equal(pipedText.textContent, '🟢 Piped search');
    assert.equal(mixStopText.textContent, 'Stop mix');
    assert.equal(nextTooltip.title, 'Skip to the next track in the playlist, with a crossfade between decks');
    assert.equal(shuffleTooltip.title, 'Play the playlist in random order',
      'FR/EN : l’infobulle du mode aléatoire suit la langue');
    assert.equal(nextTooltip.getAttribute('aria-label'), 'Skip to the next track in the playlist');
    assert.equal(win.document.querySelector('#playlist').title, 'Open playlist');
    assert.equal(win.localStorage.getItem('ytwm.language'), 'en');
    dom.window.close();

    ({ dom } = createDom('file:///app/index.html', true));
    const fileWin = dom.window;
    await fileWin.I18n.init();
    fileWin.document.querySelector('#language-select').value = 'en';
    fileWin.document.querySelector('#language-select').dispatchEvent(new fileWin.Event('change', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(fileWin.document.documentElement.lang, 'en');
    assert.equal(fileWin.document.querySelector('#settings').textContent, 'Settings');
    assert.equal(fileWin._getFileScriptLoadCount(), 2, 'file:// loads each generated locale script on demand');
    dom.window.close();

    const mixerDom = new JSDOM(read('index.html'), { url: 'http://127.0.0.1:5400/', runScripts: 'outside-only' });
    const sequencerDom = new JSDOM(read('sequencer.html'), { url: 'http://127.0.0.1:5400/sequencer.html', runScripts: 'outside-only' });
    assert.ok(mixerDom.window.document.querySelector('#language-select'), 'Mixer page exposes the language selector');
    assert.ok(sequencerDom.window.document.querySelector('#language-select'), 'Sequencer page exposes the language selector');
    assert.equal(mixerDom.window.document.querySelector('#player-mode-menu').getAttribute('data-i18n-aria-label'), 'header.modeMenu');
    assert.equal(sequencerDom.window.document.querySelector('h1 [data-i18n]').getAttribute('data-i18n'), 'sequencer.title');
    const productPages = [mixerDom, sequencerDom];
    for (const [index, pageDom] of productPages.entries()) {
      const pageName = index === 0 ? 'Mixer' : 'Sequencer';
      const productWindow = pageDom.window;
      const document = productWindow.document;
      const untranslatedTitles = [...document.querySelectorAll('[title]')]
        .filter(node => !node.hasAttribute('data-i18n-title'));
      assert.deepEqual(untranslatedTitles.map(node => node.id || node.className), [], pageName + ' title attributes must use locale keys');
      for (const node of document.querySelectorAll('[data-i18n-title]')) {
        const key = node.getAttribute('data-i18n-title');
        assert.equal(typeof lookup(catalogs.fr, key), 'string', pageName + ' FR title key: ' + key);
        assert.equal(typeof lookup(catalogs.en, key), 'string', pageName + ' EN title key: ' + key);
      }
      for (const attribute of ['data-i18n', 'data-i18n-placeholder']) {
        for (const node of document.querySelectorAll('[' + attribute + ']')) {
          const key = node.getAttribute(attribute);
          assert.equal(typeof lookup(catalogs.fr, key), 'string', pageName + ' FR ' + attribute + ' key: ' + key);
          assert.equal(typeof lookup(catalogs.en, key), 'string', pageName + ' EN ' + attribute + ' key: ' + key);
        }
      }
      for (const node of document.querySelectorAll('[data-i18n-aria-label]')) {
        const key = node.getAttribute('data-i18n-aria-label');
        assert.equal(typeof lookup(catalogs.fr, key), 'string', pageName + ' FR aria key: ' + key);
        assert.equal(typeof lookup(catalogs.en, key), 'string', pageName + ' EN aria key: ' + key);
      }
      const untranslatedTooltips = [...document.querySelectorAll('[data-tooltip]')]
        .filter(node => !node.hasAttribute('data-i18n-tooltip'));
      assert.deepEqual(untranslatedTooltips.map(node => node.id || node.className), [], pageName + ' data-tooltip values must use locale keys');
      for (const node of document.querySelectorAll('[data-i18n-tooltip]')) {
        const key = node.getAttribute('data-i18n-tooltip');
        assert.equal(typeof lookup(catalogs.fr, key), 'string', pageName + ' FR tooltip key: ' + key);
        assert.equal(typeof lookup(catalogs.en, key), 'string', pageName + ' EN tooltip key: ' + key);
      }
      productWindow.fetch = async requested => ({
        ok: true,
        json: async () => catalogs[requested.endsWith('/en.json') ? 'en' : 'fr'],
      });
      productWindow.eval(read('js/i18n.js'));
      await productWindow.I18n.setLanguage('fr');
      if (index === 0) {
        assert.equal(document.querySelector('#settings-title [data-i18n]').textContent, 'Paramètres');
        assert.equal(document.querySelector('#api-key-save').textContent, 'Enregistrer');
        assert.equal(document.querySelector('.tooltip-icon').getAttribute('aria-label'), 'Aide');
        assert.equal(document.querySelector('#queue-mix-label').textContent, 'Lancer le mix');
        assert.equal(document.querySelector('#queue-folder-link [data-i18n]').textContent, 'Associer le dossier');
        assert.equal(document.querySelector('#queue-folder-json [data-i18n]').textContent, 'Créer une playlist');
        assert.equal(document.querySelector('#queue-folder-link').getAttribute('aria-label'), 'Associer le dossier des MP3 à la playlist');
        assert.equal(document.querySelector('#queue-folder-json').getAttribute('aria-label'), 'Créer une playlist depuis un dossier de MP3');
        assert.equal(document.querySelector('#queue-save-json').getAttribute('aria-label'), 'Sauvegarder la playlist en JSON');
        assert.equal(document.querySelector('#queue-load-json').getAttribute('aria-label'), 'Charger une playlist JSON (ajoute à la liste)');
        assert.equal(document.querySelector('#queue-clear').getAttribute('aria-label'), 'Vider la playlist');
        assert.equal(document.querySelector('#queue-save-json [data-i18n]').textContent, 'Sauvegarder');
        assert.equal(document.querySelector('#queue-load-json [data-i18n]').textContent, 'Charger');
        assert.equal(document.querySelector('#queue-clear [data-i18n]').textContent, 'Vider');
        assert.equal(document.querySelector('#queue-close').getAttribute('aria-label'), 'Fermer');
        assert.deepEqual([...document.querySelectorAll('.deck-title')].map(node => node.textContent), ['Voie A', 'Voie B']);
        assert.deepEqual([...document.querySelectorAll('.deck-mute-label')].map(node => node.textContent), ['Activer le son', 'Activer le son']);
        assert.equal(document.querySelector('.search-input[data-deck="A"]').placeholder, 'Rechercher un morceau…');
        assert.equal(document.querySelector('.search-input[data-deck="A"]').getAttribute('aria-label'), 'Recherche voie A');
        assert.equal(document.querySelector('.search-input[data-deck="B"]').getAttribute('aria-label'), 'Recherche voie B');
        assert.equal(document.querySelector('.deck-a .search-btn').getAttribute('aria-label'), 'Lancer la recherche');
        assert.equal(document.querySelector('.deck-a .piped-mode-label').textContent, '⚪ YouTube API');
        assert.equal(document.querySelector('#deck-load-local-a [data-i18n]').textContent, 'Charger en local');
        assert.equal(document.querySelector('#deck-save-local-a [data-i18n]').textContent, 'Sauvegarder en local');
        assert.equal(document.querySelector('.deck-a .deck-msg-send [data-i18n]').textContent, 'Ajouter à la playlist');
        assert.equal(document.querySelector('.player-placeholder[data-deck="A"] span').textContent, 'Aucune vidéo chargée');
        assert.equal(document.querySelector('.deck-a .dt-play').getAttribute('aria-label'), 'Lecture / Pause');
        assert.equal(document.querySelector('.deck-a .dt-seek').getAttribute('aria-label'), 'Position du morceau');
      }
      await productWindow.I18n.setLanguage('en');
      if (index === 0) {
        assert.equal(document.querySelector('#queue-mix-toggle').title, 'Play the playlist alternating between A and B, with a crossfade between tracks');
        assert.equal(document.querySelector('.tooltip-icon').getAttribute('data-tooltip'), 'Maximum duration accepted for full extraction. Example: 14400 for 4 hours, 1800 for 30 minutes.');
        assert.equal(document.querySelector('.tooltip-icon').getAttribute('aria-label'), 'Help');
        assert.equal(document.querySelector('#queue-mix-label').textContent, 'Start mix');
        assert.equal(document.querySelector('#queue-folder-link [data-i18n]').textContent, 'Link folder');
        assert.equal(document.querySelector('#queue-folder-json [data-i18n]').textContent, 'Create playlist');
        assert.equal(document.querySelector('#queue-folder-link').getAttribute('aria-label'), 'Link the MP3 folder to the playlist');
        assert.equal(document.querySelector('#queue-folder-json').getAttribute('aria-label'), 'Create a playlist from an MP3 folder');
        assert.equal(document.querySelector('#queue-save-json').getAttribute('aria-label'), 'Save the playlist as JSON');
        assert.equal(document.querySelector('#queue-load-json').getAttribute('aria-label'), 'Load a JSON playlist and append its entries');
        assert.equal(document.querySelector('#queue-clear').getAttribute('aria-label'), 'Clear the playlist');
        assert.equal(document.querySelector('#queue-save-json [data-i18n]').textContent, 'Save');
        assert.equal(document.querySelector('#queue-load-json [data-i18n]').textContent, 'Load');
        assert.equal(document.querySelector('#queue-clear [data-i18n]').textContent, 'Clear');
        assert.equal(document.querySelector('#queue-close').getAttribute('aria-label'), 'Close');
        assert.equal(document.querySelector('[data-reset="gain"]').getAttribute('aria-label'), 'Reset gain');
        assert.equal(document.querySelector('#settings-title [data-i18n]').textContent, 'Settings');
        assert.equal(document.querySelector('#api-key-input').placeholder, 'AIzaSy... (stored locally and sent only to Google)');
        assert.equal(document.querySelector('#api-key-save').textContent, 'Save');
        assert.equal(document.querySelector('#player-mode-select option[value="piped"]').textContent, 'DJ (Audio / DSP)');
        assert.equal(document.querySelector('#pfa-switch').textContent, 'Switch both decks');
        assert.deepEqual([...document.querySelectorAll('.deck-title')].map(node => node.textContent), ['Deck A', 'Deck B']);
        assert.deepEqual([...document.querySelectorAll('.deck-mute-label')].map(node => node.textContent), ['Enable sound', 'Enable sound']);
        assert.equal(document.querySelector('.search-input[data-deck="A"]').placeholder, 'Search for a track…');
        assert.equal(document.querySelector('.search-input[data-deck="A"]').getAttribute('aria-label'), 'Search deck A');
        assert.equal(document.querySelector('.search-input[data-deck="B"]').getAttribute('aria-label'), 'Search deck B');
        assert.equal(document.querySelector('.deck-a .search-btn').getAttribute('aria-label'), 'Run search');
        assert.equal(document.querySelector('.deck-a .piped-mode-label').textContent, '⚪ YouTube API');
        assert.equal(document.querySelector('#deck-load-local-a [data-i18n]').textContent, 'Load local');
        assert.equal(document.querySelector('#deck-save-local-a [data-i18n]').textContent, 'Save local');
        assert.equal(document.querySelector('.deck-a .deck-msg-send [data-i18n]').textContent, 'Add to playlist');
        assert.equal(document.querySelector('.player-placeholder[data-deck="A"] span').textContent, 'No video loaded');
        assert.equal(document.querySelector('.deck-a .dt-play').getAttribute('aria-label'), 'Play / Pause');
        assert.equal(document.querySelector('.deck-a .dt-seek').getAttribute('aria-label'), 'Track position');
      } else {
        assert.equal(document.querySelector('#randomize').title, 'Generate a new musically sensible pattern on each click');
        assert.equal(document.querySelector('#sample-remove').title, 'Remove the audio sample');
      }
      productWindow.close();
    }
    console.log('I18n web: rendu, changement, persistance HTTP, registre file://, tooltips, paramètres, decks, recherche et playlist FR/EN vérifiés.');
  } catch (error) {
    if (dom) dom.window.close();
    console.error(error);
    process.exitCode = 1;
  }
})();
