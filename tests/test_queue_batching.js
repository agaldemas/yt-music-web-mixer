/* English summary: Verify playlist writes are batched into a single atomic write per burst. */
'use strict';
// Écritures groupées de la playlist : une rafale de mutations produit UNE
// écriture complète, et l'état final est bien celui du disque.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createQueueStore } = require('../server/queue-store');

let pass = 0;
function ok(v, m) { if (!v) throw new Error(m); pass++; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-queue-batch-'));
  const file = path.join(dir, 'queue.json');
  const store = createQueueStore({ file });

  // 200 lignes, puis 200 mutations d'affilée (cas du mix qui ajuste les
  // bornes ligne après ligne).
  store.add(Array.from({ length: 200 }, (_, i) => ({ id: 'vid' + String(i).padStart(8, '0'), src: 'yt' })));
  await store.flush();

  const realWrite = fs.promises.writeFile;
  let writes = 0;
  fs.promises.writeFile = function () { writes += 1; return realWrite.apply(fs.promises, arguments); };
  try {
    for (let i = 0; i < 200; i += 1) store.setCues(i, { cueAt: 1.5 + i, cueEndAt: 120 + i, cueFit: true });
    ok(store.list()[199].cueAt === 200.5, 'mutations visibles en mémoire avant écriture');
    await sleep(150); // > délai de regroupement (50 ms)
    ok(writes === 1, 'une seule écriture pour 200 mutations (reçu ' + writes + ')');
  } finally {
    fs.promises.writeFile = realWrite;
  }

  // Le disque porte bien le dernier état, pas un état intermédiaire.
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok(raw.entries.length === 200 && raw.entries[199].cueAt === 200.5 && raw.entries[0].cueAt === 1.5,
    'le fichier reflète le dernier état de la rafale');

  // flush() explicite : écrit sans attendre le délai.
  store.setIncluded(0, false);
  await store.flush();
  const afterFlush = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok(afterFlush.entries[0].included === false, 'flush() force l’écriture immédiate');

  // Deux mutations pendant l'écriture en cours ne la perdent pas.
  store.setIncluded(1, false);
  await store.flush();
  store.setIncluded(2, false); // pendant/poste écriture
  await store.flush();
  const last = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok(last.entries[1].included === false && last.entries[2].included === false,
    'une mutation postée après un flush est quand même écrite');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`Playlist — écritures groupées : ${pass} assertions passées.`);
})().catch((e) => { console.error(e); process.exit(1); });
