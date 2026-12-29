// English summary: Verify the "About" window opened from the header title and the single version source.
// tests/test_about.js — Fenêtre « À propos » (js/about.js) et source unique de version.
//
// Trois choses sont épinglées ici :
//   1. le titre de l'en-tête est un vrai bouton (accessible au clavier) et il
//      ouvre `#about-modal`, refermable par la croix, le fond et Échap ;
//   2. la fenêtre n'invente jamais une version : elle affiche `app.version`,
//      `app.build` et les outils de `/api/health` tels quels, et retombe sur la
//      note hors-ligne quand le backend est absent (`file://`) ;
//   3. `package.json` reste la source unique — le build Android en dérive
//      `versionName`/`versionCode`, aucun des deux ne le réécrit à la main.
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
let failures = 0;
function ok(cond, label) {
  if (cond) { console.log('OK   : ' + label); return; }
  failures += 1;
  console.log('FAIL : ' + label);
}

const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const ABOUT_SRC = fs.readFileSync(path.join(ROOT, 'js', 'about.js'), 'utf8');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const WEB_HEALTH = {
  ok: true,
  ready: true,
  port: 5400,
  host: '0.0.0.0',
  app: { name: 'YT Music Web Mixer', version: '9.9.9', platform: 'web' },
  dependencies: { ytDlp: true, ytDlpVersion: '2026.01.15', ffmpeg: true, ffmpegVersion: null },
};

const ANDROID_HEALTH = {
  ok: true,
  ready: true,
  port: 18734,
  host: '127.0.0.1',
  app: { name: 'YTMusicMixer', version: '9.9.9', build: 99900, platform: 'android' },
  dependencies: { ytDlp: true, ffmpeg: true },
};

// Construit une page avec le vrai balisage, le vrai module, un faux catalogue
// (la clé rendue telle quelle) et un faux backend dont on choisit la réponse.
function build(health) {
  const dom = new JSDOM(HTML, { url: 'http://127.0.0.1:5410/', runScripts: 'outside-only' });
  const win = dom.window;
  let forced = 0;
  win.I18n = {
    t: (key) => key,
    bindText: () => {}, bindAttribute: () => {}, apply: () => {},
  };
  win.LocalAPI = {
    getHealth(force) {
      if (force) forced += 1;
      return Promise.resolve(health);
    },
  };
  win.eval(ABOUT_SRC);
  win.About.init();
  return { dom, win, forcedCalls: () => forced };
}

function rows(doc) {
  const list = doc.getElementById('about-rows');
  const labels = Array.from(list.querySelectorAll('dt')).map((dt) => dt.textContent);
  const values = Array.from(list.querySelectorAll('dd')).map((dd) => dd.textContent);
  const map = {};
  labels.forEach((label, index) => { map[label] = values[index]; });
  return map;
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function main() {
  // --- 1. Le titre est un bouton, la fenêtre existe ----------------------
  {
    const dom = new JSDOM(HTML, { runScripts: 'outside-only' });
    const doc = dom.window.document;
    const btn = doc.getElementById('about-open-btn');
    ok(!!btn, 'le titre porte un bouton #about-open-btn');
    ok(!!btn && btn.tagName === 'BUTTON' && btn.getAttribute('type') === 'button',
      'le titre est un vrai <button type="button"> (clavier + lecteurs d’écran)');
    ok(!!btn && btn.closest('h1') !== null, 'le bouton vit dans le <h1> de l’en-tête');
    const modal = doc.getElementById('about-modal');
    ok(!!modal && modal.hidden === true, 'la fenêtre À propos existe et démarre fermée');
    ok(!!modal && modal.getAttribute('role') === 'dialog' && modal.getAttribute('aria-modal') === 'true',
      'la fenêtre est un dialogue modal déclaré');
    ok(!!modal && modal.getAttribute('aria-labelledby') === 'about-title',
      'le dialogue est étiqueté par son titre');
    ok(doc.querySelectorAll('#about-modal [data-close-modal="about"]').length >= 2,
      'croix et fond portent le même data-close-modal');
    dom.window.close();
  }

  // --- 2. Web : la version vient de /api/health, pas du balisage ---------
  {
    const { dom, win } = build(WEB_HEALTH);
    const doc = win.document;
    doc.getElementById('about-open-btn').click();
    ok(doc.getElementById('about-modal').hidden === false, 'web : le clic sur le titre ouvre la fenêtre');
    await flush();
    const map = rows(doc);
    ok(map['about.fieldVersion'] === '9.9.9', 'web : version affichée = app.version du backend');
    ok(!('about.fieldBuild' in map), 'web : pas de numéro de build inventé côté navigateur');
    ok(map['about.fieldPlatform'] === 'about.platformWeb', 'web : plateforme navigateur');
    ok(map['about.fieldEngine'] === 'about.engineWeb', 'web : moteur Express');
    ok(map['about.fieldServer'] === win.location.origin, 'web : le serveur local affiché est l’origine réelle');
    ok(map['about.fieldYtDlp'] === '2026.01.15', 'web : version de yt-dlp reprise de la sonde');
    ok(map['about.fieldFfmpeg'] === 'about.installed',
      'web : ffmpeg détecté sans version lisible → « installé », jamais un faux numéro');
    ok(doc.getElementById('about-offline').hidden === true, 'web : note hors-ligne masquée');

    doc.querySelector('#about-modal .modal-close').click();
    ok(doc.getElementById('about-modal').hidden === true, 'web : la croix referme la fenêtre');
    doc.getElementById('about-open-btn').click();
    doc.querySelector('#about-modal .modal-backdrop').click();
    ok(doc.getElementById('about-modal').hidden === true, 'web : clic sur le fond = fermeture');

    doc.getElementById('about-open-btn').click();
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
    ok(doc.getElementById('about-modal').hidden === true, 'web : Échap referme la fenêtre');
    dom.window.close();
  }

  // --- 3. Android : versionName + versionCode, moteur embarqué ----------
  {
    const { dom, win } = build(ANDROID_HEALTH);
    const doc = win.document;
    doc.getElementById('about-open-btn').click();
    await flush();
    const map = rows(doc);
    ok(map['about.fieldVersion'] === '9.9.9', 'Android : version = versionName de l’APK');
    ok(map['about.fieldBuild'] === '99900', 'Android : numéro de build = versionCode');
    ok(map['about.fieldPlatform'] === 'about.platformAndroid', 'Android : plateforme application');
    ok(map['about.fieldEngine'] === 'about.engineAndroid', 'Android : moteur embarqué');
    ok(map['about.fieldYtDlp'] === 'about.installed', 'Android : yt-dlp présent sans version rapportée');
    dom.window.close();
  }

  // --- 4. Hors ligne : aucune version inventée --------------------------
  {
    const { dom, win } = build({ ok: false });
    const doc = win.document;
    doc.getElementById('about-open-btn').click();
    await flush();
    ok(doc.getElementById('about-rows').children.length === 0,
      'hors ligne : aucune ligne de version fabriquée');
    ok(doc.getElementById('about-offline').hidden === false,
      'hors ligne : la note explique pourquoi la version manque');
    dom.window.close();
  }

  // --- 5. Le module ne se câble qu'une fois -----------------------------
  {
    const { dom, win } = build(WEB_HEALTH);
    const doc = win.document;
    win.About.init();
    win.About.init();
    doc.getElementById('about-open-btn').click();
    doc.getElementById('about-open-btn').click();
    await flush();
    const map = rows(doc);
    ok(Object.keys(map).length === 6 && doc.querySelectorAll('#about-rows dt').length === 6,
      'init() idempotent : une seule série de lignes par ouverture (6 lignes web)');
    dom.window.close();
  }

  // --- 6. Catalogues FR/EN alignés sur les clés utilisées ---------------
  {
    const fr = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', 'web', 'fr.json'), 'utf8'));
    const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', 'web', 'en.json'), 'utf8'));
    const used = Array.from(ABOUT_SRC.matchAll(/'(about\.[A-Za-z.]+)'/g)).map((m) => m[1]);
    const unique = Array.from(new Set(used)).sort();
    const lookup = (catalog, key) => key.split('.').reduce((v, part) => (v ? v[part] : undefined), catalog);
    const missingFr = unique.filter((key) => typeof lookup(fr, key) !== 'string');
    const missingEn = unique.filter((key) => typeof lookup(en, key) !== 'string');
    ok(unique.length >= 10, 'le module référence bien ses libellés par clé i18n (' + unique.length + ')');
    ok(missingFr.length === 0, 'fr.json : toutes les clés about.* utilisées existent (' + missingFr.join(', ') + ')');
    ok(missingEn.length === 0, 'en.json : toutes les clés about.* utilisées existent (' + missingEn.join(', ') + ')');

    const frKeys = Object.keys(fr.about || {}).sort();
    const enKeys = Object.keys(en.about || {}).sort();
    ok(frKeys.join('|') === enKeys.join('|'), 'about.* : parité stricte des clés fr/en');
  }

  // --- 7. Source unique de version -------------------------------------
  {
    ok(/^\d+\.\d+\.\d+/.test(PKG.version), 'package.json porte une version sémantique (' + PKG.version + ')');
    ok(typeof PKG.productName === 'string' && PKG.productName.length > 0,
      'package.json porte le nom affiché (productName)');

    const gradle = fs.readFileSync(path.join(ROOT, 'mobile', 'android', 'app', 'build.gradle'), 'utf8');
    ok(gradle.includes("file('../../../package.json')"),
      'build.gradle lit la version depuis package.json');
    ok(!/versionName\s+"/.test(gradle), 'build.gradle ne réécrit plus versionName à la main');
    ok(!/versionCode\s+\d+/.test(gradle), 'build.gradle ne réécrit plus versionCode à la main');

    const system = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'system.js'), 'utf8');
    ok(system.includes("require('../../package.json')"),
      '/api/health publie la version de package.json (aucune constante recopiée)');

    const localServer = fs.readFileSync(
      path.join(ROOT, 'mobile', 'android', 'app', 'src', 'main', 'java', 'com', 'ytmusicmixer', 'app', 'LocalServer.kt'),
      'utf8',
    );
    ok(/getPackageInfo\(/.test(localServer) && /"platform":"android"/.test(localServer),
      'le serveur embarqué annonce versionName/versionCode de l’APK comme plateforme android');
  }

  if (failures) {
    console.log('\n' + failures + ' test(s) en échec.');
    process.exit(1);
  }
  console.log('\nFenêtre À propos : OK');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
