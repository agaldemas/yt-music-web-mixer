/**
 * Unit tests for the only screen of the mobile shell.
 *
 * The WebView and the safe-area provider are the two things Jest cannot run;
 * everything else (URL, injected hook, back handling, message parsing, error
 * screens) is the real code under test.
 */
import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { BackHandler, DeviceEventEmitter, NativeModules, Text, View } from 'react-native';
import App from '../App';

const mockInjectJavaScript = jest.fn();
const mockPlaybackStart = jest.fn();
const mockPlaybackPause = jest.fn();
const mockPlaybackStop = jest.fn();
const mockPickDirectory = jest.fn();

jest.mock('react-native-safe-area-context', () => {
  const react = require('react');
  return {
    SafeAreaProvider: ({ children }: { children: React.ReactNode }) =>
      react.createElement(react.Fragment, null, children),
    // Android 15 forces edge-to-edge drawing: the shell must pad the WebView
    // with these insets or the header (and the title that opens About) hides
    // under the status bar. Non-zero values make a missing padding visible.
    useSafeAreaInsets: () => ({ top: 47, bottom: 31, left: 0, right: 0 }),
  };
});

jest.mock('react-native-webview', () => {
  const react = require('react');
  const { View } = require('react-native');
  return {
    WebView: react.forwardRef((props: Record<string, unknown>, ref: unknown) => {
      react.useImperativeHandle(ref, () => ({
        injectJavaScript: mockInjectJavaScript,
      }));
      return react.createElement(View, { ...props, testID: 'webview' });
    }),
  };
});

type BackHandlerFn = () => boolean | null | undefined;

let hardwareBack: BackHandlerFn | null = null;
let exitApp: jest.SpyInstance;

beforeEach(() => {
  mockInjectJavaScript.mockClear();
  mockPlaybackStart.mockClear();
  mockPlaybackPause.mockClear();
  mockPlaybackStop.mockClear();
  // App.tsx resolves the bridge at call time, so a plain assignment is enough.
  (NativeModules as Record<string, unknown>).Playback = {
    start: mockPlaybackStart,
    pause: mockPlaybackPause,
    stop: mockPlaybackStop,
  };
  mockPickDirectory.mockReset();
  (NativeModules as Record<string, unknown>).MobileFolder = { pickDirectory: mockPickDirectory };
  hardwareBack = null;
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation(((
    _event: string,
    handler: BackHandlerFn,
  ) => {
    hardwareBack = handler;
    return { remove: jest.fn() };
  }) as unknown as typeof BackHandler.addEventListener);
  exitApp = jest.spyOn(BackHandler, 'exitApp').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function renderApp() {
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = ReactTestRenderer.create(<App />);
  });
  return tree;
}

function webView(tree: ReactTestRenderer.ReactTestRenderer) {
  const found = tree.root.findAllByProps({ testID: 'webview' });
  if (found.length === 0) {
    throw new Error('WebView is not mounted');
  }
  return found[0];
}

function texts(tree: ReactTestRenderer.ReactTestRenderer): string[] {
  return tree.root
    .findAllByType(Text)
    .flatMap(node => node.props.children)
    .filter((child: unknown): child is string => typeof child === 'string');
}

async function sendPage(
  tree: ReactTestRenderer.ReactTestRenderer,
  data: string,
) {
  await act(async () => {
    webView(tree).props.onMessage({ nativeEvent: { data } });
  });
}

describe('MixerScreen', () => {
  it('loads the mixer from the localhost loopback origin', async () => {
    const tree = await renderApp();
    // `localhost`, never `127.0.0.1`: YouTube rejects numeric loopback origins.
    expect(webView(tree).props.source).toEqual({
      uri: 'http://localhost:18734/index.html',
    });
  });

  it('keeps the WebView locked down', async () => {
    const tree = await renderApp();
    const props = webView(tree).props;
    expect(props.allowFileAccess).toBe(false);
    expect(props.allowUniversalAccessFromFileURLs).toBe(false);
    expect(props.mixedContentMode).toBe('never');
    expect(props.setSupportMultipleWindows).toBe(false);
    expect(props.javaScriptEnabled).toBe(true);
  });

  it('pads the shell with the safe-area insets so the header stays clickable', async () => {
    const tree = await renderApp();
    const containers = tree.root
      .findAllByType(View)
      .filter(node => node.props.testID === 'app-container');
    expect(containers).toHaveLength(1);
    // Android 15 draws edge-to-edge: without these paddings the app header —
    // and the `🎵 YT Music Web Mixer` title that opens the About window — sits
    // under the status bar, where no tap can reach it.
    expect(containers[0].props.style).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ paddingTop: 47, paddingBottom: 31 }),
      ]),
    );
  });

  it('injects the navigation hook that reports the page path', async () => {
    const tree = await renderApp();
    const hook: string = webView(tree).props.injectedJavaScript;
    expect(hook).toContain('__ytMixerNavHooked');
    expect(hook).toContain("type: 'page'");
    expect(hook).toContain('location.pathname');
    // A _blank click must navigate in place: the WebView has a single window.
    expect(hook).toContain("target === '_blank'");
    expect(hook.trim().endsWith('true;')).toBe(true);
  });

  it('injects the playback hook that reports play/pause', async () => {
    const tree = await renderApp();
    const hook: string = webView(tree).props.injectedJavaScript;
    expect(hook).toContain('__ytMixerPlaybackHooked');
    expect(hook).toContain("type: 'playback'");
  });

  it('opens the native directory picker requested by the playlist button', async () => {
    mockPickDirectory.mockResolvedValue('Music');
    const tree = await renderApp();
    await sendPage(tree, JSON.stringify({ type: 'pick-folder' }));
    await act(async () => { await Promise.resolve(); });

    expect(mockPickDirectory).toHaveBeenCalledTimes(1);
    expect(mockInjectJavaScript).toHaveBeenCalledWith(
      'window.FolderLibrary&&window.FolderLibrary.acceptMobileFolder(true); true;',
    );
  });

  it('starts the background service when the page reports playback', async () => {
    const tree = await renderApp();
    await sendPage(
      tree,
      JSON.stringify({ type: 'playback', playing: true, title: 'Toto - Africa' }),
    );

    expect(mockPlaybackStart).toHaveBeenCalledWith('Toto - Africa');
    expect(mockPlaybackStop).not.toHaveBeenCalled();
  });

  it('keeps the service alive while paused so a headset play key still lands', async () => {
    const tree = await renderApp();
    await sendPage(tree, JSON.stringify({ type: 'playback', playing: true, title: 'A' }));
    await sendPage(
      tree,
      JSON.stringify({ type: 'playback', playing: false, hasTrack: true, title: 'A' }),
    );

    expect(mockPlaybackStart).toHaveBeenCalledWith('A');
    // The media session must survive the pause: released, the headset key
    // would have no recipient and playback could never resume from it.
    // 2e argument : le résumé des voies affiché dans la notification en pause.
    expect(mockPlaybackPause).toHaveBeenCalledWith('A', expect.any(String));
    expect(mockPlaybackStop).not.toHaveBeenCalled();
  });

  it('stops the background service once nothing is loaded anymore', async () => {
    const tree = await renderApp();
    await sendPage(tree, JSON.stringify({ type: 'playback', playing: true, title: 'A' }));
    await sendPage(tree, JSON.stringify({ type: 'playback', playing: false, hasTrack: false }));

    expect(mockPlaybackPause).not.toHaveBeenCalled();
    expect(mockPlaybackStop).toHaveBeenCalledTimes(1);
  });

  it('ne réinjecte plus de commande média dans la page', async () => {
    // Depuis que la page relève elle-même /api/mobile/command toutes les 300 ms
    // (Chromium diffère le JS injecté tant que la WebView est masquée), React
    // Native ne doit plus pousser de touche de casque : le contrat est couvert
    // côté web par tests/test_mobile_command_poll.js.
    await renderApp();
    await act(async () => {
      DeviceEventEmitter.emit('ytwmMediaCommand', 'toggle');
      DeviceEventEmitter.emit('ytwmMediaCommand', 'play');
    });
    const injected = mockInjectJavaScript.mock.calls.map(call => String(call[0]));
    expect(injected.some(code => code.includes('MediaButtons'))).toBe(false);
  });

  it('does not restart the service for an unchanged playback state', async () => {
    const tree = await renderApp();
    await sendPage(tree, JSON.stringify({ type: 'playback', playing: true, title: 'A' }));
    await sendPage(tree, JSON.stringify({ type: 'playback', playing: true, title: 'A' }));

    expect(mockPlaybackStart).toHaveBeenCalledTimes(1);
  });

  it('leaves the app when back is pressed on the mixer', async () => {
    const tree = await renderApp();
    await sendPage(tree, JSON.stringify({ type: 'page', path: '/index.html' }));

    expect(hardwareBack?.()).toBe(true);
    expect(exitApp).toHaveBeenCalledTimes(1);
    expect(mockInjectJavaScript).not.toHaveBeenCalled();
  });

  it('treats "/" as the mixer too', async () => {
    const tree = await renderApp();
    await sendPage(tree, JSON.stringify({ type: 'page', path: '/' }));

    hardwareBack?.();
    expect(exitApp).toHaveBeenCalledTimes(1);
  });

  it('goes back inside the page from another screen', async () => {
    const tree = await renderApp();
    await sendPage(
      tree,
      JSON.stringify({ type: 'page', path: '/sequencer.html' }),
    );

    expect(hardwareBack?.()).toBe(true);
    expect(mockInjectJavaScript).toHaveBeenCalledWith('history.back(); true;');
    expect(exitApp).not.toHaveBeenCalled();
  });

  it('ignores malformed and unrelated messages', async () => {
    const tree = await renderApp();
    await sendPage(tree, 'not json at all');
    await sendPage(tree, JSON.stringify({ type: 'progress', percent: 40 }));
    await sendPage(tree, JSON.stringify({ type: 'page', path: 42 }));

    hardwareBack?.();
    // The path never left the mixer, so back still exits the app.
    expect(exitApp).toHaveBeenCalledTimes(1);
  });

  it('shows the splash until the page has loaded', async () => {
    const tree = await renderApp();
    expect(texts(tree)).toContain('YT Music Web Mixer');

    await act(async () => {
      webView(tree).props.onLoadEnd();
    });

    expect(texts(tree)).not.toContain('YT Music Web Mixer');
  });

  it('replaces the WebView with a diagnostic screen on a load error', async () => {
    const tree = await renderApp();
    await act(async () => {
      webView(tree).props.onError({
        nativeEvent: { description: 'net::ERR_CONNECTION_REFUSED' },
      });
    });

    expect(texts(tree)).toContain('Serveur local injoignable');
    expect(texts(tree).join(' ')).toContain('net::ERR_CONNECTION_REFUSED');
    expect(tree.root.findAllByProps({ testID: 'webview' })).toHaveLength(0);
  });

  it('reports an HTTP error with its status code and URL', async () => {
    const tree = await renderApp();
    await act(async () => {
      webView(tree).props.onHttpError({
        nativeEvent: {
          statusCode: 502,
          url: 'http://localhost:18734/api/audio/x',
        },
      });
    });

    expect(texts(tree).join(' ')).toContain(
      'HTTP 502 on http://localhost:18734/api/audio/x',
    );
  });
});
