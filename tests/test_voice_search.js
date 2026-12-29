/**
 * Recherche vocale (js/voice-search.js).
 *
 * Vérifie la règle et ses bornes : bouton révélé seulement quand la Web Speech API
 * est là ET le contexte est sécurisé, transcription qui remplit le champ sans jamais
 * cliquer sur 🔍, un seul micro à la fois, et messages d'erreur sans écraser une
 * erreur de lecture existante. Le moteur vocal lui-même (Google) n'est pas simulable :
 * on vérifie le contrat du module, pas la qualité de la reconnaissance.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'voice-search.js'), 'utf8');
const FR = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locales', 'web', 'fr.json'), 'utf8'));
const EN = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locales', 'web', 'en.json'), 'utf8'));

let pass = 0;
let fail = 0;
function assert(label, ok, detail) {
  if (ok) { console.log('  ✓', label); pass++; }
  else { console.log('  ✗', label, detail == null ? '' : String(detail)); fail++; }
}

function lookup(catalog, key) {
  return String(key).split('.').reduce((node, part) => (node && node[part]), catalog);
}

const PAGE = `<!doctype html><html><body>
  <section class="deck" data-deck="A">
    <div class="deck-search">
      <input type="search" class="search-input" data-deck="A">
      <button class="deck-voice-btn" type="button" data-deck="A" aria-pressed="false" hidden data-i18n-title="search.voiceAria" data-i18n-aria-label="search.voiceAria"><span aria-hidden="true">🎤</span></button>
      <button class="search-btn" type="button" data-deck="A">🔍</button>
    </div>
    <div class="deck-error" data-deck="A" role="alert" hidden></div>
  </section>
  <section class="deck" data-deck="B">
    <div class="deck-search">
      <input type="search" class="search-input" data-deck="B">
      <button class="deck-voice-btn" type="button" data-deck="B" aria-pressed="false" hidden data-i18n-title="search.voiceAria" data-i18n-aria-label="search.voiceAria"><span aria-hidden="true">🎤</span></button>
      <button class="search-btn" type="button" data-deck="B">🔍</button>
    </div>
    <div class="deck-error" data-deck="B" role="alert" hidden></div>
  </section>
</body></html>`;

function boot(options = {}) {
  const dom = new JSDOM(PAGE, { url: 'http://localhost:5400/', runScripts: 'outside-only' });
  const win = dom.window;
  const doc = win.document;
  const created = [];
  win.isSecureContext = options.secure !== false;

  class FakeRecognition {
    constructor() {
      created.push(this);
      this.lang = '';
      this.interimResults = false;
      this.continuous = true;
      this.maxAlternatives = 0;
      this.started = false;
      this.stops = 0;
    }
    start() { this.started = true; if (this.onstart) this.onstart(); }
    stop() { this.stops += 1; if (this.onend) this.onend({}); }
    abort() { this.stops += 1; if (this.onend) this.onend({}); }
    emit(transcript, isFinal) {
      const results = [{ isFinal, 0: { transcript } }];
      if (this.onresult) this.onresult({ resultIndex: 0, results });
    }
    emitError(code) {
      if (this.onerror) this.onerror({ error: code });
      if (this.onend) this.onend({});
    }
  }
  if (options.api !== false) win.SpeechRecognition = FakeRecognition;

  win.I18n = {
    t: (key) => (typeof lookup(FR, key) === 'string' ? lookup(FR, key) : key),
    bindAttribute(node, attribute, key) {
      node.setAttribute('data-i18n-' + attribute, key);
      node.setAttribute(attribute, typeof lookup(FR, key) === 'string' ? lookup(FR, key) : key);
      return true;
    },
  };

  win.eval(SOURCE);
  win.VoiceSearch.init();

  const btn = (deck) => doc.querySelector('.deck-voice-btn[data-deck="' + deck + '"]');
  const input = (deck) => doc.querySelector('input.search-input[data-deck="' + deck + '"]');
  const errorBox = (deck) => doc.querySelector('.deck-error[data-deck="' + deck + '"]');
  let searchClicks = 0;
  doc.querySelectorAll('.search-btn').forEach((node) => node.addEventListener('click', () => { searchClicks += 1; }));
  let inputEvents = 0;
  doc.querySelectorAll('input.search-input').forEach((node) => node.addEventListener('input', () => { inputEvents += 1; }));

  return {
    dom, win, doc, created, btn, input, errorBox,
    click: (deck) => btn(deck).dispatchEvent(new win.Event('click', { bubbles: true })),
    type: (deck) => input(deck).dispatchEvent(new win.Event('keydown', { bubbles: true })),
    countInputEvents: () => inputEvents,
    countSearchClicks: () => searchClicks,
  };
}

function run() {
  console.log('sans Web Speech API (WebView Android, Safari absent)');
  {
    const env = boot({ api: false });
    assert('isSupported() faux', env.win.VoiceSearch.isSupported() === false);
    assert('bouton A toujours masqué', env.btn('A').hidden === true);
    assert('bouton B toujours masqué', env.btn('B').hidden === true);
    env.click('A');
    assert('aucune instance de reconnaissance créée', env.created.length === 0, env.created.length);
    env.dom.window.close();
  }

  console.log('http://LAN : contexte non sécurisé');
  {
    const env = boot({ secure: false });
    assert('isSupported() faux', env.win.VoiceSearch.isSupported() === false);
    assert('bouton masqué', env.btn('A').hidden === true);
    env.click('A');
    assert('aucune dictée lancée', env.created.length === 0, env.created.length);
    env.dom.window.close();
  }

  console.log('contexte sécurisé + API présente');
  {
    const env = boot();
    assert('isSupported() vrai', env.win.VoiceSearch.isSupported() === true);
    assert('bouton A révélé', env.btn('A').hidden === false);
    assert('bouton B révélé', env.btn('B').hidden === false);
    assert('aria-pressed au repos', env.btn('A').getAttribute('aria-pressed') === 'false');
    assert('libellé i18n FR', env.btn('A').getAttribute('aria-label') === lookup(FR, 'search.voiceAria'),
      env.btn('A').getAttribute('aria-label'));
    assert('EN catalogue porte la même clé', typeof lookup(EN, 'search.voiceAria') === 'string');

    env.click('A');
    assert('une reconnaissance créée', env.created.length === 1, env.created.length);
    const rec = env.created[0];
    assert('démarrée', rec.started === true);
    assert('langue fr-FR', rec.lang === 'fr-FR', rec.lang);
    assert('interimResults activé', rec.interimResults === true);
    assert('continuous désactivé (auto-stop)', rec.continuous === false);
    assert('maxAlternatives = 1', rec.maxAlternatives === 1, rec.maxAlternatives);
    assert('bouton en état d’écoute', env.btn('A').getAttribute('aria-pressed') === 'true');
    assert('libellé « écoute »', env.btn('A').getAttribute('aria-label') === lookup(FR, 'search.voiceListening'),
      env.btn('A').getAttribute('aria-label'));

    rec.emit('daft punk', false);
    assert('intérimaire affiché dans le champ', env.input('A').value === 'daft punk', env.input('A').value);
    assert('intérimaire n’émet pas input', env.countInputEvents() === 0, env.countInputEvents());

    rec.emit('daft punk one more time', true);
    rec.stop();
    assert('champ rempli par le résultat final', env.input('A').value === 'daft punk one more time', env.input('A').value);
    assert('un seul événement input au commit', env.countInputEvents() === 1, env.countInputEvents());
    assert('bouton revenu au repos', env.btn('A').getAttribute('aria-pressed') === 'false');
    assert('libellé revenu à « recherche vocale »', env.btn('A').getAttribute('aria-label') === lookup(FR, 'search.voiceAria'));
    assert('🔍 jamais cliqué', env.countSearchClicks() === 0, env.countSearchClicks());
    env.dom.window.close();
  }

  console.log('saisie existante conservée en préfixe');
  {
    const env = boot();
    env.input('A').value = 'daft punk';
    env.click('A');
    env.created[0].emit('one more time', true);
    env.created[0].stop();
    assert('préfixe + dictée', env.input('A').value === 'daft punk one more time', env.input('A').value);
    env.dom.window.close();
  }

  console.log('aucun résultat final : la saisie d’origine revient');
  {
    const env = boot();
    env.input('A').value = 'déjà tapé';
    env.click('A');
    env.created[0].emit('brouillon', false);
    env.created[0].stop();
    assert('valeur restaurée', env.input('A').value === 'déjà tapé', env.input('A').value);
    assert('aucun événement input', env.countInputEvents() === 0, env.countInputEvents());
    env.dom.window.close();
  }

  console.log('re-clic = arrêt');
  {
    const env = boot();
    env.click('A');
    const rec = env.created[0];
    env.click('A');
    assert('stop() appelé une fois', rec.stops === 1, rec.stops);
    assert('bouton au repos', env.btn('A').getAttribute('aria-pressed') === 'false');
    env.dom.window.close();
  }

  console.log('un seul micro à la fois');
  {
    const env = boot();
    env.click('A');
    const first = env.created[0];
    env.click('B');
    assert('A arrêté par le démarrage de B', first.stops === 1, first.stops);
    assert('B démarré', env.created.length === 2 && env.created[1].started === true, env.created.length);
    assert('B en état d’écoute', env.btn('B').getAttribute('aria-pressed') === 'true');
    assert('A revenu au repos', env.btn('A').getAttribute('aria-pressed') === 'false');
    env.dom.window.close();
  }

  console.log('erreurs');
  {
    const env = boot();
    env.click('A');
    env.created[0].emitError('not-allowed');
    assert('micro refusé : message affiché', env.errorBox('A').hidden === false);
    assert('message = voiceDenied', env.errorBox('A').textContent === lookup(FR, 'search.voiceDenied'),
      env.errorBox('A').textContent);
    assert('bouton au repos après refus', env.btn('A').getAttribute('aria-pressed') === 'false');
    assert('🔍 toujours jamais cliqué', env.countSearchClicks() === 0);
    env.dom.window.close();
  }
  {
    const env = boot();
    const busy = env.errorBox('A');
    busy.textContent = 'La piste ne démarre pas.';
    busy.hidden = false;
    env.click('A');
    env.created[0].emitError('network');
    assert('erreur de lecture existante non écrasée', busy.textContent === 'La piste ne démarre pas.', busy.textContent);
    env.dom.window.close();
  }
  {
    const env = boot();
    env.click('A');
    env.created[0].emitError('aborted');
    assert('aborted reste silencieux', env.errorBox('A').hidden === true);
    env.dom.window.close();
  }

  console.log('interruptions');
  {
    const env = boot();
    env.click('A');
    env.type('A');
    assert('taper au clavier arrête la dictée', env.created[0].stops === 1, env.created[0].stops);
    env.dom.window.close();
  }
  {
    const env = boot();
    env.click('A');
    env.win.dispatchEvent(new env.win.Event('pagehide'));
    assert('pagehide arrête la dictée', env.created[0].stops === 1, env.created[0].stops);
    env.dom.window.close();
  }

  console.log('init() idempotent');
  {
    const env = boot();
    env.win.VoiceSearch.init();
    env.win.VoiceSearch.init();
    env.click('A');
    assert('un seul écouteur par bouton', env.created.length === 1, env.created.length);
    assert('start() une seule fois', env.created[0].stops === 0);
    env.win.VoiceSearch.stopAll();
    assert('stopAll() couvre les deux platines', env.created[0].stops === 1, env.created[0].stops);
    env.dom.window.close();
  }

  console.log(`\nRecherche vocale : ${pass} vérifications passées, ${fail} échec(s).`);
  process.exit(fail === 0 ? 0 : 1);
}

run();
