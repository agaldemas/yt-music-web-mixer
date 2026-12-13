#!/usr/bin/env node
'use strict';

// Line-coverage report built from native V8 coverage dumps.
//
// This file is a tool, not a test: it must never be added to tests/run-all.js.
//
// Two rules learned while measuring this repo:
//   1. V8 offsets are UTF-16 code-unit indices, never byte offsets. Comparing a script length
//      against fs.statSync().size silently drops every file with accents (js/search.js is 63 077
//      characters for 63 573 bytes).
//   2. Ranges are nested: the whole-script range carries count 1, inner unexecuted blocks carry
//      count 0. Ranges must be painted outer-first so the innermost one wins, otherwise every file
//      that was merely loaded reports ~98 %.
//
// Node modules and <script> tags arrive with a file:// URL. Frontend modules executed by
// jsdom (win.eval) arrive as `evalmachine.<anonymous>` and are re-attributed to the unique repo
// file with the same character length. Unattributable scripts are counted and printed, never
// silently ignored.
//
// Usage:
//   node tests/coverage.js --run            # run the suite with coverage, then report
//   node tests/coverage.js                  # report an existing dump directory
//   node tests/coverage.js --min=60         # same, exit 1 when the total is under 60 %
//   node tests/coverage.js --dir=/tmp/cov   # read another dump directory

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_DIRS = ['js', 'js/vendor', 'server', 'server/routes'];
const DUMP_DIR_NAME = '.cov';

function parseArgs(argv) {
  const options = { run: false, dir: path.join(ROOT, DUMP_DIR_NAME), min: null };
  for (const arg of argv) {
    if (arg === '--run') options.run = true;
    else if (arg.startsWith('--min=')) options.min = Number(arg.slice('--min='.length));
    else if (arg.startsWith('--dir=')) options.dir = path.resolve(arg.slice('--dir='.length));
    else {
      console.error(`Option inconnue : ${arg}`);
      console.error('Usage : node tests/coverage.js [--run] [--min=<pourcentage>] [--dir=<répertoire>]');
      process.exit(2);
    }
  }
  if (options.min !== null && !Number.isFinite(options.min)) {
    console.error('--min attend un pourcentage, par exemple --min=60');
    process.exit(2);
  }
  return options;
}

// Read every application source file once; character length is the attribution key.
function collectSources() {
  const sources = new Map();
  for (const dir of SOURCE_DIRS) {
    const absolute = path.join(ROOT, dir);
    if (!fs.existsSync(absolute)) continue;
    for (const name of fs.readdirSync(absolute).sort()) {
      if (!name.endsWith('.js')) continue;
      const file = path.join(absolute, name);
      if (!fs.statSync(file).isFile()) continue;
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      sources.set(rel, fs.readFileSync(file, 'utf8'));
    }
  }
  return sources;
}

function lineStartOffsets(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

// One Uint8Array per file: 1 = executed, 0 = not executed.
// Inside a single entry, ranges are nested: the innermost one wins, so they are painted outer-first
// into a scratch buffer. Across entries the result is OR-ed: the same script can be loaded by
// several processes, and a second load must never erase coverage measured by the first.
function paint(counts, rel, sources, entry) {
  const text = sources.get(rel);
  if (text === undefined) return;
  const length = text.length;
  let marks = counts.get(rel);
  if (!marks || marks.length < length) {
    marks = new Uint8Array(length);
    counts.set(rel, marks);
  }

  const ranges = [];
  for (const fn of entry.functions || []) {
    for (const range of fn.ranges || []) ranges.push(range);
  }
  // Outer ranges first so a nested range overwrites its parent.
  ranges.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);

  const scratch = new Uint8Array(length);
  for (const range of ranges) {
    const start = Math.max(0, range.startOffset || 0);
    const end = Math.min(length, range.endOffset || 0);
    if (end <= start) continue;
    scratch.fill(range.count > 0 ? 1 : 0, start, end);
  }
  for (let i = 0; i < length; i += 1) {
    if (scratch[i] && !marks[i]) marks[i] = 1;
  }
}

function scriptLength(entry) {
  let length = 0;
  for (const fn of entry.functions || []) {
    for (const range of fn.ranges || []) {
      if ((range.endOffset || 0) > length) length = range.endOffset;
    }
  }
  return length;
}

function toRepoRelative(url, sources) {
  if (!url.startsWith('file://')) return null;
  let file = url.slice('file://'.length);
  try {
    file = decodeURIComponent(file);
  } catch (err) {
    /* keep the raw path when it is not percent-encoded */
  }
  if (!file.startsWith(`${ROOT}${path.sep}`)) return null;
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  return sources.has(rel) ? rel : null;
}

function isFrontendScript(url) {
  // jsdom evaluates frontend modules through window.eval: the script has no file:// URL.
  return url === '' || url === 'evalmachine.<anonymous>' || url.startsWith('evalmachine.');
}

function aggregate(dir, sources) {
  const byLength = new Map();
  for (const [rel, text] of sources) {
    if (!byLength.has(text.length)) byLength.set(text.length, []);
    byLength.get(text.length).push(rel);
  }

  const dumps = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      dumps.push(data.result || []);
    } catch (err) {
      /* a truncated dump is skipped, the other processes still count */
    }
  }

  // Pass 1: every file identified by its own file:// URL. Those never need the length heuristic,
  // which could otherwise attach an unrelated jsdom script of the same character length.
  const identified = new Set();
  for (const entries of dumps) {
    for (const entry of entries) {
      const rel = toRepoRelative(entry.url || '', sources);
      if (rel) identified.add(rel);
    }
  }

  // Pass 2: paint. file:// entries always win; a jsdom script is attached by unique character
  // length only when its file has no file:// entry of its own.
  const counts = new Map();
  const measured = new Map();
  let unattributed = 0;
  let unattributedLines = 0;
  for (const entries of dumps) {
    for (const entry of entries) {
      const url = entry.url || '';
      const rel = toRepoRelative(url, sources);
      if (rel) {
        paint(counts, rel, sources, entry);
        measured.set(rel, Math.max(measured.get(rel) || 0, scriptLength(entry)));
        continue;
      }
      const length = scriptLength(entry);
      const candidates = byLength.get(length) || [];
      if (candidates.length === 1 && !identified.has(candidates[0])) {
        paint(counts, candidates[0], sources, entry);
        measured.set(candidates[0], Math.max(measured.get(candidates[0]) || 0, length));
      } else if (isFrontendScript(url) && length > 512) {
        unattributed += 1;
        unattributedLines += length;
      }
    }
  }

  return { counts, measured, dumps: dumps.length, unattributed, unattributedLines };
}

// A source edited after the dumps were written shifts every offset: its row would be fiction.
// Such files are reported separately instead of being mixed into the total.
function buildRows(counts, sources, measured) {
  const rows = [];
  const stale = [];
  for (const [rel, marks] of counts) {
    const text = sources.get(rel);
    const startLength = measured.get(rel) || 0;
    if (startLength !== text.length) {
      stale.push(rel);
      continue;
    }
    const starts = lineStartOffsets(text);
    let covered = 0;
    let total = 0;
    for (let i = 0; i < starts.length; i += 1) {
      const start = starts[i];
      const end = i + 1 < starts.length ? starts[i + 1] : text.length;
      if (!text.slice(start, end).trim()) continue;
      total += 1;
      let hit = false;
      for (let j = start; j < Math.min(end, marks.length); j += 1) {
        if (marks[j]) {
          hit = true;
          break;
        }
      }
      if (hit) covered += 1;
    }
    if (!total) continue;
    rows.push({ rel, covered, total, percent: (100 * covered) / total });
  }
  rows.sort((a, b) => a.percent - b.percent || a.rel.localeCompare(b.rel));
  return { rows, stale };
}

function report(dir, sources, options) {
  if (!fs.existsSync(dir)) {
    console.error(`Aucune donnée de couverture dans ${dir}.`);
    console.error('Lancer : npm run cov');
    process.exit(1);
  }
  const { counts, measured, dumps, unattributed, unattributedLines } = aggregate(dir, sources);
  const { rows, stale } = buildRows(counts, sources, measured);
  if (!rows.length) {
    console.error(`Aucun fichier du projet trouvé dans ${dir} (${dumps} dumps lus).`);
    console.error('Lancer : npm run cov');
    process.exit(1);
  }

  const width = Math.max(...rows.map((row) => row.rel.length), 'fichier'.length);
  console.log(`${'fichier'.padEnd(width)}   lignes couples        %`);
  for (const row of rows) {
    const lineLabel = `${row.covered}/${row.total}`.padStart(13);
    console.log(`${row.rel.padEnd(width)} ${lineLabel} ${row.percent.toFixed(1).padStart(8)}`);
  }

  const covered = rows.reduce((sum, row) => sum + row.covered, 0);
  const total = rows.reduce((sum, row) => sum + row.total, 0);
  const percent = (100 * covered) / total;
  console.log('');
  console.log(`TOTAL ${covered}/${total} = ${percent.toFixed(1)} % (${rows.length} fichiers, ${dumps} dumps)`);
  if (stale.length) {
    console.log(
      `${stale.length} fichiers modifiés depuis la mesure, exclus du total (relancer npm run cov) : ` +
        stale.join(', ')
    );
  }
  if (unattributed) {
    console.log(
      `${unattributed} scripts non attribués (${unattributedLines} caractères) : ` +
        'scripts évalués hors file:// dont la longueur ne désigne aucun fichier du projet.'
    );
  }

  if (options.min !== null && percent < options.min) {
    console.error(`\nCouverture ${percent.toFixed(1)} % sous le plancher de ${options.min} %.`);
    process.exit(1);
  }
}

function runSuite(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  const result = spawnSync(process.execPath, [path.join(__dirname, 'run-all.js')], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, NODE_V8_COVERAGE: dir },
  });
  if (result.status !== 0) {
    console.error('\nLes tests ont échoué : pas de rapport de couverture.');
    process.exit(result.status || 1);
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const sources = collectSources();
  if (!sources.size) {
    console.error('Aucun fichier source trouvé dans js/ et server/.');
    process.exit(1);
  }
  if (options.run) runSuite(options.dir);
  report(options.dir, sources, options);
}

main();
