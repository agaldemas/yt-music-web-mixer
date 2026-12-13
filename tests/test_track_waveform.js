/* English summary: Verify SVG waveform path generation for DJ transports and sequencer samples. */
'use strict';
// tests/test_track_waveform.js — js/track-waveform.js sur des buffers factices.

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}

function makePath() {
  return {
    attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    removeAttribute(name) { delete this.attrs[name]; },
  };
}

// Buffer factice façon AudioBuffer : numberOfChannels + getChannelData.
function makeBuffer(channelCount, frames) {
  const data = Array.from({ length: channelCount }, () => new Float32Array(frames));
  return {
    numberOfChannels: channelCount,
    length: frames,
    getChannelData: (i) => data[i],
    _data: data,
  };
}

global.window = {};
require(path.join(ROOT, 'js/track-waveform.js'));
const W = global.window.TrackWaveform;

ok(typeof W.render === 'function', 'render exposé sur window.TrackWaveform');

// ===== Cas vides =====
const emptyPath = makePath();
emptyPath.attrs.d = 'M0 0';
W.render(emptyPath, null);
ok(emptyPath.attrs.d === undefined, 'buffer absent → attribut d retiré');
const zeroLen = makeBuffer(1, 0);
W.render(emptyPath, zeroLen);
ok(emptyPath.attrs.d === undefined, 'buffer de longueur nulle → attribut d retiré');

// ===== Deux barres, pics connus =====
const buf = makeBuffer(1, 2);
buf._data[0].set([0.25, 1]);   // barre 0 = 0.25, barre 1 = 1
const p = makePath();
W.render(p, buf);
const commands = p.attrs.d.split('M').filter(Boolean);
ok(commands.length === 2, 'deux barres → deux commandes M (' + commands.length + ')');
// Barre 0 : x = (0+0.5)*600/2 = 150, hauteur = 0.25*50 = 12.5 → 50±12.5
ok(commands[0].startsWith('150.00 37.50V62.50'), 'barre faible : hauteur proportionnelle au pic (' + commands[0] + ')');
// Barre 1 : x = 450, hauteur = 50 → 0..100
ok(commands[1].startsWith('450.00 0.00V100.00'), 'barre pleine : hauteur = halfHeight (' + commands[1] + ')');
ok(p.attrs.d.length > 0 && p.attrs.d.indexOf('M') === 0, 'le tracé commence par un M');

// ===== halfHeight personnalisé =====
const p2 = makePath();
W.render(p2, buf, { halfHeight: 10 });
ok(p2.attrs.d.indexOf('V60.00') !== -1, 'halfHeight=10 réduit l’amplitude (V60.00)');

// ===== Signal entièrement nul =====
const silent = makeBuffer(1, 3);
const p3 = makePath();
W.render(p3, silent);
ok(p3.attrs.d.indexOf('V50.60') !== -1 && p3.attrs.d.indexOf('49.40') !== -1,
  'signal nul → hauteur plancher de 0,6 px');

// ===== Stéréo : les maxima des canaux sont fusionnés =====
const stereo = makeBuffer(2, 2);
stereo._data[0].set([0.1, 0.2]);
stereo._data[1].set([0.9, 0.2]);
const p4 = makePath();
W.render(p4, stereo);
const cmds4 = p4.attrs.d.split('M').filter(Boolean);
ok(cmds4[0].startsWith('150.00 0.00V100.00'), 'stéréo : le canal le plus fort gagne (' + cmds4[0] + ')');
ok(cmds4[1].startsWith('450.00 38.89V61.11'), 'stéréo : la barre faible est normalisée au pic max (' + cmds4[1] + ')');

// ===== Borne à 600 barres =====
const big = makeBuffer(1, 1200);
big._data[0].fill(0.5);
const p5 = makePath();
W.render(p5, big);
ok(p5.attrs.d.split('M').filter(Boolean).length === 600, 'le tracé est borné à 600 barres');

// ===== getChannelData appelé une fois par canal =====
let reads = 0;
const counted = makeBuffer(2, 2);
counted.getChannelData = function (i) { reads += 1; return this._data[i]; };
W.render(makePath(), counted);
ok(reads === 2, 'un getChannelData par canal');

console.log('\nTrack waveform : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
if (fail) process.exit(1);
