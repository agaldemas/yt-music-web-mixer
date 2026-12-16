/* English summary: Draw SVG waveforms for sequencer samples and DJ transports. */
// Tracé SVG partagé par la piste audio du séquenceur et les transports DJ.
(function () {
  'use strict';

  const BARS = 600;

  /** Trace une série de pics (0..1) dans le path SVG du transport. */
  function renderPeaks(path, peaks, { halfHeight = 50 } = {}) {
    if (!path) return;
    if (!peaks || !peaks.length) {
      path.removeAttribute('d');
      return;
    }
    const count = Math.min(peaks.length, BARS);
    let maxPeak = 0;
    for (let bar = 0; bar < count; bar++) {
      if (peaks[bar] > maxPeak) maxPeak = peaks[bar];
    }
    if (!maxPeak) maxPeak = 1;
    let d = '';
    for (let bar = 0; bar < count; bar++) {
      const x = ((bar + 0.5) * BARS / count).toFixed(2);
      const height = Math.max(0.6, (peaks[bar] / maxPeak) * halfHeight);
      d += 'M' + x + ' ' + (50 - height).toFixed(2) + 'V' + (50 + height).toFixed(2);
    }
    path.setAttribute('d', d);
  }

  /** Trace un AudioBuffer décodé (chemin historique, séquenceur). */
  function render(path, buffer, { halfHeight = 50 } = {}) {
    if (!path) return;
    if (!buffer || !buffer.length) {
      path.removeAttribute('d');
      return;
    }
    const count = Math.min(buffer.length, BARS);
    const peaks = new Float32Array(count);
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const samples = buffer.getChannelData(channel);
      for (let bar = 0, from = 0; bar < count; bar++) {
        const to = Math.floor((bar + 1) * samples.length / count);
        let peak = peaks[bar];
        for (let i = from; i < to; i++) peak = Math.max(peak, Math.abs(samples[i]));
        peaks[bar] = peak;
        from = to;
      }
    }
    renderPeaks(path, peaks, { halfHeight });
  }

  window.TrackWaveform = {
    BARS: BARS,
    render: render,
    renderPeaks: renderPeaks,
  };
})();
