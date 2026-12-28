package com.ytmusicmixer.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.session.MediaSession
import android.os.SystemClock
import com.ytmusicmixer.app.BuildConfig
import android.media.session.PlaybackState
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.PowerManager
import android.view.KeyEvent
import androidx.core.app.NotificationCompat

/**
 * Keeps the mixer audible once the app is no longer in the foreground.
 *
 * react-native-webview does not pause the WebView when the activity stops, so
 * the page keeps its own audio graph alive; what kills playback is Android
 * freezing the process and the app stopping its loopback server. A
 * `mediaPlayback` foreground service plus a partial wake lock is the supported
 * way to stay alive behind the home button and with the screen off. The
 * notification is what makes the service legal on API 26+.
 *
 * The same service owns the [MediaSession]: a Bluetooth headset (AVRCP) or the
 * lock-screen transport sends its play/pause key to the *active* session, not
 * to the WebView — WebView exposes no way to receive hardware media keys.
 * Every command is forwarded to the page through [commandListener], which
 * `PlaybackModule` wires to `window.MediaButtons`. The session deliberately
 * outlives a pause (it only holds while a track is loaded): releasing it on
 * pause is exactly what would make a headset play key go nowhere.
 */
class PlaybackService : Service() {

    companion object {
        private const val CHANNEL_ID = "playback"
        private const val NOTIFICATION_ID = 4711
        private const val EXTRA_TITLE = "extra_title"
        private const val EXTRA_PLAYING = "extra_playing"
        /** Résumé de l'état des voies (« A▶ B⏸ »), affiché en pause. */
        private const val EXTRA_DETAIL = "extra_detail"
        /** Commande reçue hors session média (receiver ACTION_MEDIA_BUTTON). */
        private const val EXTRA_COMMAND = "extra_command"
        /** Fenêtre d'absorption d'une double livraison de la même touche. */
        private const val DEDUPE_MS = 400L

        /**
         * Dernière commande reçue du casque, lue par la page via le serveur
         * embarqué (`GET /api/mobile/command`). Unique : un relevé la retire.
         */
        private val pendingCommand = java.util.concurrent.atomic.AtomicReference<String?>(null)

        /** Consommée par `LocalServer` : la page interroge, on vide la file. */
        fun takePendingCommand(): String? = pendingCommand.getAndSet(null)

        /**
         * Dépose une commande pour la page depuis un autre point du processus
         * (`FolderWatch` signale une clé démontée ou remontée). Même file unique
         * que les touches média : une seule livraison, lue par `/api/mobile/command`.
         */
        fun postCommand(command: String) {
            pendingCommand.set(command)
        }

        /** Dossier démonté par le système — `js/mobile-command-poll.js`. */
        const val COMMAND_FOLDER_EJECTED = "folder-ejected"

        /** Dossier de nouveau joignable : la page rescanne et efface l'alerte. */
        const val COMMAND_FOLDER_MOUNTED = "folder-mounted"
        private const val SESSION_TAG = "ytwm-media"

        /** Commands the page understands (see js/media-buttons.js). */
        const val COMMAND_PLAY = "play"
        const val COMMAND_PAUSE = "pause"

        /**
         * A single-button headset just flips the state. The page owns the
         * truth and resolves it (js/media-buttons.js `toggle()`), so this
         * service never decides play/pause from its own cached state — a
         * stale flag cost the user a second press to resume.
         */
        const val COMMAND_TOGGLE = "toggle"

        /** True while playback is expected to outlive the activity. */
        @Volatile
        var isRunning: Boolean = false
            private set

        /** Set by `PlaybackModule`; null while JS is not attached. */
        @Volatile
        var commandListener: ((String) -> Unit)? = null

        /** Re-labels the notification and opens the page again after a cold start. */
        fun start(context: Context, title: String) = send(context, title, true, "")

        /**
         * Keeps the service (and the media session) alive, paused. `detail` est
         * le résumé de ce que la page croit (« A▶ B⏸ ») : visible dans le
         * tiroir, c'est le seul diagnostic possible sans câble.
         */
        fun pause(context: Context, title: String, detail: String = "") =
            send(context, title, false, detail)

        private fun send(context: Context, title: String, playing: Boolean, detail: String) {
            val intent = Intent(context, PlaybackService::class.java)
                .putExtra(EXTRA_TITLE, title)
                .putExtra(EXTRA_PLAYING, playing)
                .putExtra(EXTRA_DETAIL, detail)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        /**
         * Une touche reçue hors session média (ACTION_MEDIA_BUTTON, voir
         * MediaButtonReceiver) : on la fait traiter par le service, comme si
         * elle venait du callback de session (même trace, même canal).
         */
        fun handleMediaKey(context: Context, keyCode: Int) {
            val command = when (keyCode) {
                KeyEvent.KEYCODE_MEDIA_PLAY -> COMMAND_PLAY
                KeyEvent.KEYCODE_MEDIA_PAUSE -> COMMAND_PAUSE
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK -> COMMAND_TOGGLE
                else -> return
            }
            val intent = Intent(context, PlaybackService::class.java)
                .putExtra(EXTRA_COMMAND, command)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        /** Re-labels the notification when the deck changes track. */
        fun update(context: Context, title: String) {
            if (!isRunning) return
            context.startService(Intent(context, PlaybackService::class.java).putExtra(EXTRA_TITLE, title))
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, PlaybackService::class.java))
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var trackTitle: String = ""
    private var detail: String = ""
    private var session: MediaSession? = null

    /** Last state reported by the page; decides what a toggle key means. */
    @Volatile
    private var playing: Boolean = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
        createSession()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        intent?.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotBlank() }?.let { trackTitle = it }
        if (intent?.hasExtra(EXTRA_PLAYING) == true) {
            playing = intent.getBooleanExtra(EXTRA_PLAYING, playing)
        }
        intent?.getStringExtra(EXTRA_DETAIL)?.let { detail = it }
        // Touche reçue hors session média : traitée comme les autres.
        intent?.getStringExtra(EXTRA_COMMAND)?.let { dispatch(it) }
        startInForeground()
        applyPlaybackState()
        isRunning = true
        // Not sticky: if the process dies there is no audio left to resume.
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        isRunning = false
        releaseWakeLock()
        session?.isActive = false
        session?.release()
        session = null
        super.onDestroy()
    }

    /** Media buttons never reach the WebView: this session is their only entry point. */
    private fun createSession() {
        val media = MediaSession(this, SESSION_TAG)
        media.setCallback(object : MediaSession.Callback() {
            override fun onPlay() = dispatch(COMMAND_PLAY)

            override fun onPause() = dispatch(COMMAND_PAUSE)

            override fun onPlayFromMediaId(mediaId: String?, extras: Bundle?) =
                dispatch(COMMAND_PLAY)

            override fun onMediaButtonEvent(mediaButtonIntent: Intent): Boolean {
                val event = keyEventOf(mediaButtonIntent)
                if (event == null) {
                    // Android 13+ n'accompagne pas toujours l'intent du keycode.
                    // `super` répondrait « non traité », et le système ne
                    // rediffuse la touche que s'il n'existe aucune session :
                    // en pause, l'appui était donc perdu. Une touche destinée à
                    // notre session est toujours une bascule, la page décide.
                    lastKeyLabel = "sans-keyevent"
                    dispatch(COMMAND_TOGGLE)
                    return true
                }
                lastKeyLabel = "k${event.keyCode}"
                when (event.keyCode) {
                    KeyEvent.KEYCODE_MEDIA_PLAY -> dispatch(COMMAND_PLAY)
                    KeyEvent.KEYCODE_MEDIA_PAUSE -> dispatch(COMMAND_PAUSE)
                    // Un seul bouton sur la plupart des casques : la page
                    // décide (elle seule sait ce qui joue), un appui = une
                    // bascule, jamais deux.
                    KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
                    KeyEvent.KEYCODE_HEADSETHOOK -> dispatch(COMMAND_TOGGLE)
                    // Next/previous/stop are consumed so another app cannot
                    // react to a key the mixer ignores.
                    else -> Unit
                }
                return true
            }
        })
        @Suppress("DEPRECATION")
        media.setFlags(
            MediaSession.FLAG_HANDLES_MEDIA_BUTTONS or MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS,
        )
        media.isActive = true
        session = media
        applyPlaybackState()
    }

    private fun keyEventOf(intent: Intent): KeyEvent? {
        val event = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT)
        }
        return event?.takeIf { it.action == KeyEvent.ACTION_DOWN }
    }

    /** Compteur de touches reçues et dernier keycode : trace non écrasable. */
    private var keyCount = 0
    private var lastKeyLabel = "-"

    /** Dernière commande et son horodatage, pour absorber la double livraison. */
    @Volatile
    private var lastCommandAt = 0L

    @Volatile
    private var lastCommandName = ""

    private fun dispatch(command: String) {
        // Le même appui arrive deux fois : le callback de session ET le
        // broadcast ACTION_MEDIA_BUTTON. Sans ce filtre, deux bascules
        // s'annuleraient dès qu'elles sont séparées de plus du anti-rebond de
        // la page. Un humain n'appuie pas deux fois en 400 ms.
        val now = SystemClock.elapsedRealtime()
        if (command == lastCommandName && now - lastCommandAt < DEDUPE_MS) return
        lastCommandName = command
        lastCommandAt = now
        // The page owns the truth: a play key while playing is a no-op there,
        // and this keeps the session usable before the WebView reports back.
        markCommand(command)
        // La page lit cette file toute seule (`/api/mobile/command`) : en
        // arrière-plan, Chromium diffère l'exécution du JavaScript injecté
        // jusqu'au retour au premier plan, alors que la page continue de
        // tourner (un média y joue). Une file lue par la page est la seule
        // livraison qui fonctionne dans les deux états.
        // Livraison unique : la page interroge la file. L'ancien chemin par
        // injection RN est retiré — deux livraisons s'annuleraient.
        pendingCommand.set(command)
    }

    /**
     * Trace la dernière commande reçue dans la notification (« reçu : toggle »).
     * Sans câble, c'est la seule façon de distinguer « la touche n'arrive pas »
     * de « la page ne relance pas » : la page réécrit ce texte dès qu'elle
     * rapporte son propre état.
     */
    private fun markCommand(command: String) {
        keyCount++
        if (!isRunning) return
        startInForeground()
    }

    private fun applyPlaybackState() {
        session?.setPlaybackState(
            PlaybackState.Builder()
                .setActions(
                    PlaybackState.ACTION_PLAY or
                        PlaybackState.ACTION_PAUSE or
                        PlaybackState.ACTION_PLAY_PAUSE,
                )
                .setState(
                    if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
                    PlaybackState.PLAYBACK_POSITION_UNKNOWN,
                    if (playing) 1f else 0f,
                )
                .build(),
        )
        if (playing) acquireWakeLock() else releaseWakeLock()
    }

    private fun startInForeground() {
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun buildNotification(): Notification {
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(trackTitle.ifBlank { getString(R.string.app_name) })
            // Texte simple : le détail technique vit dans le journal de l'app
            // (bouton « log »), pas dans une notification qu'on ne peut pas
            // copier.
            .setContentText(
                getString(
                    if (playing) R.string.playback_notification_text
                    else R.string.playback_notification_paused,
                ) + " · v${BuildConfig.VERSION_NAME}",
            )
            // Trace brute des touches reçues : la page réécrit le titre et le
            // texte, jamais cette ligne. « touches : 2 k85 » prouve que le
            // second appui est arrivé jusqu'ici.
            // L'estampille dit quelle build tourne : sans elle, impossible de
            // distinguer « toujours cassé » de « ancienne APK encore installée ».
            .setSubText("touches : $keyCount $lastKeyLabel · v${BuildConfig.VERSION_NAME}")
            .setContentIntent(open)
            .setOngoing(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.playback_channel_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.playback_channel_description)
            setShowBadge(false)
        }
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    private fun acquireWakeLock() {
        if (wakeLock != null) return
        val power = getSystemService(PowerManager::class.java)
        wakeLock = power
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ytmusicmixer:playback")
            .apply {
                setReferenceCounted(false)
                acquire()
            }
    }

    private fun releaseWakeLock() {
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
    }
}
