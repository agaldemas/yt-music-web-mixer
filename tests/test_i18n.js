'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const catalogs = {
  fr: JSON.parse(read('locales/web/fr.json')),
  en: JSON.parse(read('locales/web/en.json')),
};
const html = '<!doctype html><html lang="fr"><body>' +
  '<label for="language-select" data-i18n="common.language">Langue</label>' +
  '<select id="language-select" data-i18n-aria-label="common.language"><option value="fr">Français</option><option value="en">English</option></select>' +
  '<button id="playlist" title="Ouvrir la playlist" data-i18n-title="header.playlistOpenTitle">Playlist</button>' +
  '<button id="settings" data-i18n="header.settings">Paramètres</button>' +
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
    ({ dom } = createDom('http://127.0.0.1:5400/', false));
    const win = dom.window;
    win.localStorage.setItem('ytwm.language', 'fr');
    await win.I18n.init();
    assert.equal(win.document.documentElement.lang, 'fr');
    assert.equal(win.document.querySelector('#settings').textContent, 'Paramètres');
    assert.equal(win.document.querySelector('#playlist').title, 'Ouvrir la playlist');
    assert.equal(win.document.querySelector('#language-select').getAttribute('aria-label'), 'Langue');
    win.document.querySelector('#language-select').value = 'en';
    win.document.querySelector('#language-select').dispatchEvent(new win.Event('change', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(win.document.documentElement.lang, 'en');
    assert.equal(win.document.querySelector('#settings').textContent, 'Settings');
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

    const mixerDom = new JSDOM(read('index.html'));
    assert.ok(mixerDom.window.document.querySelector('#language-select'), 'Mixer page exposes the language selector');
    assert.equal(mixerDom.window.document.querySelector('#player-mode-menu').getAttribute('data-i18n-aria-label'), 'header.modeMenu');
    mixerDom.window.close();
    const sequencerDom = new JSDOM(read('sequencer.html'));
    assert.ok(sequencerDom.window.document.querySelector('#language-select'), 'Sequencer page exposes the language selector');
    assert.equal(sequencerDom.window.document.querySelector('h1 [data-i18n]').getAttribute('data-i18n'), 'sequencer.title');
    sequencerDom.window.close();
    console.log('I18n web: rendu, changement, persistance HTTP, registre file:// et sélecteurs des pages vérifiés.');
  } catch (error) {
    if (dom) dom.window.close();
    console.error(error);
    process.exitCode = 1;
  }
})();
