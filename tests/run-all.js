#!/usr/bin/env node
/* English summary: Run the registered test suites and report their aggregate status. */
'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const TESTS = [
  'test_id3.js',
  'test_id3_write.js',
  'test_id3_write_browser.js',
  'test_task_queue.js',
  'test_piped_streams.js',
  'test_youtube.js',
  'test_soundcloud_player.js',
  'test_soundcloud_modes.js',
  'test_audio_engine.js',
  'test_audio_engine_voice.js',
  'test_audio_player.js',
  'test_mixer.js',
  'test_mobile_debug_log.js',
  'test_mobile_keepalive.js',
  'test_mobile_command_poll.js',
  'test_media_buttons.js',
  'test_server.js',
  'test_i18n.js',
  'test_soundcloud_server.js',
  'test_description_prefetch.js',
  'test_scratch_slice.js',
  'test_scratch_window.js',
  'test_peaks_progressive.js',
  'test_local_scratch_e2e.js',
  'test_factory_presets.js',
  'test_sequencer_sample_track.js',
  'test_search_panel.js',
  'test_voice_search.js',
  'test_app_boot.js',
  'test_now_playing.js',
  'test_local_save.js',
  'test_loop_export.js',
  'test_messages.js',
  'test_queue_playlist.js',
  'test_queue_batching.js',
  'test_queue_chunk.js',
  'test_queue_routes.js',
  'test_queue_rename.js',
  'test_queue_panel.js',
  'test_chapters_parse.js',
  'test_chapters_route.js',
  'test_queue_chapters.js',
  'test_queue_chapters_panel.js',
  'test_deck_runtime.js',
  'test_resume_position.js',
  'test_mobile_queue_play.js',
  'test_chapters_info_sheet.js',
  'test_chapter_play_seek.js',
  'test_id3_chapters.js',
  'test_settings_modal.js',
  'test_about.js',
  'test_playlist_covers.js',
  'test_audio_info.js',
  'test_queue_row_play.js',
  'test_folder_library.js',
  'test_library.js',
  'test_playlist_mix.js',
  'test_bpm_detector.js',
  'test_mixer_bar_layout.js',
  'test_local_api.js',
  'test_queue_api.js',
  'test_music_recognition.js',
  'test_identify_routes.js',
  'test_identify_samples.js',
  'test_identify_song.js',
  'test_shazam_local.js',
  'test_music_library.js',
  'test_library_samples.js',
  'test_deck_messages.js',
  'test_visualizer.js',
  'test_scratch.js',
  'test_extract.js',
  'test_local_load.js',
  'test_track_waveform.js',
  'test_track_silence.js',
  // Scénario navigateur (phase 0 de optimize-playlist.md) : six invariants de
  // la playlist dans un vrai Chrome, `SKIP:` sans navigateur. Lent (~15 s).
  'scenario-playlist.js',
];
let failed = 0;
for (const file of TESTS) {
  console.log(`\n=== ${file} ===`);
  const result = spawnSync(process.execPath, [path.join(__dirname, file)], { cwd: ROOT, stdio: 'inherit' });
  if (result.status !== 0) failed += 1;
}
console.log(`\n${failed ? '❌' : '✅'} ${TESTS.length - failed}/${TESTS.length} fichiers de tests passés.`);
process.exit(failed ? 1 : 0);
