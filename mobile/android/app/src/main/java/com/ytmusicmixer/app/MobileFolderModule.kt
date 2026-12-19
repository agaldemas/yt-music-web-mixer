package com.ytmusicmixer.app

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import com.facebook.react.bridge.ActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/** Opens Android's SAF directory-only picker; never falls back to audio files. */
class MobileFolderModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext), ActivityEventListener {

    private var pending: Promise? = null

    init { reactContext.addActivityEventListener(this) }

    override fun getName(): String = "MobileFolder"

    @ReactMethod
    fun pickDirectory(promise: Promise) {
        val activity = reactContext.currentActivity
        if (activity == null) {
            promise.reject("no_activity", "Impossible d'ouvrir le sélecteur de dossier.")
            return
        }
        if (pending != null) {
            promise.reject("picker_busy", "Le sélecteur de dossier est déjà ouvert.")
            return
        }
        pending = promise
        try {
            activity.startActivityForResult(createPickerIntent(MobileFolderStore.selectedUri(reactContext)), REQUEST_CODE)
        } catch (error: Exception) {
            pending = null
            promise.reject("picker_failed", error.message, error)
        }
    }

    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode != REQUEST_CODE) return
        val promise = pending ?: return
        pending = null
        if (resultCode != Activity.RESULT_OK) {
            promise.resolve(false)
            return
        }
        val uri: Uri? = data?.data
        if (uri == null) {
            promise.resolve(false)
            return
        }
        try {
            val flags = data.flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            reactContext.contentResolver.takePersistableUriPermission(uri, flags)
            val name = MobileFolderStore.select(reactContext, uri)
            promise.resolve(name)
        } catch (error: Exception) {
            promise.reject("folder_scan_failed", error.message, error)
        }
    }

    override fun onNewIntent(intent: Intent) = Unit

    companion object {
        private const val REQUEST_CODE = 18735

        internal fun createPickerIntent(initialUri: Uri?): Intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            if (initialUri != null) putExtra(DocumentsContract.EXTRA_INITIAL_URI, initialUri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
            addFlags(Intent.FLAG_GRANT_PREFIX_URI_PERMISSION)
        }
    }
}
