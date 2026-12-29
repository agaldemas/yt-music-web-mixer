import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  NativeModules,
  PermissionsAndroid,
  Platform,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import type {
  WebViewErrorEvent,
  WebViewHttpErrorEvent,
  WebViewMessageEvent,
} from 'react-native-webview/lib/WebViewTypes';

/** Loopback origin served by the embedded Kotlin server (see LocalServer.kt).
 *  Must be `localhost`: YouTube's iframe player rejects numeric loopback origins
 *  (error 150 "embedding disabled") but accepts this hostname. */
const LOCAL_ORIGIN = 'http://localhost:18734';
const START_URL = `${LOCAL_ORIGIN}/index.html`;

/** The subset of the WebView instance this screen drives. */
type WebViewHandle = {
  injectJavaScript: (code: string) => void;
};

/** Native side of background playback (PlaybackModule.kt). */
type PlaybackHandle = {
  start: (title: string) => void;
  pause: (title: string, detail?: string) => void;
  stop: () => void;
};
/**
 * Resolved on use, not at import time: the module only exists once the native
 * side is registered, and unit tests inject their own stub.
 */
function playbackModule(): PlaybackHandle | undefined {
  return NativeModules.Playback as PlaybackHandle | undefined;
}

/**
 * Runs in every page loaded by the WebView.
 *
 * The desktop app opens the sequencer with `target="_blank"` (second window,
 * inter-window messaging) and returns through a plain link. A WebView has a
 * single window, so a `_blank` click did nothing at all and the mixer could
 * never be reached again. Here the same-origin `_blank` links are opened in
 * place, and the sequencer's "Retour au Mixer" pops history so the mixer page
 * is restored from the back-forward cache instead of being rebuilt.
 */
const NAVIGATION_HOOK = `
(function () {
  if (window.__ytMixerNavHooked) return true;
  window.__ytMixerNavHooked = true;
  document.addEventListener('click', function (event) {
    var target = event.target;
    var link = target && target.closest ? target.closest('a[href]') : null;
    if (!link) return;
    var url;
    try { url = new URL(link.href, location.href); } catch (e) { return; }
    if (url.origin !== location.origin) return;
    if (link.target === '_blank') {
      event.preventDefault();
      location.href = url.href;
      return;
    }
    if (link.classList.contains('back-link') && history.length > 1) {
      event.preventDefault();
      history.back();
    }
  }, true);
  // react-native-webview exposes no canGoBack() on the imperative handle, so the
  // page reports where it is and the screen decides what "back" means.
  window.ReactNativeWebView.postMessage(JSON.stringify({
    type: 'page',
    path: location.pathname,
  }));
})();
true;
`;

/**
 * Runs in every page loaded by the WebView.
 *
 * Reports play/pause to the native side so [PlaybackService] can keep the
 * process (and the loopback server) alive once the app leaves the foreground.
 * DJ mode plays through `<audio>` elements, iframe mode through the YouTube
 * player object, hence the two probes. Polling rather than listeners keeps it
 * robust to the web app rebuilding its players.
 */
  const PLAYBACK_HOOK = `
(function () {
  if (window.__ytMixerPlaybackHooked) return true;
  window.__ytMixerPlaybackHooked = true;
  var lastKey = null;

  function deckTitle() {
    var nodes = document.querySelectorAll('.deck-a [class*=now], .deck-b [class*=now]');
    for (var i = 0; i < nodes.length; i++) {
      var text = (nodes[i].textContent || '').replace(/\\s+/g, ' ').trim();
      if (text) return text;
    }
    return document.title || '';
  }

  // DOM only, on purpose: calling into the app's player objects from an
  // injected hook can block the main thread when a YouTube iframe is being
  // rebuilt, which froze the whole page. The deck transport renders the pause
  // glyph while playing, in DJ mode as well as in iframe mode.
  function isPlaying() {
    var media = document.querySelectorAll('audio, video');
    for (var i = 0; i < media.length; i++) {
      if (!media[i].paused && !media[i].ended && media[i].currentTime > 0) return true;
    }
    // Mode YouTube : le lecteur vit dans une iframe cross-origin, donc aucun
    // <audio> de la page ne joue. MediaButtons tient l'état des voies.
    if (window.MediaButtons && typeof window.MediaButtons.isPlaying === 'function') {
      try {
        if (window.MediaButtons.isPlaying()) return true;
      } catch (error) { /* module pas prêt */ }
    }
    var icons = document.querySelectorAll('.dt-play .dt-icon, .dt-icon');
    for (var j = 0; j < icons.length; j++) {
      if ((icons[j].textContent || '').indexOf('\u23f8') !== -1) return true;
    }
    return false;
  }

  // Chromium keeps a hidden page's media alive only while it owns an active
  // Media Session: without this the player abandons audio focus and pauses as
  // soon as the app leaves the foreground.
  function updateSession(playing, title) {
    if (!navigator.mediaSession) return;
    try {
      if (playing) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: title || document.title,
          artist: 'YT Music Web Mixer',
        });
        navigator.mediaSession.playbackState = 'playing';
      } else {
        navigator.mediaSession.playbackState = 'paused';
      }
    } catch (error) {
      /* MediaMetadata unsupported: playback still works, just not locked-screen metadata */
    }
  }

  function pauseEverything() {
    if (window.MediaButtons) { window.MediaButtons.pause(); return; }
    var media = document.querySelectorAll('audio, video');
    for (var i = 0; i < media.length; i++) media[i].pause();
  }

  function resumeEverything() {
    if (window.MediaButtons) { window.MediaButtons.play(); return; }
    var media = document.querySelectorAll('audio, video');
    for (var i = 0; i < media.length; i++) {
      if (media[i].currentTime > 0) media[i].play().catch(function () {});
    }
  }

  // Un morceau est chargé quelque part : le service doit alors rester en vie
  // (donc garder sa Media Session active) même en pause, sinon la touche play
  // du casque n'a plus aucun destinataire.
  function hasTrack() {
    if (window.MediaButtons && typeof window.MediaButtons.hasTrack === 'function') {
      try {
        if (window.MediaButtons.hasTrack('A') || window.MediaButtons.hasTrack('B')) return true;
      } catch (error) { /* module pas prêt */ }
    }
    var media = document.querySelectorAll('audio, video');
    for (var i = 0; i < media.length; i++) {
      if (media[i].currentSrc || media[i].src) return true;
    }
    return false;
  }

  if (navigator.mediaSession) {
    try {
      navigator.mediaSession.setActionHandler('play', resumeEverything);
      navigator.mediaSession.setActionHandler('pause', pauseEverything);
    } catch (error) {
      /* handlers unsupported on this WebView version */
    }
  }

  // Ce que la page croit, voie par voie (« A▶ B⏸c »), affiché dans la
  // notification pendant la pause : c'est aussi le seul diagnostic lisible
  // sans câble quand une touche de casque ne relance pas.
  function describe() {
    if (window.MediaButtons && typeof window.MediaButtons.describe === 'function') {
      try { return window.MediaButtons.describe(); } catch (error) { /* module pas prêt */ }
    }
    return '';
  }

  function report(force) {
    var playing = isPlaying();
    var title = playing ? deckTitle() : '';
    var loaded = playing || hasTrack();
    var detail = describe();
    var key = playing + '|' + loaded + '|' + title + '|' + detail;
    if (key === lastKey && !force) return;
    lastKey = key;
    updateSession(playing, title);
    if (!window.ReactNativeWebView) return;
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'playback',
      playing: playing,
      hasTrack: loaded,
      title: title,
      detail: detail,
    }));
  }

  // Le passage en arrière-plan est le moment critique : on signale l'état tout
  // de suite (l'activité stoppe au même instant), puis une seconde plus tard au
  // cas où le relais YouTube n'aurait démarré qu'entre-temps.
  document.addEventListener('visibilitychange', function () {
    report(true);
    setTimeout(function () { report(true); }, 1200);
  });

  setInterval(function () { report(false); }, 1000);
  report(false);
})();
true;
`;

function App() {
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="light-content" />
      <MixerScreen />
    </SafeAreaProvider>
  );
}

function MixerScreen() {
  // Depuis Android 15 (API 35), le système impose le rendu bord à bord : sans
  // ces marges, le bandeau de l'application — donc le titre qui ouvre « À
  // propos » — passe sous la barre d'état (heure, opérateur, réseau) et devient
  // incliquable. La barre de gestes recouvrait de la même façon le mixer collant
  // en bas. `SafeAreaProvider` était monté mais aucune marge n'était appliquée.
  const insets = useSafeAreaInsets();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // react-native-webview 14 types its ref as `unknown`; keep only the methods used.
  const webRef = useRef<WebViewHandle | null>(null);
  // Path reported by the injected hook, so back knows whether it is on the mixer.
  const pathRef = useRef('/index.html');
  // Mirrors the native playback service, so it is started/stopped on change only.
  const playbackRef = useRef<'playing' | 'paused' | 'stopped' | null>(null);
  // Last title reported by the page, kept so the paused notification still
  // names the track.
  const titleRef = useRef('');

  // Android 13+ hides the foreground-service notification without this grant;
  // the service still runs, but the user loses the visible control.
  useEffect(() => {
    if (Platform.OS !== 'android' || typeof Platform.Version !== 'number' || Platform.Version < 33) {
      return;
    }
    PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
    ).catch(() => {
      /* Denied: playback keeps working, the notification is just hidden. */
    });
  }, []);

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      const webView = webRef.current;
      if (webView === null) {
        return false;
      }
      // On the sequencer: return to the mixer. On the mixer: leave the app.
      if (pathRef.current === '/index.html' || pathRef.current === '/') {
        BackHandler.exitApp();
      } else {
        // Commands.goBack() is a no-op under the new architecture in
        // react-native-webview 14, so drive the page's own history instead.
        webView.injectJavaScript('history.back(); true;');
      }
      return true;
    });
    return () => subscription.remove();
  }, []);

  // A Bluetooth headset (or the lock screen) hits the native media session, not
  // the WebView. PlaybackService leaves the command in a queue that the page
  // reads over the embedded server (`js/mobile-command-poll.js`): injecting
  // JavaScript from here would only run when the app comes back to the
  // foreground, which is exactly when the keypress no longer matters.

  const handleLoadEnd = useCallback(() => {
    setLoading(false);
    // La page doit rester réactive en arrière-plan : sans cela Android gèle le
    // rendu, et les touches du casque n'ont plus d'effet (ni play ni pause).
    const tuning = NativeModules.WebViewTuning as
      | { keepRendererAlive: () => Promise<number> }
      | undefined;
    tuning?.keepRendererAlive().catch(() => undefined);
  }, []);
  const handleMessage = useCallback((event: WebViewMessageEvent) => {
    try {
      let message: {
        type?: string;
        path?: string;
        playing?: boolean;
        hasTrack?: boolean;
        title?: string;
        detail?: string;
      };
      message = JSON.parse(event.nativeEvent.data);
      if (message.type === 'pick-folder') {
        const folderPicker = NativeModules.MobileFolder as
          | { pickDirectory: () => Promise<string | false> }
          | undefined;
        if (!folderPicker) {
          webRef.current?.injectJavaScript(
            'window.FolderLibrary&&window.FolderLibrary.acceptMobileFolder(false); true;',
          );
          return;
        }
        folderPicker.pickDirectory().then(
          folderName => {
            const selected = typeof folderName === 'string' && folderName.length > 0;
            webRef.current?.injectJavaScript(
              `window.FolderLibrary&&window.FolderLibrary.acceptMobileFolder(${selected}); true;`,
            );
          },
          () => {
            webRef.current?.injectJavaScript(
              'window.FolderLibrary&&window.FolderLibrary.acceptMobileFolder(false); true;',
            );
          },
        );
        return;
      }
      if (message.type === 'page' && typeof message.path === 'string') {
        pathRef.current = message.path;
        return;
      }
      if (message.type === 'playback') {
        const playing = message.playing === true;
        const hasTrack = message.hasTrack === true || playing;
        // 'playing' | 'paused' | 'stopped': the service is kept alive while a
        // track is loaded, so a headset play key still has a media session.
        const next = playing ? 'playing' : hasTrack ? 'paused' : 'stopped';
        if (message.title) {
          titleRef.current = message.title;
        }
        if (next === playbackRef.current) {
          return;
        }
        playbackRef.current = next;
        const module = playbackModule();
        const title = titleRef.current || 'YT Music Web Mixer';
        if (next === 'playing') {
          module?.start(title);
        } else if (next === 'paused') {
          module?.pause(title, message.detail || '');
        } else {
          module?.stop();
        }
      }
    } catch {
      // Ignore non-JSON messages: the web app posts its own payloads too.
    }
  }, []);
  const handleError = useCallback((event: WebViewErrorEvent) => {
    setError(event.nativeEvent.description ?? 'Unknown WebView error');
  }, []);
  const handleHttpError = useCallback((event: WebViewHttpErrorEvent) => {
    setError(`HTTP ${event.nativeEvent.statusCode} on ${event.nativeEvent.url}`);
  }, []);

  return (
    <View
      style={[styles.container, { paddingTop: insets.top, paddingBottom: insets.bottom }]}
      testID="app-container"
    >
      {error !== null ? (
        <View style={styles.center}>
          <Text style={styles.title}>Serveur local injoignable</Text>
          <Text style={styles.detail}>{error}</Text>
          <Text style={styles.detail}>
            Le serveur embarqué écoute sur {LOCAL_ORIGIN}. Redémarre l'application
            si l'erreur persiste.
          </Text>
        </View>
      ) : (
        <WebView
          ref={instance => {
            webRef.current = (instance as unknown as WebViewHandle) ?? null;
          }}
          source={{ uri: START_URL }}
          originWhitelist={['*']}
          javaScriptEnabled
          domStorageEnabled
          mediaPlaybackRequiresUserAction={false}
          allowsInlineMediaPlayback
          allowFileAccess={false}
          allowUniversalAccessFromFileURLs={false}
          mixedContentMode="never"
          setSupportMultipleWindows={false}
          injectedJavaScript={NAVIGATION_HOOK + PLAYBACK_HOOK}
          onMessage={handleMessage}
          renderToHardwareTextureAndroid
          onLoadEnd={handleLoadEnd}
          onError={handleError}
          onHttpError={handleHttpError}
          style={styles.webview}
        />
      )}

      {(loading || error !== null) && (
        <View style={styles.splash} pointerEvents="none">
          <Text style={styles.logo}>🎵</Text>
          <Text style={styles.title}>YT Music Web Mixer</Text>
          {error === null && (
            <ActivityIndicator color="#7aa2f7" style={styles.spinner} />
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f1115' },
  webview: { flex: 1, backgroundColor: '#0f1115' },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    backgroundColor: '#0f1115',
  },
  splash: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#0f1115',
  },
  logo: { fontSize: 56, marginBottom: 12 },
  title: { color: '#ffffff', fontSize: 18, fontWeight: '600' },
  detail: {
    color: '#9aa5b1',
    fontSize: 13,
    marginTop: 8,
    textAlign: 'center',
  },
  spinner: { marginTop: 20 },
});

export default App;
