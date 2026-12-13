/* English summary: Verify visualizer lifecycle, canvas drawing calls and frame throttling. */
'use strict';
// tests/test_visualizer.js — js/visualizer.js avec un canvas et un
// requestAnimationFrame factices. On vérifie le cycle de vie et les appels de
// dessin, jamais les pixels.

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass += 1; console.log('OK   : ' + label); return; }
  fail += 1;
  console.log('FAIL : ' + label);
}

// ===== rAF factice =====
let rafSeq = 1;
let queue = [];
const cancelled = [];
global.requestAnimationFrame = (fn) => { const id = rafSeq++; queue.push({ id: id, fn: fn }); return id; };
global.cancelAnimationFrame = (id) => { cancelled.push(id); queue = queue.filter((r) => r.id !== id); };

// Une frame = on prend la dernière demande programmée et on l'exécute.
function nextFrame(time) {
  const pending = queue[queue.length - 1];
  if (!pending) return false;
  queue = queue.filter((r) => r !== pending);
  pending.fn(time);
  return true;
}
function pendingCount() { return queue.length; }

global.window = { devicePixelRatio: 2 };

// ===== canvas factice =====
function makeCanvas(w, h) {
  const ctx = {
    ops: [],
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    clearRect(x, y, cw, ch) { this.ops.push(['clearRect', x, y, cw, ch]); },
    fillRect(x, y, cw, ch) { this.ops.push(['fillRect', x, y, cw, ch]); },
    beginPath() { this.ops.push(['beginPath']); },
    moveTo(x, y) { this.ops.push(['moveTo', x, y]); },
    lineTo(x, y) { this.ops.push(['lineTo', x, y]); },
    stroke() { this.ops.push(['stroke']); },
    setTransform(...args) { this.ops.push(['setTransform'].concat(args)); },
    count(kind) { return this.ops.filter((op) => op[0] === kind).length; },
  };
  return { clientWidth: w, clientHeight: h, width: 0, height: 0, getContext: () => ctx, _ctx: ctx };
}

// ===== analyseur factice =====
function makeAnalyser(fftSize, kickEnergy) {
  const binCount = fftSize / 2;
  return {
    fftSize: fftSize,
    frequencyBinCount: binCount,
    freqReads: 0,
    waveReads: 0,
    getByteFrequencyData(buf) {
      this.freqReads += 1;
      for (let i = 0; i < buf.length; i++) buf[i] = i < 8 ? kickEnergy : 0;
    },
    getByteTimeDomainData(buf) {
      this.waveReads += 1;
      for (let i = 0; i < buf.length; i++) buf[i] = i % 2 ? 200 : 56;
    },
  };
}

require(path.join(ROOT, 'js/visualizer.js'));
const V = global.window.Visualizer;

ok(typeof V.create === 'function' && !!V.PALETTES.a && !!V.PALETTES.b && !!V.PALETTES.master,
  'create exposé et trois palettes disponibles');

// ===== Spectre =====
const canvas = makeCanvas(300, 150);
const analyser = makeAnalyser(2048, 255);
const viz = V.create(canvas, analyser, {});
ok(viz._viz.mode === 'spectrum' && viz._viz.barCount === 48, 'valeurs par défaut : spectrum, 48 barres');
ok(viz._viz.palette === V.PALETTES.master, 'palette master par défaut');

viz.start();
ok(viz._viz.running === true && pendingCount() === 1, 'start programme une frame');
viz.start();
ok(pendingCount() === 1, 'start deux fois ne double pas la frame');

nextFrame(1000);
ok(canvas._ctx.count('clearRect') === 1, 'la frame efface le canvas');
ok(canvas._ctx.count('fillRect') === 48, '48 barres dessinées');
ok(canvas.width === 600 && canvas.height === 300, 'backing store au format DPR (300×2, 150×2)');
ok(canvas._ctx.count('setTransform') === 1, 'setTransform appliqué une fois après redimensionnement');
ok(analyser.freqReads === 1, 'getByteFrequencyData appelé une fois par rendu');

// Throttle ~30 FPS : une frame trop proche ne redessine pas.
nextFrame(1010);
ok(canvas._ctx.count('clearRect') === 1, 'frame à +10 ms ignorée (throttle)');
nextFrame(1040);
ok(canvas._ctx.count('clearRect') === 2, 'frame à +40 ms rendue');

// Le backing store ne bouge plus quand la taille n'a pas changé.
ok(canvas._ctx.count('setTransform') === 1, 'pas de setTransform inutile quand la taille est stable');

// ===== Waveform =====
analyser.wave = null;
viz.setMode('waveform');
viz.setMode('inconnu');
ok(viz._viz.mode === 'spectrum', 'setMode refuse un mode inconnu');
viz.setMode('waveform');
ok(viz._viz.mode === 'waveform', 'setMode(waveform) appliqué');
nextFrame(1100);
ok(analyser.waveReads === 1, 'getByteTimeDomainData appelé en mode waveform');
ok(canvas._ctx.count('stroke') === 1, 'la courbe est tracée');
ok(canvas._ctx.count('lineTo') > 0, 'la waveform utilise lineTo');
ok(canvas._ctx.strokeStyle === V.PALETTES.master[2], 'la waveform prend la dernière couleur de la palette');

// ===== Analyseur retiré puis rendu de nouveau =====
viz.setAnalyser(null);
ok(viz._viz.analyser === null && viz._viz.freq === null && viz._viz.wave === null,
  'setAnalyser(null) libère les buffers');
const drawsBefore = canvas._ctx.count('clearRect');
nextFrame(1200);
ok(canvas._ctx.count('clearRect') === drawsBefore, 'sans analyseur, aucune frame ne dessine');
ok(pendingCount() >= 1, 'la boucle continue de se programmer sans analyseur');
viz.setAnalyser(analyser);
nextFrame(1300);
ok(canvas._ctx.count('clearRect') === drawsBefore + 1, 'setAnalyser réactive le rendu');

// ===== Arrêt =====
viz.stop();
ok(viz._viz.running === false, 'stop coupe la boucle');
ok(cancelled.length >= 1, 'stop annule la frame en attente');
ok(pendingCount() === 0, 'plus aucune frame programmée après stop');
ok(canvas._ctx.count('clearRect') === drawsBefore + 2, 'stop efface le canvas');
viz.stop();
ok(true, 'stop deux fois ne lève rien');

// ===== Miroir et palette mono-couleur =====
const mirrorCanvas = makeCanvas(200, 100);
const mono = V.create(mirrorCanvas, makeAnalyser(512, 255), { mirror: true, palette: ['#3b82f6'], barCount: 8 });
mono.start();
nextFrame(1000);
ok(mirrorCanvas._ctx.count('fillRect') === 16, 'mode miroir : deux rectangles par barre');
ok(mirrorCanvas._ctx.fillStyle === '#3b82f6', 'palette d’une seule couleur utilisée telle quelle');
mono.stop();

// ===== Canvas absent =====
const headless = V.create(null, analyser, {});
headless.start();
ok(headless._viz.ctx === null && headless._viz.running === true, 'canvas absent : contexte null, boucle tolérée');
nextFrame(1000);
ok(true, 'une frame sans canvas ne lève rien');
headless.stop();
ok(true, 'stop sur un visualizer sans canvas ne lève rien');

// ===== startAll / stopAll / resizeAll / destroy =====
const c1 = makeCanvas(120, 60);
const c2 = makeCanvas(120, 60);
const v1 = V.create(c1, makeAnalyser(256, 128), {});
const v2 = V.create(c2, makeAnalyser(256, 128), {});
V.startAll();
ok(v1._viz.running === true && v2._viz.running === true, 'startAll démarre les instances');
V.stopAll();
ok(v1._viz.running === false && v2._viz.running === false, 'stopAll arrête les instances');

c1.width = 120;
c2.width = 120;
V.resizeAll();
ok(c1.width === 0 && c2.width === 0, 'resizeAll force le recalcul des backing stores');

v1.destroy();
ok(v1._viz.running === false && c1.width === 0, 'destroy arrête le visualizer');
V.startAll();
ok(v2._viz.running === true, 'startAll ignore une instance détruite');
V.stopAll();

console.log('\nVisualizer : ' + pass + ' vérifications passées, ' + fail + ' échec(s).');
if (fail) process.exit(1);
