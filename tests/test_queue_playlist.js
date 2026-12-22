/* English summary: Verify persistent playlist ordering, mutations, and restart behavior. */
'use strict';
// File de lecture persistante : aucune limite de taille, ordre stable,
// retrait par index, survie au redémarrage.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createQueueStore } = require('../server/queue-store');
let pass = 0;
function ok(v, m) { if (!v) throw new Error(m); pass++; }

(async function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytwm-queue-'));
  const file = path.join(dir, 'queue.json');
  const store = createQueueStore({ file });

  ok(store.list().length === 0, 'file neuve vide');

  // 60 éléments : bien au-delà de l'ancienne limite de 20.
  const many = Array.from({ length: 60 }, (_, i) => ({ id: 'vid' + String(i).padStart(8, '0'), src: 'yt' }));
  const added = store.add(many);
  ok(added.added === 60, 'ajout de 60 sans limite');
  ok(added.count === 60, 'compte après ajout');
  ok(store.list().length === 60, 'liste complète');

  // Ordre et index = position affichée.
  const rows = store.list();
  ok(rows[0].id === 'vid00000000' && rows[0].index === 0, 'tête de liste');
  ok(rows[0].cueAt === 0, 'cue par défaut à zéro');
  ok(rows[59].id === 'vid00000059' && rows[59].index === 59, 'queue de liste');

  // Doublons refusés par défaut, acceptés sur demande.
  const dup = store.add([{ id: 'vid00000005', src: 'yt' }]);
  ok(dup.added === 0 && dup.skipped[0].reason === 'duplicate', 'doublon refusé');
  const dupAllowed = store.add([{ id: 'vid00000005', src: 'yt' }], { allowDuplicates: true });
  ok(dupAllowed.added === 1 && store.list().length === 61, 'doublon accepté sur demande');
  store.removeAt(60);

  // Retrait par index : les suivants remontent d'un cran.
  const removed = store.removeAt(0);
  ok(removed.removed.id === 'vid00000000', 'élément retiré');
  ok(removed.count === 59, 'compte après retrait');
  ok(store.list()[0].id === 'vid00000001', 'index recalculés après retrait');
  ok(store.find('vid00000000', 'yt') === -1, 'retiré introuvable');

  // Index hors bornes : 404, pas de plantage.
  let code = null;
  try { store.removeAt(999); } catch (e) { code = e.code || e.status; }
  ok(code === 'no-such-index', 'index hors bornes rejeté');

  // SoundCloud cohabite avec YouTube dans la même file, et le titre fourni
  // par le client à l'ajout est conservé (pas de cache disque côté serveur).
  store.add([{ id: '123456789', src: 'sc', title: 'Daft Punk — Around the World', uploader: 'Daft Punk', duration: 429, cueAt: 37, cueEndAt: 90 }]);
  const scRow = store.list().slice(-1)[0];
  ok(scRow.src === 'sc', 'entrée SoundCloud acceptée');
  ok(scRow.title === 'Daft Punk — Around the World', 'titre client conservé');
  ok(scRow.duration === 429, 'durée client conservée');
  ok(scRow.cueAt === 37, 'cue client conservé');
  ok(scRow.cueEndAt === 90, 'cue de fin conservé');

  // MP3 d'un dossier : identité = chemin relatif, provenance conservée, et la
  // ligne survit au redémarrage (sinon un `src` inconnu viderait la playlist).
  store.add([{ src: 'local', path: 'faso/MELKIOR...WEND SAN SAKE - Clip Officiel [q8-gsd3Eho8].mp3', size: 5123456, title: 'Intro', url: '' }]);
  const localRow = store.list().slice(-1)[0];
  ok(localRow.src === 'local', 'entrée locale acceptée');
  ok(localRow.id === 'faso/MELKIOR...WEND SAN SAKE - Clip Officiel [q8-gsd3Eho8].mp3', 'id local = chemin relatif');
  ok(localRow.path === 'faso/MELKIOR...WEND SAN SAKE - Clip Officiel [q8-gsd3Eho8].mp3', 'nom avec points consécutifs conservé');
  ok(localRow.size === 5123456, 'taille conservée');
  const oldLocalPath = localRow.path;
  const newLocalPath = 'faso/Africando-Gombo.mp3';
  const pathUpdate = store.renameLocalPath(oldLocalPath, newLocalPath, { title: 'Gombo', uploader: 'Africando', size: 6000000 });
  ok(pathUpdate.updated === 1, 'renommage du chemin local dans la playlist');
  ok(store.list()[60].path === newLocalPath && store.list()[60].id === newLocalPath, 'le chemin et l’identité sont mis à jour');
  ok(store.list()[60].title === 'Gombo' && store.list()[60].uploader === 'Africando', 'les métadonnées de la ligne sont rafraîchies');
  // Un chemin absolu ou remontant est refusé, sans casser la file.
  const badPath = store.add([{ src: 'local', path: 'Sub/../etc/passwd' }]);
  ok(badPath.added === 0 && badPath.skipped[0].reason === 'invalid', 'segment de remontée refusé');
  const appleDouble = store.add([{ src: 'local', path: '._02 KOFFI DANGER DE MORT.mp3' }]);
  ok(appleDouble.added === 0 && appleDouble.skipped[0].reason === 'invalid',
    'fichier AppleDouble (._morceau.mp3) refusé à l’import');
  const absPath = store.add([{ src: 'local', path: '/tmp/x.mp3' }]);
  ok(absPath.added === 0, 'chemin absolu refusé');
  const drivePath = store.add([{ src: 'local', path: 'C:/tmp/x.mp3' }]);
  ok(drivePath.added === 0, 'chemin avec lecteur Windows refusé');

  // Inclusion dans la lecture (case à cocher) : cochée par défaut, modifiable
  // par index, sans retirer la ligne ni décaler les suivantes.
  ok(store.list()[0].included === true, 'entrée cochée par défaut');
  ok(store.setIncluded(0, false).included === false && store.list()[0].included === false,
    'entrée décochée sans être retirée');
  ok(store.list().length === 61, 'la liste garde sa taille après décochage');
  ok(store.setIncluded(0, true).included === true, 'entrée recochée');
  ok(store.setIncluded(59, false).included === false, 'ligne SoundCloud décochée');
  let badIncluded = null;
  try { store.setIncluded(999, false); } catch (e) { badIncluded = e.code || e.status; }
  ok(badIncluded === 'no-such-index', 'inclusion hors bornes rejetée');

  // Persistance : le fichier survit et se relit à l'identique.
  await new Promise((r) => setTimeout(r, 120));
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok(Array.isArray(raw.entries) && raw.entries.length === 61, 'fichier écrit sur disque');
  const reloaded = createQueueStore({ file });
  ok(reloaded.list().length === 61, 'rechargement après redémarrage');
  ok(reloaded.list()[60].src === 'local', 'entrée locale rechargée');
  ok(reloaded.list()[60].path === newLocalPath, 'chemin local renommé rechargé');
  ok(reloaded.list()[60].size === 6000000, 'taille locale renommée rechargée');
  ok(reloaded.list()[59].src === 'sc', 'ordre conservé au rechargement');
  ok(reloaded.list()[59].cueAt === 37, 'cue conservé au rechargement');
  ok(reloaded.list()[59].cueEndAt === 90, 'cue de fin conservé au rechargement');
  ok(reloaded.list()[59].included === false, 'décochage conservé au rechargement');
  ok(reloaded.list()[58].included === true, 'les autres entrées restent cochées');

  // --- Bornes réécrites par le mix automatique (§28.12) -------------------
  ok(reloaded.list()[59].cueFit === false, 'cueFit absent d’un ancien fichier → faux');
  const cues = reloaded.setCues(59, { cueAt: 12.4, cueEndAt: 195, cueFit: true });
  ok(cues.cueAt === 12.4 && cues.cueEndAt === 195 && cues.cueFit === true, 'setCues renvoie les bornes écrites');
  ok(reloaded.list()[59].cueAt === 12.4 && reloaded.list()[59].cueFit === true, 'bornes relues en mémoire');
  ok(reloaded.list()[59].included === false, 'un changement de bornes ne touche pas l’inclusion');
  await new Promise((r) => setTimeout(r, 120));
  const afterCues = createQueueStore({ file });
  ok(afterCues.list()[59].cueEndAt === 195 && afterCues.list()[59].cueFit === true,
    'bornes ajustées conservées au redémarrage');
  let badCue = null;
  try { reloaded.setCues(59, { cueAt: 300, cueEndAt: 250 }); } catch (e) { badCue = e.code; }
  ok(badCue === 'invalid-cue', 'bornes incohérentes refusées');
  ok(reloaded.list()[59].cueAt === 12.4, 'refus sans aucune mutation');
  let badIndex = null;
  try { reloaded.setCues(999, { cueAt: 0 }); } catch (e) { badIndex = e.code; }
  ok(badIndex === 'no-such-index', 'index hors bornes rejeté');
  reloaded.setCues(59, { cueFit: false });
  ok(reloaded.list()[59].cueEndAt === 195 && reloaded.list()[59].cueFit === false,
    'mise à jour partielle : seule la clé fournie change');

  // Fichier AppleDouble déjà présent dans queue.json : la relecture l'écarte
  // (c'est le cas d'une playlist importée avant le filtre), index recalculés.
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [
    { id: '02 KOFFI DANGER DE MORT.mp3', src: 'local', path: '02 KOFFI DANGER DE MORT.mp3', addedAt: 1 },
    { id: '._02 KOFFI DANGER DE MORT.mp3', src: 'local', path: '._02 KOFFI DANGER DE MORT.mp3', addedAt: 2 },
    { id: 'Sub/._piste.mp3', src: 'local', path: 'Sub/._piste.mp3', addedAt: 3 },
    { id: 'Sub/piste.mp3', src: 'local', path: 'Sub/piste.mp3', addedAt: 4 },
  ] }));
  const pruned = createQueueStore({ file });
  ok(pruned.list().length === 2
    && pruned.list().map((e) => e.path).join('|') === '02 KOFFI DANGER DE MORT.mp3|Sub/piste.mp3',
    'relecture : entrées AppleDouble écartées (2 gardées sur 4)');
  ok(pruned.list()[1].index === 1, 'index recalculés après nettoyage des AppleDouble');
  ok(pruned.add([{ src: 'local', path: 'Sub/._reste.mp3' }]).added === 0,
    'un import AppleDouble reste refusé après relecture');

  // Vidage complet.
  const cleared = reloaded.clear();
  ok(cleared.count === 0 && reloaded.list().length === 0, 'file vidée');
  await new Promise((r) => setTimeout(r, 120)); // laisse l'écriture atomique finir
  let corruptOk = false;
  fs.writeFileSync(file, '{ pas du json');
  try {
    const broken = createQueueStore({ file });
    corruptOk = broken.list().length === 0;
  } catch (_) { corruptOk = false; }
  ok(corruptOk, 'fichier corrompu → file vide, pas d\'erreur');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`File de lecture : ${pass} assertions passées.`);
})().catch((e) => { console.error(e); process.exit(1); });
