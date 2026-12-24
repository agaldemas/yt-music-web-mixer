package com.ytmusicmixer.app

import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule

/**
 * Bridge for background playback: the web app reports play/pause, the native
 * side starts, pauses or stops [PlaybackService].
 *
 * It also carries the opposite direction: the service receives the Bluetooth
 * headset's media key and emits [EVENT_MEDIA_COMMAND] so `App.tsx` can call
 * `window.MediaButtons.play()` / `.pause()` in the WebView. Without this event
 * the key would reach the native media session and go nowhere: a WebView never
 * sees hardware media keys.
 */
class PlaybackModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    companion object {
        const val EVENT_MEDIA_COMMAND = "ytwmMediaCommand"
    }

    override fun getName(): String = "Playback"

    override fun initialize() {
        super.initialize()
        // The service outlives the activity, so the listener must not be bound
        // to a component lifecycle: it lives as long as this module.
        PlaybackService.commandListener = { command -> emit(command) }
    }

    override fun invalidate() {
        PlaybackService.commandListener = null
        super.invalidate()
    }

    @ReactMethod
    fun start(title: String) {
        PlaybackService.start(reactContext, title)
    }

    /** Keeps the service (and its media session) alive while paused. */
    @ReactMethod
    fun pause(title: String, detail: String?) {
        PlaybackService.pause(reactContext, title, detail ?: "")
    }

    @ReactMethod
    fun update(title: String) {
        PlaybackService.update(reactContext, title)
    }

    @ReactMethod
    fun stop() {
        PlaybackService.stop(reactContext)
    }

    private fun emit(command: String) {
        reactContext.runOnUiQueueThread {
            reactContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(EVENT_MEDIA_COMMAND, command)
        }
    }
}
