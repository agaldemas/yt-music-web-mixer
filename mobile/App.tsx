import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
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

function App() {
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="light-content" />
      <MixerScreen />
    </SafeAreaProvider>
  );
}

function MixerScreen() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // react-native-webview 14 types its ref as `unknown`; keep only the methods used.
  const webRef = useRef<WebViewHandle | null>(null);
  // Path reported by the injected hook, so back knows whether it is on the mixer.
  const pathRef = useRef('/index.html');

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

  const handleLoadEnd = useCallback(() => setLoading(false), []);
  const handleMessage = useCallback((event: WebViewMessageEvent) => {
    try {
      const message = JSON.parse(event.nativeEvent.data) as {
        type?: string;
        path?: string;
      };
      if (message.type === 'page' && typeof message.path === 'string') {
        pathRef.current = message.path;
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
    <View style={styles.container}>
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
          injectedJavaScript={NAVIGATION_HOOK}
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
