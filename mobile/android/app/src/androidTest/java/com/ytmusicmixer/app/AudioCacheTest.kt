package com.ytmusicmixer.app

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Contrat de qualité du cache audio embarqué.
 *
 * Le mode DJ ne joue jamais le flux du fournisseur : il joue le MP3 que
 * l'appareil fabrique. Deux réglages décident donc du son que l'utilisateur
 * entend — la qualité LAME demandée à ffmpeg, et le fait que les fichiers déjà
 * en cache soient réencodés quand ce réglage change. Les deux sont épinglés ici
 * plutôt que laissés à un commentaire.
 */
@RunWith(AndroidJUnit4::class)
class AudioCacheTest {

    private lateinit var context: Context
    private val created = ArrayList<File>()

    @Before
    fun setUp() {
        context = InstrumentationRegistry.getInstrumentation().targetContext
        AudioCache.audioDir(context).mkdirs()
    }

    @After
    fun tearDown() {
        created.forEach { it.delete() }
    }

    @Test
    fun theEncodeAsksForTopLameQualityAndKeepsTheSourceFormat() {
        val command = AudioCache.transcodeCommand("/tmp/src.m4a", "/tmp/out.mp3")
        // q5 laissait 6 dB de SNR dans le haut du spectre ; q0 le double.
        assertTrue("qualité LAME absente du ffmpeg : $command", command.contains("-q:a 0"))
        assertFalse("aucune qualité inférieure attendue : $command", command.contains("-q:a 5"))
        // Pas de rééchantillonnage ni de downmix forcés : le flux source est
        // déjà en 48 kHz (opus) ou 44,1 kHz (AAC), on le garde tel quel.
        assertFalse("rééchantillonnage imposé : $command", command.contains(" -ar "))
        assertFalse("downmix imposé : $command", command.contains(" -ac "))
        assertTrue("le cache reste du MP3 (chemin de lecture existant)", command.contains("libmp3lame"))
    }

    /**
     * Le chemin « flux » doit borner son probe : mesuré sur l'émulateur, un
     * `-probesize` d'1 Mo passait tout le téléchargement dans la boucle de
     * probe et le recouvrement ne servait à rien. Le reste de la commande
     * (qualité, format, absence de rééchantillonnage) doit rester identique au
     * chemin fichier.
     */
    @Test
    fun theStreamingEncodeProbesTheLiveInputBriefly() {
        val streamed = AudioCache.transcodeCommand("tcp://127.0.0.1:1234", "/tmp/out.mp3", streaming = true)
        assertTrue("probe non borné : $streamed", streamed.contains("-probesize 32768"))
        assertTrue("analyse non bornée : $streamed", streamed.contains("-analyzeduration 100000"))
        assertTrue("flux tcp absent : $streamed", streamed.contains("tcp://127.0.0.1:1234"))
        val file = AudioCache.transcodeCommand("/tmp/src.m4a", "/tmp/out.mp3")
        assertEquals(
            "le chemin flux doit encoder exactement comme le chemin fichier : $streamed",
            file.substringAfter(" -i ").substringAfter("\" "),
            streamed.substringAfter(" -i ").substringAfter("\" "),
        )
    }

    @Test
    fun cachedTracksFromAnOlderEncoderAreDropped() {
        val dir = AudioCache.audioDir(context)
        val stamp = File(dir, "encoder.stamp")
        val previousStamp = if (stamp.exists()) stamp.readText() else null

        fun track(name: String): File = File(dir, name).also {
            it.writeBytes(ByteArray(4096) { index -> (index % 251).toByte() })
            created.add(it)
        }
        val finished = track("FTQbiNvZqaY.mp3")
        val soundcloud = track("sc-88335161.mp3")
        val inFlight = track("dQw4w9WgXcQ.tmp.mp3")
        val source = track("dQw4w9WgXcQ.src.m4a")

        // Cache écrit par l'ancien encodeur (q5).
        stamp.writeText("lame-q5")
        try {
            AudioCache.invalidateOutdatedCaches(context)

            assertFalse("MP3 d'un ancien encodeur encore servi", finished.exists())
            assertFalse("MP3 SoundCloud d'un ancien encodeur encore servi", soundcloud.exists())
            assertTrue("une conversion en cours a été supprimée", inFlight.exists())
            assertTrue("le flux source téléchargé a été supprimé", source.exists())
            assertEquals("lame-q0", stamp.readText().trim())

            // Deuxième passage : plus rien à faire, et le fichier en cours de
            // conversion ne doit surtout pas être touché après coup.
            AudioCache.invalidateOutdatedCaches(context)
            assertTrue("la conversion en cours a disparu au second passage", inFlight.exists())
        } finally {
            if (previousStamp == null) stamp.delete() else stamp.writeText(previousStamp)
        }
    }

    /**
     * Le réglage demandé doit réellement sortir de l'encodeur de l'appareil :
     * on encode un signal dense et on relit les en-têtes MP3 produits. Un
     * encodeur de repli (sans LAME) ignorerait `-q:a` et sortirait un débit de
     * 128 kbps ou moins, ce que l'oreille entend comme un son éteint.
     */
    @Test
    fun theDeviceEncoderProducesATopQualityMp3() {
        val dir = AudioCache.audioDir(context)
        val wav = File(dir, "encoder-probe.wav").also { created.add(it) }
        val mp3 = File(dir, "encoder-probe.mp3").also { created.add(it) }
        writeSweepWav(wav, seconds = 4.0)
        assertTrue("WAV de test non écrit", wav.length() > 300_000)

        val session = com.arthenica.ffmpegkit.FFmpegKit.execute(
            AudioCache.transcodeCommand(wav.absolutePath, mp3.absolutePath),
        )
        assertTrue(
            "encodage ffmpeg en échec : ${session.failStackTrace ?: session.output}",
            com.arthenica.ffmpegkit.ReturnCode.isSuccess(session.returnCode),
        )
        val stats = mp3Stats(mp3.readBytes())
        assertTrue("aucune trame MP3 lue", stats.frames > 100)
        assertTrue(
            "débit moyen trop bas (${stats.averageBitrate / 1000} kbps) : LAME n'est pas utilisé",
            stats.averageBitrate > 200_000,
        )
        assertEquals("le flux a été rééchantillonné", 44_100, stats.sampleRate)
    }

    private class Mp3Stats(val frames: Int, val averageBitrate: Int, val sampleRate: Int)

    /** Lit les en-têtes de trame MPEG-1 Layer III (aucune dépendance). */
    private fun mp3Stats(bytes: ByteArray): Mp3Stats {
        val bitrates = intArrayOf(0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320)
        val rates = intArrayOf(44100, 48000, 32000)
        var offset = 0
        if (bytes.size > 10 && bytes[0] == 'I'.code.toByte() && bytes[1] == 'D'.code.toByte() && bytes[2] == '3'.code.toByte()) {
            offset = 10 + ((bytes[6].toInt() and 0x7F) shl 21 or ((bytes[7].toInt() and 0x7F) shl 14)
                or ((bytes[8].toInt() and 0x7F) shl 7) or (bytes[9].toInt() and 0x7F))
        }
        var frames = 0
        var bitrateSum = 0
        var sampleRate = 0
        while (offset + 4 <= bytes.size) {
            val b0 = bytes[offset].toInt() and 0xFF
            val b1 = bytes[offset + 1].toInt() and 0xFF
            if (b0 != 0xFF || (b1 and 0xE0) != 0xE0) {
                // Octets de remplissage (tag ID3v1 en fin de fichier) : on sort.
                break
            }
            val b2 = bytes[offset + 2].toInt() and 0xFF
            val version = (b1 shr 3) and 0x03
            val layer = (b1 shr 1) and 0x03
            val bitrateIndex = (b2 shr 4) and 0x0F
            val rateIndex = (b2 shr 2) and 0x03
            if (version != 3 || layer != 1 || bitrateIndex == 0 || bitrateIndex == 0x0F || rateIndex == 3) break
            val bitrate = bitrates[bitrateIndex] * 1000
            val rate = rates[rateIndex]
            val padding = (b2 shr 1) and 0x01
            val length = 144 * bitrate / rate + padding
            if (length <= 0) break
            frames += 1
            bitrateSum += bitrate
            sampleRate = rate
            offset += length
        }
        return Mp3Stats(frames, if (frames == 0) 0 else bitrateSum / frames, sampleRate)
    }

    /** Balayage 200 Hz → 16 kHz + bruit, stéréo 16 bits 44,1 kHz. */
    private fun writeSweepWav(target: File, seconds: Double) {
        val rate = 44_100
        val channels = 2
        val frames = (rate * seconds).toInt()
        val data = ByteArray(frames * channels * 2)
        val random = java.util.Random(1234)
        for (i in 0 until frames) {
            val t = i.toDouble() / rate
            val progress = i.toDouble() / frames
            val left = Math.sin(2.0 * Math.PI * (200.0 + progress * (16_000.0 - 200.0)) * t) * 0.45
            val right = Math.sin(2.0 * Math.PI * (210.0 + progress * (15_800.0 - 210.0)) * t) * 0.45
            // Un canal identique à l'autre donnerait du mid/side trivial : le
            // contenu doit être stéréo pour que le débit obtenu soit comparable
            // à celui d'un morceau.
            val noiseL = (random.nextDouble() - 0.5) * 0.18
            val noiseR = (random.nextDouble() - 0.5) * 0.18
            val sampleL = ((left + noiseL) * 20_000).toInt().coerceIn(-32_768, 32_767)
            val sampleR = ((right + noiseR) * 20_000).toInt().coerceIn(-32_768, 32_767)
            val base = i * 4
            data[base] = (sampleL and 0xFF).toByte()
            data[base + 1] = ((sampleL shr 8) and 0xFF).toByte()
            data[base + 2] = (sampleR and 0xFF).toByte()
            data[base + 3] = ((sampleR shr 8) and 0xFF).toByte()
        }
        val header = java.io.ByteArrayOutputStream()
        fun le32(value: Int) = byteArrayOf(
            (value and 0xFF).toByte(), ((value shr 8) and 0xFF).toByte(),
            ((value shr 16) and 0xFF).toByte(), ((value shr 24) and 0xFF).toByte(),
        )
        fun le16(value: Int) = byteArrayOf((value and 0xFF).toByte(), ((value shr 8) and 0xFF).toByte())
        header.write("RIFF".toByteArray())
        header.write(le32(36 + data.size))
        header.write("WAVEfmt ".toByteArray())
        header.write(le32(16))
        header.write(le16(1))
        header.write(le16(channels))
        header.write(le32(rate))
        header.write(le32(rate * channels * 2))
        header.write(le16(channels * 2))
        header.write(le16(16))
        header.write("data".toByteArray())
        header.write(le32(data.size))
        target.outputStream().use { out ->
            out.write(header.toByteArray())
            out.write(data)
        }
    }
}
