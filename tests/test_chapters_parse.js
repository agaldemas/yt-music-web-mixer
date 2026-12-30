// English summary: Verify compilation chapter parsing (yt-dlp chapters, description timestamps).
// tests/test_chapters_parse.js — Structure d'une compilation (server/youtube-chapters.js).
//
// La description de référence est celle de la vidéo t5-sSL5XBiU (CULTURE,
// compilation roots reggae) : 20 lignes « NN Titre 0:00 », ordre titre puis
// horodatage, durées de compilation réelles.
'use strict';

const path = require('path');
const {
  parseDescriptionChapters,
  buildTracksFromYtdlp,
  stampToSeconds,
  stripTimestampPrefix,
  splitNumbering,
  splitArtist,
} = require(path.resolve(__dirname, '..', 'server', 'youtube-chapters'));

let failures = 0;
function ok(cond, label) {
  if (cond) { console.log('OK   : ' + label); return; }
  failures += 1;
  console.log('FAIL : ' + label);
}

const DESCRIPTION = [
  'Jamaican band CULTURE have been my favourite roots reggae band for decades and so I thought I\'d put up a compilation of my personal favs...',
  '',
  '01 Love Shine Bright 0:00',
  '02 Mind Who You Beg For Help 04:02',
  '03 Calling Rasta For I (at Joe Gibbs box version) 09:08',
  '04 Tell Me Where You Get It 11:35',
  '05 See Them A Come 15:45',
  '06 Zion Gate 19:08',
  '07 Behold 22:46',
  '08 Natty Dread Now Run 27:24',
  '09 Get Ready To Ride The Lion To Zion 31:15',
  '10 Holy Mount Zion 34:41',
  '11 Cumbolo 38:21',
  '12 Dog A Go Nyam Dog 42:22',
  '13 Vacancy 46:47',
  '14 They Never Love In This Time 50:33',
  '15 Black Rose 55:14',
  '16 Iron Sharpening Iron 59:04',
  '17 Payday 01:02:58',
  '18 Too Long In Slavery 01:07:16',
  '19 The International Herb 01:10:50',
  '20 Down In Jamaica 01:14:10',
  '',
  'https://en.wikipedia.org/wiki/Culture_(band)',
  '',
  'I do not own the music. All rights go to their respective owners. If any party involved with the bands/artists has any problems with this upload please send me a message and I shall delete this...',
].join('\n');

const DURATION = 4699;

// --- Temps -------------------------------------------------------------
ok(stampToSeconds('19:08') === 1148, 'stampToSeconds : 19:08 = 1148 s');
ok(stampToSeconds('1:02:58') === 3778, 'stampToSeconds : 1:02:58 = 3778 s');
ok(stampToSeconds('12') === null, 'stampToSeconds : un nombre nu n\'est pas un temps');
ok(stampToSeconds('1:2') === null, 'stampToSeconds : les secondes sur deux chiffres sont exigées');

// --- Préfixe d'horodatage recopié par yt-dlp dans un titre de chapitre ---
ok(stripTimestampPrefix('[45:14-49:37] Wicked Squad - No Police') === 'Wicked Squad - No Police',
  'préfixe « [45:14-49:37] » retiré');
ok(stripTimestampPrefix('49:37] Wicked Squad - No Police') === 'Wicked Squad - No Police',
  'crochet coupé « 49:37] » retiré');
ok(stripTimestampPrefix('01 Love Shine Bright') === '01 Love Shine Bright', 'une numérotation simple reste intacte');
ok(stripTimestampPrefix('Vandal - Fatty Fatty') === 'Vandal - Fatty Fatty', 'un libellé sans préfixe reste intact');

// --- Numérotation et artiste -------------------------------------------
const numbered = splitNumbering('17 Payday');
ok(numbered.index === 17 && numbered.label === 'Payday', 'splitNumbering : « 17 Payday » → index 17 + libellé');
const dotted = splitNumbering('(3) Zion Gate');
ok(dotted.index === 3 && dotted.label === 'Zion Gate', 'splitNumbering : « (3) Zion Gate »');
const plain = splitNumbering('Down In Jamaica');
ok(plain.index === 0 && plain.label === 'Down In Jamaica', 'splitNumbering : sans numéro, index 0');

const withArtist = splitArtist('Culture - Zion Gate');
ok(withArtist.artist === 'Culture' && withArtist.title === 'Zion Gate', 'splitArtist : « Culture - Zion Gate »');
const colonArtist = splitArtist('Culture: Zion Gate');
ok(colonArtist.artist === 'Culture' && colonArtist.title === 'Zion Gate', 'splitArtist : séparateur deux-points');
const noArtist = splitArtist('Get Ready To Ride The Lion To Zion');
ok(noArtist.artist === '' && noArtist.title === 'Get Ready To Ride The Lion To Zion', 'splitArtist : jamais d\'artiste inventé');

// --- Description réelle ------------------------------------------------
const parsed = parseDescriptionChapters(DESCRIPTION, DURATION);
ok(parsed.tracks.length === 20, 'description réelle : 20 pistes (' + parsed.tracks.length + ')');
ok(parsed.warnings.length === 0, 'description réelle : aucune alerte (' + JSON.stringify(parsed.warnings) + ')');
ok(parsed.tracks[0].start === 0 && parsed.tracks[0].end === 242, 'piste 1 : 0 → 242');
ok(parsed.tracks[0].title === 'Love Shine Bright', 'piste 1 : titre sans numérotation');
ok(parsed.tracks[0].index === 1, 'piste 1 : index interne 1');
ok(parsed.tracks[5].title === 'Zion Gate' && parsed.tracks[5].start === 1148, 'piste 6 : Zion Gate à 19:08');
ok(parsed.tracks[16].start === 3778, 'piste 17 : Payday à 1:02:58 (3778 s)');
ok(parsed.tracks[19].end === DURATION, 'dernière piste : fin = durée de la vidéo');
ok(parsed.tracks[19].dur === DURATION - 4450, 'dernière piste : durée = fin − début');
ok(parsed.tracks.every((track, i, all) => i === 0 || track.start === all[i - 1].end), 'les bornes s\'enchaînent sans trou');

// --- Ordre inverse (temps puis titre) ----------------------------------
const inverse = parseDescriptionChapters([
  '0:00 Intro',
  '1:30 Deuxième piste',
  '2:45 Troisième piste',
].join('\n'), 300);
ok(inverse.tracks.length === 3, 'ordre « 0:00 Titre » : 3 pistes');
ok(inverse.tracks[1].title === 'Deuxième piste' && inverse.tracks[1].start === 90, 'ordre « 0:00 Titre » : titre et borne');

// --- Garde-fous --------------------------------------------------------
const twoLines = parseDescriptionChapters('0:00 Alpha\n5:00 Beta', 600);
ok(twoLines.tracks.length === 0, 'moins de trois horodatages : aucune structure');
ok(twoLines.warnings.indexOf('too-few') !== -1, 'moins de trois horodatages : alerte too-few');

const prose = parseDescriptionChapters(
  'Il parle de 3:21 dans la vidéo.\nAucun autre horodatage ici.\nMerci et bonne écoute.', 600);
ok(prose.tracks.length === 0, 'un horodatage isolé dans de la prose ne crée pas de piste');

const backwards = parseDescriptionChapters('0:00 Alpha\n1:00 Beta\n0:30 Gamma\n2:00 Delta', 600);
ok(backwards.tracks.length === 3, 'horodatage non croissant : la ligne fautive est jetée');
ok(backwards.warnings.indexOf('not-monotonic') !== -1, 'horodatage non croissant : alerte not-monotonic');
ok(backwards.tracks.map((t) => t.title).join('|') === 'Alpha|Beta|Delta', 'ordre conservé après rejet');

const beyond = parseDescriptionChapters('0:00 Alpha\n1:00 Beta\n9:00 Gamma\n2:00 Delta', 300);
ok(beyond.tracks.every((t) => t.start <= 300), 'un horodatage au-delà de la durée est écarté');
ok(beyond.warnings.indexOf('stamp-beyond-duration') !== -1, 'horodatage hors durée : alerte');

const empty = parseDescriptionChapters('', 0);
ok(empty.tracks.length === 0 && empty.warnings.length === 0, 'description vide : rien, sans bruit');

// --- Tracklist en crochets (forme « [00:00-05:10] Artiste - Titre ») ----
const VANDAL = [
  '***Free DOWNLOAD*** https://soundcloud.com/si-vandal-kaotik/vandal-ragga-hardtek-2011',
  '***TRACKLIST*** ',
  '[00:00-05:10] Vandal - Fatty Fatty   ',
  '[05:10-08:40] Vandal - Mr Politician',
  '[08:40-11:15] The DSC - Haffi Get Gal ',
  '[45:14-49:37] Wicked Squad - No Police Kaotik Remix',
].join('\n');
const brackets = parseDescriptionChapters(VANDAL, 2977);
ok(brackets.tracks.length === 4, 'crochets : 4 pistes (' + brackets.tracks.length + ')');
ok(brackets.tracks[0].start === 0 && brackets.tracks[0].end === 310, 'crochets : borne de fin explicite respectée');
ok(brackets.tracks[0].artist === 'Vandal' && brackets.tracks[0].title === 'Fatty Fatty', 'crochets : artiste et titre séparés');
ok(brackets.tracks[2].artist === 'The DSC' && brackets.tracks[2].title === 'Haffi Get Gal', 'crochets : artiste en deux mots');
ok(brackets.tracks[3].start === 2714 && brackets.tracks[3].end === 2977, 'crochets : dernières bornes');
// Description compactée sur une seule ligne par certains outils.
const compacted = parseDescriptionChapters(VANDAL.replace(/\n/g, ' '), 2977);
ok(compacted.tracks.length === 4, 'crochets sur une seule ligne : 4 pistes (' + compacted.tracks.length + ')');
ok(compacted.tracks[1].title === 'Mr Politician', 'crochets sur une seule ligne : libellé borné par le crochet suivant');
// Un crochet sans libellé ne crée pas de piste fantôme.
const withEmpty = parseDescriptionChapters('[00:00-01:00] Alpha\n[01:00-02:00]\n[02:00-03:00] Beta\n[03:00-04:00] Gamma', 300);
ok(withEmpty.tracks.length === 3, 'crochet vide ignoré (' + withEmpty.tracks.length + ')');

// --- Chapitres YouTube -------------------------------------------------
const fromYtdlp = buildTracksFromYtdlp([
  { start_time: 0, end_time: 242, title: '01 Love Shine Bright' },
  { start_time: 242, end_time: 548, title: '02 Mind Who You Beg For Help' },
  { start_time: 548, end_time: 695, title: '03 Calling Rasta For I (at Joe Gibbs box version)' },
], DURATION);
ok(fromYtdlp.tracks.length === 3, 'yt-dlp : 3 pistes');
ok(fromYtdlp.tracks[0].title === 'Love Shine Bright' && fromYtdlp.tracks[0].index === 1, 'yt-dlp : numérotation retirée, index gardé');
ok(fromYtdlp.tracks[2].start === 548 && fromYtdlp.tracks[2].end === 695, 'yt-dlp : bornes conservées');

const emptyYtdlp = buildTracksFromYtdlp([{ start_time: 0, end_time: 30, title: 'Intro' }], DURATION);
ok(emptyYtdlp.tracks.length === 1, 'yt-dlp : un seul chapitre reste une piste (la route ne l\'affiche pas)');

const badYtdlp = buildTracksFromYtdlp([
  { start_time: 100, end_time: 200, title: 'Beta' },
  { start_time: 100, end_time: 300, title: 'Doublon' },
  { start_time: 300, end_time: 250, title: 'Fin avant début' },
], DURATION);
ok(badYtdlp.tracks.length === 1 && badYtdlp.tracks[0].title === 'Beta', 'yt-dlp : bornes incohérentes jetées');

console.log(failures ? '\n' + failures + ' échec(s).' : '\nTous les contrôles de chapitres sont passés.');
process.exit(failures ? 1 : 0);
