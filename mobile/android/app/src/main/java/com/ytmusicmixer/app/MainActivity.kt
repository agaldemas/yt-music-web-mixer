package com.ytmusicmixer.app

import android.util.Log
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultReactActivityDelegate

class MainActivity : ReactActivity() {

  private var server: LocalServer? = null

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "YTMusicMixer"

  /**
   * Returns the instance of the [ReactActivityDelegate].
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate =
      DefaultReactActivityDelegate(this, mainComponentName)

  override fun onStart() {
    super.onStart()
    if (BuildConfig.DEBUG) {
      android.webkit.WebView.setWebContentsDebuggingEnabled(true)
    }
    startLocalServer()
    // Android démonte un volume USB OTG resté inactif : la veille garde le
    // dossier SAF sollicité et prévient la page quand il disparaît ou revient.
    FolderWatch.start(this)
  }

  override fun onStop() {
    // Never stop the loopback server here. The page becomes hidden at the same
    // moment the activity stops, and the YouTube background relay starts
    // streaming /api/audio at that instant: killing the server on that race cut
    // the relay a few seconds in, once the already-buffered tail was consumed.
    // The server is cheap; its lifetime is the activity's (see onDestroy).
    super.onStop()
  }

  override fun onDestroy() {
    // The foreground playback service owns the lifetime of the loopback server
    // while audio is playing. Do not tear it down when Android recreates the
    // activity behind the user's back.
    if (!PlaybackService.isRunning) {
      stopLocalServer()
    }
    super.onDestroy()
  }

  /**
   * The WebView loads http://127.0.0.1:PORT, so the listener must exist before React
   * mounts. Starting it here (rather than from JS) removes the readiness race.
   */
  private fun startLocalServer() {
    if (server != null) return
    server = try {
      LocalServer(applicationContext).also { it.start() }
    } catch (e: Exception) {
      Log.e("LocalServer", "start failed on port ${LocalServer.PORT}", e)
      null
    }
  }

  private fun stopLocalServer() {
    server?.stop()
    server = null
  }
}
