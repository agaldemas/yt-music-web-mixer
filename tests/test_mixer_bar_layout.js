/*
 * test_mixer_bar_layout.js — barre du bas et badge BPM réellement responsive.
 *
 * Deux plaintes sur téléphone : la barre de mixage se contentait de défiler
 * horizontalement (des commandes restaient hors écran, sans indice), et le
 * badge BPM débordait du cadre du deck parce qu'il ne pouvait pas rétrécir et
 * affichait « 128 BPM » alors que l'étiquette BPM est déjà sous la valeur.
 *
 * Le test lit la feuille de style et la source, plutôt que de simuler un
 * moteur de rendu : ce sont ces règles-là qui décident du débordement.
 */

'use strict';

var fs = require('fs');
var path = require('path');

var ROOT = path.join(__dirname, '..');
var css = fs.readFileSync(path.join(ROOT, 'css', 'styles.css'), 'utf8');
var djControls = fs.readFileSync(path.join(ROOT, 'js', 'deck-dj-controls.js'), 'utf8');

var passed = 0;
var failed = 0;

function assert(label, ok) {
  if (ok) { passed += 1; console.log('  ✓ ' + label); }
  else { failed += 1; console.log('  ✗ ' + label); }
}

/** Bloc `@media (max-width: 980px) { ... }` avec ses accolades équilibrées. */
function mediaBlock(query) {
  var start = css.indexOf(query);
  if (start < 0) return '';
  var open = css.indexOf('{', start);
  var depth = 0;
  for (var i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open, i + 1);
    }
  }
  return '';
}

/**
 * Corps de la règle de premier niveau `.sélecteur { ... }`. Les règles des
 * media queries sont indentées, celles de la feuille ne le sont pas : exiger
 * le début de ligne évite de lire la version « écran étroit ».
 */
function rule(selector) {
  var quoted = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  var m = new RegExp('\\n' + quoted + ' \\{').exec(css);
  if (!m) return '';
  var open = css.indexOf('{', m.index);
  var close = css.indexOf('}', open);
  return css.slice(open + 1, close);
}

console.log('Barre du bas et badge BPM :');

var narrow = mediaBlock('@media (max-width: 980px) {');
assert('bloc étroit trouvé', narrow.length > 0);
assert('la barre passe sur plusieurs lignes', /flex-wrap:\s*wrap/.test(narrow));
assert('aucun défilement horizontal imposé', /overflow-x:\s*(auto|scroll)/.test(narrow) === false);
assert('aucun min-width rigide sur le crossfader', /min-width:\s*\d{2,}px/.test(narrow) === false);

var bpm = rule('.dj-bpm');
assert('badge BPM autorisé à rétrécir', /flex:\s*0 1 auto/.test(bpm));
assert('badge BPM sans largeur plancher', /min-width:\s*0/.test(bpm));

var bpmValue = rule('.dj-bpm-value');
assert('valeur BPM bornée au cadre', /max-width:\s*100%/.test(bpmValue));
assert('valeur BPM sur une seule ligne', /white-space:\s*nowrap/.test(bpmValue));

assert('plus de suffixe « BPM » dans la valeur', /\+\s*' BPM'/.test(djControls) === false);
assert('le tiret ne remplace pas une valeur mesurée', /\/BPM\$\/\.test/.test(djControls) === false);

console.log('\nBarre et badge BPM : ' + passed + ' vérifications passées, ' + failed + ' échec(s).');
process.exit(failed === 0 ? 0 : 1);
