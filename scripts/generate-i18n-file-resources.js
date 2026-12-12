/* English summary: Generate file:// JavaScript locale registries from canonical web JSON catalogs. */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT, 'locales', 'web');
const GENERATED_DIR = path.join(WEB_DIR, 'generated');
const languages = fs.readdirSync(WEB_DIR)
  .filter(name => name.endsWith('.json'))
  .map(name => path.basename(name, '.json'))
  .sort();
const source = Object.fromEntries(languages.map(language => [
  language,
  JSON.parse(fs.readFileSync(path.join(WEB_DIR, language + '.json'), 'utf8')),
]));

function flattenKeys(value, prefix = '') {
  return Object.keys(value).sort().flatMap(key => {
    const next = prefix ? prefix + '.' + key : key;
    return value[key] && typeof value[key] === 'object' && !Array.isArray(value[key])
      ? flattenKeys(value[key], next)
      : [next];
  });
}

function lookup(value, dottedKey) {
  return dottedKey.split('.').reduce((node, key) => node && node[key], value);
}

function placeholders(value) {
  return [...String(value).matchAll(/{{\s*([\w.-]+)\s*}}/g)].map(match => match[1]).sort();
}

function generatedSource(language, catalog) {
  const serialized = JSON.stringify(catalog).replace(/</g, '\\u003c');
  const literal = JSON.stringify(serialized).replace(/</g, '\\u003c');
  return '// Generated from ../' + language + '.json. Do not edit.\n' +
    '(function (root) {\n' +
    '  root.YTWM_I18N_CATALOGS = root.YTWM_I18N_CATALOGS || {};\n' +
    '  root.YTWM_I18N_CATALOGS[' + JSON.stringify(language) + '] = JSON.parse(' + literal + ');\n' +
    '})(window);\n';
}

function validate() {
  if (!source.fr || !source.en) throw new Error('Expected locales/web/fr.json and en.json');
  const referenceKeys = flattenKeys(source.fr);
  for (const language of languages) {
    const catalog = source[language];
    const keys = flattenKeys(catalog);
    if (JSON.stringify(keys) !== JSON.stringify(referenceKeys)) {
      throw new Error('Locale key mismatch: ' + language);
    }
    for (const key of keys) {
      const value = lookup(catalog, key);
      if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid string value: ' + language + '.' + key);
      if (JSON.stringify(placeholders(value)) !== JSON.stringify(placeholders(lookup(source.fr, key)))) {
        throw new Error('Placeholder mismatch: ' + language + '.' + key);
      }
    }
  }
}

function run(checkOnly) {
  validate();
  if (!checkOnly) fs.mkdirSync(GENERATED_DIR, { recursive: true });
  for (const language of languages) {
    const target = path.join(GENERATED_DIR, language + '.js');
    const expected = generatedSource(language, source[language]);
    if (checkOnly) {
      if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== expected) {
        throw new Error('Generated file is stale: ' + path.relative(ROOT, target) + '; run npm run i18n:build:file');
      }
    } else {
      fs.writeFileSync(target, expected);
    }
  }
  console.log(checkOnly ? 'Web locale JSON and file:// registries are valid.' : 'Generated file:// locale registries.');
}

try {
  run(process.argv.includes('--check'));
} catch (error) {
  console.error('[i18n] ' + error.message);
  process.exitCode = 1;
}
