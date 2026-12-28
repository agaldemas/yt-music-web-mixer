package com.ytmusicmixer.app

import android.content.Context
import android.os.Build
import android.os.storage.StorageManager
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * Keeps the SAF folder busy and tells the page when it goes away.
 *
 * Android releases a USB OTG volume left idle: the persisted tree URI then
 * stops answering, the playlist plays nothing, and the user had no way to tell
 * it apart from a corrupt file. Two habits fix that:
 *
 * - a **probe of the tree every few minutes** while the app runs. Reading the
 *   root document is a single cursor and keeps the volume from being treated
 *   as idle, which is the only lever an app has (the power policy itself is
 *   the system's, and no app can pin a volume without root);
 * - a **volume state callback** (API 24+) that probes immediately on mount or
 *   eject, so the page learns it right away instead of on the next read.
 *
 * A transition is delivered through the same single queue as the headset keys
 * (`/api/mobile/command`), because injected JavaScript is deferred while the
 * page is in the background.
 */
object FolderWatch {
    /** Idle probe period: shorter than the usual USB idle timer (2–5 min). */
    private const val PROBE_SECONDS = 120L

    private var executor: ScheduledExecutorService? = null

    /**
     * Ce que la **page** sait du dossier. Elle le suppose joignable au
     * démarrage, d'où cette valeur initiale : un premier relevé qui échoue doit
     * être annoncé, sinon une clé déjà démontée au lancement restait muette.
     */
    private var announcedReachable: Boolean = true

    /** Registered once from `MainActivity.onCreate`; idempotent. */
    @Synchronized
    fun start(context: Context) {
        if (executor != null) return
        val app = context.applicationContext
        val pool = Executors.newSingleThreadScheduledExecutor { runnable ->
            Thread(runnable, "folder-watch").apply { isDaemon = true }
        }
        executor = pool
        pool.scheduleWithFixedDelay(
            { runCatching { check(app) } },
            PROBE_SECONDS,
            PROBE_SECONDS,
            TimeUnit.SECONDS,
        )
        registerVolumeCallback(app)
    }

    /** One probe: sets `MobileFolderStore.reachable` and reports transitions. */
    fun check(context: Context) {
        if (!MobileFolderStore.isSelected()) return
        val alive = MobileFolderStore.probe(context)
        if (alive == announcedReachable) return
        announcedReachable = alive
        PlaybackService.postCommand(
            if (alive) PlaybackService.COMMAND_FOLDER_MOUNTED else PlaybackService.COMMAND_FOLDER_EJECTED,
        )
    }

    private fun registerVolumeCallback(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
        val manager = context.getSystemService(Context.STORAGE_SERVICE) as? StorageManager ?: return
        try {
            manager.registerStorageVolumeCallback(context.mainExecutor, object : StorageManager.StorageVolumeCallback() {
                override fun onStateChanged(volume: android.os.storage.StorageVolume) {
                    // Le volume a changé d'état : on sonde tout de suite, sans
                    // attendre le prochain tour de veille.
                    runCatching { check(context) }
                }
            })
        } catch (_: Exception) {
            // Pas de callback (ROM particulière) : la veille périodique suffit.
        }
    }
}
