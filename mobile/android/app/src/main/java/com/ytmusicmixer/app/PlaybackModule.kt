package com.ytmusicmixer.app

import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * Minimal bridge for background playback: the web app reports play/pause, the
 * native side starts or stops [PlaybackService].
 */
class PlaybackModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "Playback"

    @ReactMethod
    fun start(title: String) {
        PlaybackService.start(reactContext, title)
    }

    @ReactMethod
    fun stop() {
        PlaybackService.stop(reactContext)
    }
}
