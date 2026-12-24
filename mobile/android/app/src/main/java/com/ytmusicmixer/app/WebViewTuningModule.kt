package com.ytmusicmixer.app

import android.app.Activity
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * Empêche Android de geler le processus de rendu de la WebView.
 *
 * Le service de lecture est au premier plan, mais le rendu Chromium est un
 * processus séparé, que le système peut mettre en veille dès que l'app passe en
 * arrière-plan. Une page gelée n'exécute plus le JavaScript injecté par
 * `injectJavaScript` : ni `play` ni `pause` du casque n'ont alors le moindre
 * effet, alors que la touche, elle, arrive bien au service natif.
 *
 * `setRendererPriorityPolicy(RENDERER_PRIORITY_IMPORTANT, false)` (API 26+)
 * déclare ce rendu prioritaire et demande à ne pas le réduire en veille.
 */
class WebViewTuningModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "WebViewTuning"

    @ReactMethod
    fun keepRendererAlive(promise: Promise) {
        val activity = reactApplicationContext.currentActivity as? Activity
        if (activity == null) {
            promise.resolve(0)
            return
        }
        val found = ArrayList<WebView>()
        collect(activity.window?.decorView, found)
        var tuned = 0
        for (webView in found) {
            try {
                webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
                tuned++
            } catch (error: Throwable) {
                // Un WebView détruit entre-temps ne doit pas faire échouer l'appel.
            }
        }
        promise.resolve(tuned)
    }

    private fun collect(view: View?, found: MutableList<WebView>) {
        when (view) {
            null -> return
            is WebView -> found.add(view)
            is ViewGroup -> for (index in 0 until view.childCount) collect(view.getChildAt(index), found)
        }
    }
}
