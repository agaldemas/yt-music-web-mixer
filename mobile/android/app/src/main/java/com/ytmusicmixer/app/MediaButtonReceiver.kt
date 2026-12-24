package com.ytmusicmixer.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.view.KeyEvent

/**
 * Reçoit la touche d'un casque quand ce n'est pas notre session média qui est
 * choisie par le système.
 *
 * Pendant la lecture, notre `MediaSession` est la session média du téléphone et
 * reçoit les touches directement. Après une pause, elle n'est plus la session
 * « qui joue » : Android choisit alors une autre session, ou — s'il n'y en a
 * pas — diffuse `ACTION_MEDIA_BUTTON` au dernier récepteur déclaré. Ce receiver
 * est ce récepteur : c'est ce qui fait arriver la touche play dans l'app alors
 * que la pause, elle, arrivait déjà.
 */
class MediaButtonReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != Intent.ACTION_MEDIA_BUTTON) return
        val event = keyEventOf(intent) ?: return
        if (event.action != KeyEvent.ACTION_DOWN) return
        PlaybackService.handleMediaKey(context, event.keyCode)
    }

    @Suppress("DEPRECATION")
    private fun keyEventOf(intent: Intent): KeyEvent? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
        } else {
            intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT)
        }
}
