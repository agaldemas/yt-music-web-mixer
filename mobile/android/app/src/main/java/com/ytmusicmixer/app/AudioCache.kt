package com.ytmusicmixer.app

import android.content.Context
import com.arthenica.ffmpegkit.FFmpegKit
import com.arthenica.ffmpegkit.ReturnCode
import com.chaquo.python.Python
import dev.ffmpegkit_maintained.ytdlp.YtDlp
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock

/**
 * On-device replacement for the desktop audio pipeline.
 *
 * yt-dlp (through its Python API, embedded by Chaquopy) resolves the best
 * audio format, the bytes are downloaded, then ffmpeg transcodes them to MP3
 * with a high-quality 256 kbps LAME stream, which is what the web client
 * expects from `/api/audio/:id` (seekable, cacheable, saveable).
 *
 * The encode does not wait for the last byte: the growing yt-dlp file is
 * streamed into a loopback socket that ffmpeg reads as `tcp://`, so download
 * and conversion overlap (on the emulator the encode is 2–3× longer than the
 * download). A truncated or failed stream falls back to the whole-file encode,
 * so a broken pipeline can only cost time, never quality.
 *
 * One lock per track id so two decks asking for the same video share a single
 * extraction instead of racing.
 */
object AudioCache {

    /** Metadata kept in memory for `/api/streams/:id` and `/api/meta/:id`. */
    data class TrackMeta(
        val id: String,
        val title: String,
        val uploader: String,
        val durationSec: Int,
        val thumbnailUrl: String,
        val description: String,
    )

    /** Stage + percentage reported by `/api/progress/:id`. */
    data class Stage(val name: String, val percent: Int)

    /**
     * LAME VBR quality of the cached MP3.
     *
     * Measured on a 128 kbps AAC source decoded back to back (spectral SNR of
     * the re-encode, band by band): q5 — the previous value, copied from the
     * desktop's `--audio-quality 5` — leaves the treble nearly as noisy as the
     * signal (6 dB SNR at 5–10 kHz, 5 dB at 10–16 kHz: the smeared cymbals and
     * dull highs a DJ hears as "degraded"). q0 more than doubles that headroom
     * (17 dB and 16 dB) for a file twice as large (235 vs 118 kbps), which the
     * bounded cache absorbs. The source stream itself is the ceiling: neither
     * setting can restore what the provider's own encode removed.
     */
    private const val MP3_QUALITY = "0"

    /** Bumped whenever [MP3_QUALITY] changes: old files are re-extracted. */
    private const val ENCODER_STAMP = "lame-q0"
    private const val MIN_VALID_BYTES = 2048L

    /** Pinned yt-dlp wheel shipped in `assets/python`; refresh when YouTube breaks it. */
    private const val YT_DLP_WHEEL = "yt_dlp-2026.12.12-py3-none-any.whl"

    /** One lock per (source, id): two decks asking for a track share one run. */
    private val locks = ConcurrentHashMap<String, ReentrantLock>()
    private val stages = ConcurrentHashMap<String, Stage>()
    private val metas = ConcurrentHashMap<String, TrackMeta>()

    @Volatile
    private var pythonReady = false

    fun audioDir(context: Context): File = File(context.cacheDir, "audio").apply { mkdirs() }

    /** Cache key: the same numeric id can exist on both providers. */
    private fun key(source: String, id: String): String =
        if (source == Soundcloud.SOURCE) "sc:$id" else id

    /**
     * YouTube keeps its historical `<id>.mp3` name (existing caches stay valid);
     * SoundCloud is prefixed so a numeric id can never shadow a video id.
     */
    private fun fileName(source: String, id: String): String =
        if (source == Soundcloud.SOURCE) "sc-$id.mp3" else "$id.mp3"

    /** Starts Python and installs the pinned yt-dlp wheel (safe to call often). */
    fun warmUp(context: Context) = ensurePython(context)

    fun mp3File(context: Context, id: String, source: String = "yt"): File =
        File(audioDir(context), fileName(source, id))

    fun isReady(context: Context, id: String, source: String = "yt"): Boolean =
        mp3File(context, id, source).let { it.exists() && it.length() > MIN_VALID_BYTES }

    fun stageOf(id: String, source: String = "yt"): Stage? = stages[key(source, id)]

    fun metaOf(id: String, source: String = "yt"): TrackMeta? = metas[key(source, id)]

    /** Extracts metadata only (no media download) and caches it. */
    fun describe(context: Context, id: String, source: String = "yt"): TrackMeta {
        val cacheKey = key(source, id)
        metas[cacheKey]?.let { return it }
        val extracted = extract(context, id, source)
        metas[cacheKey] = extracted.meta
        return extracted.meta
    }

    /**
     * Blocking: returns the cached MP3, extracting it first when needed.
     * Throws [IllegalStateException] with a user-readable message on failure.
     */
    fun ensure(context: Context, id: String, source: String = "yt"): File {
        invalidateOutdatedCaches(context)
        val file = mp3File(context, id, source)
        if (isReady(context, id, source)) return file

        val cacheKey = key(source, id)
        val lock = locks.getOrPut(cacheKey) { ReentrantLock() }
        lock.lock()
        try {
            if (isReady(context, id, source)) return file

            stages[cacheKey] = Stage("extract", 2)
            var mark = android.os.SystemClock.elapsedRealtime()
            val extracted = extract(context, id, source)
            val extractMs = android.os.SystemClock.elapsedRealtime() - mark
            metas[cacheKey] = extracted.meta

            // yt-dlp downloads far faster than a plain HttpURLConnection (which
            // googlevideo throttles to a crawl): it chunks the ranges itself.
            stages[cacheKey] = Stage("download", 8)
            val dir = audioDir(context)
            val stem = fileName(source, id).removeSuffix(".mp3")
            val prefix = "$stem.src."
            // Stale sources go before the follower starts, or it could stream a
            // leftover file from a previous attempt.
            dir.listFiles { f -> f.name.startsWith(prefix) }?.forEach { it.delete() }

            val target = File(dir, "$stem.tmp.mp3")
            if (target.exists()) target.delete()

            // ffmpeg reads the growing download through a loopback socket, so
            // the encode runs while yt-dlp still fetches: on the emulator the
            // encode (~8.5 s) is the long leg against ~3.5 s of download.
            val stream = PartStream(dir, prefix)
            val encodeError = java.util.concurrent.atomic.AtomicReference<String?>(null)
            val encoder = Thread(
                { encodeError.set(transcodeStreaming("tcp://127.0.0.1:${stream.localPort}", target)) },
                "ytwm-encode",
            )
            val startedAt = android.os.SystemClock.elapsedRealtime()
            encoder.start()
            stream.start()

            val downloaded = try {
                downloadWithYtDlp(context, id, source, extracted) { percent ->
                    stages[cacheKey] = Stage("download", 8 + percent * 62 / 100)
                }
            } catch (t: Throwable) {
                stream.abort()
                encoder.join(5_000)
                target.delete()
                throw t
            }
            val downloadMs = android.os.SystemClock.elapsedRealtime() - startedAt

            stages[cacheKey] = Stage("convert", 72)
            mark = android.os.SystemClock.elapsedRealtime()
            stream.finishAndJoin()
            encoder.join(180_000)
            var convertMs = android.os.SystemClock.elapsedRealtime() - mark
            val piped = encodeError.get() == null &&
                !stream.failed &&
                stream.copied == downloaded.length() &&
                target.exists() && target.length() > MIN_VALID_BYTES
            if (!piped) {
                // A stream that broke mid-way must never leave a truncated MP3
                // in the cache: re-encode the whole file, quality unchanged.
                android.util.Log.w(
                    "AudioCache",
                    "pipeline fallback : ${encodeError.get() ?: stream.failure ?: "flux incomplet"}",
                )
                target.delete()
                mark = android.os.SystemClock.elapsedRealtime()
                transcode(downloaded, target)
                convertMs += android.os.SystemClock.elapsedRealtime() - mark
            }
            downloaded.delete()

            if (!target.exists() || target.length() <= MIN_VALID_BYTES) {
                target.delete()
                throw IllegalStateException("ffmpeg n'a produit aucun MP3 exploitable.")
            }
            android.util.Log.d(
                "AudioCache",
                "cold $cacheKey extract=${extractMs}ms download=${downloadMs}ms convert=${convertMs}ms pipeline=$piped",
            )
            if (file.exists()) file.delete()
            if (!target.renameTo(file)) {
                target.copyTo(file, overwrite = true)
                target.delete()
            }
            return file
        } finally {
            stages.remove(cacheKey)
            lock.unlock()
        }
    }

    /** Deletes cached tracks beyond [keep] files, oldest first. */
    fun prune(context: Context, keep: Int = 12) {
        val files = audioDir(context).listFiles { f -> f.name.endsWith(".mp3") } ?: return
        if (files.size <= keep) return
        files.sortedBy { it.lastModified() }.dropLast(keep).forEach { it.delete() }
    }

    /**
     * Drops the tracks encoded with another LAME quality.
     *
     * Without this, raising [MP3_QUALITY] would only apply to tracks never
     * played before: the phone would keep serving the old, duller MP3s from its
     * cache and the fix would be inaudible for the user who reported it. Files
     * currently being written (`.tmp.mp3`, `.src.*`) are left alone.
     */
    fun invalidateOutdatedCaches(context: Context) {
        val dir = audioDir(context)
        val stamp = File(dir, "encoder.stamp")
        val installed = try { if (stamp.exists()) stamp.readText().trim() else "" } catch (_: Exception) { "" }
        if (installed == ENCODER_STAMP) return
        dir.listFiles { f -> f.name.endsWith(".mp3") && !f.name.contains(".tmp.") }?.forEach { it.delete() }
        try { stamp.writeText(ENCODER_STAMP) } catch (_: Exception) { /* cache is best effort */ }
    }

    // --- extraction -------------------------------------------------------

    private class Extracted(
        val meta: TrackMeta,
        val sizeEstimate: Long,
    )

    /** The URL yt-dlp must resolve for a given provider. */
    private fun mediaUrl(source: String, id: String): String =
        if (source == Soundcloud.SOURCE) Soundcloud.mediaUrl(id) else "https://www.youtube.com/watch?v=$id"

    private fun ensurePython(context: Context) {
        if (pythonReady) return
        synchronized(this) {
            if (pythonReady) return
            val startedAt = android.os.SystemClock.elapsedRealtime()
            YtDlp.init(context)
            installBundledYtDlp(context)
            pythonReady = true
            android.util.Log.d(
                "AudioCache",
                "python init ${android.os.SystemClock.elapsedRealtime() - startedAt}ms",
            )
        }
    }

    /**
     * Puts a recent yt-dlp ahead of the one shipped by the yt-dlp-android AAR.
     *
     * YouTube breaks older extractors within weeks (the bundled 2026.6.9 got
     * "HTTP 403 Forbidden" on every media URL), and the AAR refuses in-app
     * updates, so a pinned wheel is bundled in the APK and imported straight
     * from the zip (zipimport): no extraction, one asset to refresh.
     */
    private fun installBundledYtDlp(context: Context) {
        val dir = File(context.filesDir, "python").apply { mkdirs() }
        val target = File(dir, YT_DLP_WHEEL)
        val stamp = File(dir, "wheel.name")
        val installed = stamp.takeIf { it.exists() }?.readText()
        if (!target.exists() || installed != YT_DLP_WHEEL) {
            context.assets.open("python/$YT_DLP_WHEEL").use { input ->
                FileOutputStream(target).use { output -> input.copyTo(output) }
            }
            stamp.writeText(YT_DLP_WHEEL)
        }

        // Drop any yt_dlp the AAR may have imported, then put the wheel first.
        // Done through the API (no `exec`: Chaquopy cannot build a frame for it
        // from a Java thread and raises "SystemError: frame does not exist").
        val sys = Python.getInstance().getModule("sys")
        val builtins = Python.getInstance().getModule("builtins")
        val modules = sys.get("modules")!!
        // dict_keys is not indexable: wrap it in list() before reading it.
        val stale = builtins.callAttr("list", modules.callAttr("keys")).asList()
            .map { it.toString() }
            .filter { it == "yt_dlp" || it.startsWith("yt_dlp.") }
        stale.forEach { modules.callAttr("__delitem__", it) }
        sys.get("path")!!.callAttr("insert", 0, target.absolutePath)
    }

    private fun extract(context: Context, id: String, source: String = "yt"): Extracted {
        ensurePython(context)
        val python = Python.getInstance()
        val module = python.getModule("yt_dlp")
        val options = python.getModule("builtins").callAttr("dict")
        options.callAttr("__setitem__", "skip_download", true)
        options.callAttr("__setitem__", "quiet", true)
        options.callAttr("__setitem__", "no_warnings", true)
        options.callAttr("__setitem__", "noplaylist", true)
        options.callAttr("__setitem__", "format", "bestaudio/best")
        options.callAttr("__setitem__", "extract_flat", false)

        val json = try {
            val ydl = module.callAttr("YoutubeDL", options)
            val info = ydl.callAttr("extract_info", mediaUrl(source, id), false)
            val sanitized = ydl.callAttr("sanitize_info", info)
            python.getModule("json").callAttr("dumps", sanitized).toString()
        } catch (e: Throwable) {
            throw IllegalStateException("Extraction yt-dlp échouée : ${messageOf(e)}")
        }

        val root = JSONObject(json)
        val url = root.optString("url")
        if (url.isEmpty()) {
            throw IllegalStateException("Aucun flux audio direct renvoyé par yt-dlp.")
        }
        // SoundCloud may only serve a 30 s extract for a track: reject it before
        // downloading, like the desktop server does.
        if (source == Soundcloud.SOURCE) Soundcloud.checkPlayable(root, root.optDouble("duration", 0.0).toInt())

        val meta = TrackMeta(
            id = id,
            title = root.optString("title", ""),
            uploader = root.optString("uploader", root.optString("channel", "")),
            durationSec = root.optInt("duration", 0),
            thumbnailUrl = root.optString("thumbnail", ""),
            description = root.optString("description", ""),
        )
        val sizeEstimate = maxOf(root.optLong("filesize", 0L), root.optLong("filesize_approx", 0L))
        return Extracted(meta, sizeEstimate)
    }

    private fun messageOf(e: Throwable): String {
        val text = (e as? com.chaquo.python.PyException)?.message ?: e.message ?: e.toString()
        return text.lineSequence().lastOrNull { it.isNotBlank() }?.take(300) ?: text.take(300)
    }

    // --- download ---------------------------------------------------------

    /**
     * Downloads the audio through yt-dlp itself.
     *
     * A plain HttpURLConnection gets throttled by googlevideo to a few KB/s on
     * these URLs; yt-dlp requests the ranges in chunks and is ~50x faster here.
     */
    private fun downloadWithYtDlp(
        context: Context,
        id: String,
        source: String,
        extracted: Extracted,
        onPercent: (Int) -> Unit,
    ): File {
        val dir = audioDir(context)
        val prefix = fileName(source, id).removeSuffix(".mp3") + ".src."
        dir.listFiles { f -> f.name.startsWith(prefix) }?.forEach { it.delete() }
        val template = File(dir, "${prefix}%(ext)s").absolutePath

        val python = Python.getInstance()
        val options = python.getModule("builtins").callAttr("dict")
        options.callAttr("__setitem__", "quiet", true)
        options.callAttr("__setitem__", "no_warnings", true)
        options.callAttr("__setitem__", "noplaylist", true)
        options.callAttr(
            "__setitem__",
            "format",
            if (source == Soundcloud.SOURCE) {
                "bestaudio[format_id!*=preview][format_note!*=preview]/bestaudio/best"
            } else {
                "bestaudio/best"
            },
        )
        options.callAttr("__setitem__", "outtmpl", template)
        options.callAttr("__setitem__", "retries", 3)
        options.callAttr("__setitem__", "fragment_retries", 3)
        options.callAttr("__setitem__", "socket_timeout", 20)
        options.callAttr("__setitem__", "concurrent_fragment_downloads", 4)

        // Percent comes from the growing .part file (yt-dlp callbacks cannot be
        // handed to Kotlin cleanly through Chaquopy).
        val expected = extracted.sizeEstimate
        val watcher = Thread {
            try {
                while (!Thread.currentThread().isInterrupted) {
                    val part = dir.listFiles { f -> f.name.startsWith(prefix) }
                        ?.maxByOrNull { it.length() }
                    if (expected > 0 && part != null) {
                        onPercent(((part.length() * 100) / expected).toInt().coerceIn(0, 99))
                    }
                    Thread.sleep(600)
                }
            } catch (_: InterruptedException) {
                // Download finished.
            }
        }
        watcher.isDaemon = true
        watcher.start()

        try {
            val ydl = python.getModule("yt_dlp").callAttr("YoutubeDL", options)
            ydl.callAttr("download", arrayOf(mediaUrl(source, id)))
        } catch (e: Throwable) {
            throw IllegalStateException("Téléchargement audio échoué : ${messageOf(e)}")
        } finally {
            watcher.interrupt()
        }

        val produced = dir.listFiles { f -> f.name.startsWith(prefix) && !f.name.endsWith(".part") }
            ?.filter { it.length() > MIN_VALID_BYTES }
            ?.maxByOrNull { it.length() }
            ?: throw IllegalStateException("Téléchargement audio incomplet.")
        onPercent(100)
        return produced
    }

    // --- live stream -------------------------------------------------------

    /**
     * Feeds the growing yt-dlp file into a loopback socket that ffmpeg reads,
     * so the encode overlaps the download instead of following it.
     *
     * The file is followed through one open descriptor: yt-dlp renames its
     * `.part` when the download ends and the inode keeps working. Closing the
     * socket is what signals the end of stream — without it a stopped writer
     * would look like a stall, not an EOF, and ffmpeg would never finish.
     * Fragment temps (`.part-FragN`) and the `.ytdl` sidecar are ignored:
     * reading them would interleave fragments in the wrong order.
     */
    private class PartStream(
        private val dir: File,
        private val prefix: String,
    ) : Thread("ytwm-audio-stream") {

        private val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))

        /** Port ffmpeg must connect to, known before the thread starts. */
        val localPort: Int = server.localPort

        @Volatile private var downloadDone = false
        @Volatile private var aborted = false
        @Volatile var copied = 0L
            private set

        /** User-readable reason the feed broke, if it did. */
        @Volatile var failure: String? = null
            private set

        val failed: Boolean get() = failure != null

        /** Waits for the last byte to be handed over, then ends the stream. */
        fun finishAndJoin(timeoutMs: Long = 60_000) {
            downloadDone = true
            join(timeoutMs)
            if (isAlive) {
                failure = failure ?: "flux non terminé"
                abort()
            }
        }

        fun abort() {
            aborted = true
            try { server.close() } catch (_: Exception) { /* already closed */ }
            interrupt()
        }

        override fun run() {
            var socket: java.net.Socket? = null
            try {
                // ffmpeg starts at once, but a broken native start must not
                // hold the request forever.
                server.soTimeout = 30_000
                val accepted = server.accept()
                socket = accepted
                accepted.tcpNoDelay = true
                val out = accepted.getOutputStream()
                val buffer = ByteArray(64 * 1024)
                var source: RandomAccessFile? = null
                while (!aborted) {
                    if (source == null) {
                        val part = dir.listFiles { f ->
                            f.name.startsWith(prefix) &&
                                !f.name.contains(".part-Frag") &&
                                !f.name.endsWith(".ytdl")
                        }?.maxByOrNull { it.length() }
                        if (part != null && part.length() > 0) {
                            source = RandomAccessFile(part, "r")
                        } else {
                            if (downloadDone) break
                            Thread.sleep(10)
                            continue
                        }
                    }
                    val file = source
                    val length = file.length()
                    if (length < copied) {
                        failure = "le fichier source a rétréci"
                        return
                    }
                    if (copied < length) {
                        file.seek(copied)
                        var read = file.read(buffer)
                        while (read > 0) {
                            out.write(buffer, 0, read)
                            copied += read
                            read = file.read(buffer)
                        }
                        out.flush()
                    } else if (downloadDone) {
                        break
                    } else {
                        Thread.sleep(10)
                    }
                }
            } catch (t: Throwable) {
                if (!aborted) failure = t.message ?: t.toString()
            } finally {
                try { socket?.shutdownOutput() } catch (_: Exception) { /* closed */ }
                try { socket?.close() } catch (_: Exception) { /* closed */ }
                try { server.close() } catch (_: Exception) { /* closed */ }
            }
        }
    }

    // --- ffmpeg -----------------------------------------------------------

    /**
     * ffmpeg arguments of the MP3 encode.
     *
     * Kept as a pure builder so the settings the user actually hears are pinned
     * by a test, not only by a comment: no `-ar`/`-ac` either, since forcing
     * 44.1 kHz stereo would resample a 48 kHz stream for nothing.
     */
    internal fun transcodeCommand(sourcePath: String, targetPath: String, streaming: Boolean = false): String = buildString {
        append("-hide_banner -nostdin -y")
        // Bounded probe on a live stream: the demuxer reads `probesize` bytes
        // before the first encoded frame comes out, so a 1 MB probe silently
        // spends the whole download in the probe loop (measured 14:52:08).
        if (streaming) append(" -probesize 32768 -analyzeduration 100000 -rw_timeout 30000000")
        append(" -i ")
        append(quoteArg(sourcePath))
        append(" -vn -codec:a libmp3lame -q:a ")
        append(MP3_QUALITY)
        append(" -id3v2_version 3 ")
        append(quoteArg(targetPath))
    }

    /**
     * Encodes from a live stream (the growing download, served as `tcp://`).
     * Returns null on success, else a readable reason. Cancels ffmpeg on
     * timeout so a stalled stream cannot wedge the request thread.
     */
    private fun transcodeStreaming(input: String, target: File, timeoutSec: Long = 180): String? {
        val done = CountDownLatch(1)
        val error = java.util.concurrent.atomic.AtomicReference<String?>(null)
        val session = FFmpegKit.executeAsync(transcodeCommand(input, target.absolutePath, streaming = true)) { finished ->
            if (!ReturnCode.isSuccess(finished.returnCode)) {
                error.set((finished.failStackTrace ?: finished.output ?: "").takeLast(400))
            }
            done.countDown()
        }
        if (!done.await(timeoutSec, TimeUnit.SECONDS)) {
            FFmpegKit.cancel(session.sessionId)
            return "ffmpeg interrompu après $timeoutSec s"
        }
        return error.get()
    }

    private fun transcode(source: File, target: File) {
        val session = FFmpegKit.execute(transcodeCommand(source.absolutePath, target.absolutePath))
        if (!ReturnCode.isSuccess(session.returnCode)) {
            val detail = (session.failStackTrace ?: session.output ?: "").takeLast(400)
            throw IllegalStateException("Conversion MP3 échouée : $detail")
        }
    }

    private fun quoteArg(value: String): String = "\"" + value.replace("\"", "\\\"") + "\""

    // --- loop export ------------------------------------------------------

    /** One-hour, 20-file cap on rendered loop extracts (they are reproducible). */
    private const val LOOP_KEEP = 20
    private const val LOOP_MAX_AGE_MS = 60 * 60 * 1000L

    fun loopDir(context: Context): File = File(context.cacheDir, "loops").apply { mkdirs() }

    /**
     * Cuts `[startSec, endSec]` out of a cached MP3 with the same ffmpeg
     * arguments as the desktop server (`-c copy`, no muxing metadata), so a
     * loop exported on the phone matches the one exported on the Mac.
     * The result is cached under the bounds: re-exporting reuses the file.
     */
    fun cutLoop(context: Context, source: File, startSec: Double, endSec: Double): File {
        val dir = loopDir(context)
        pruneLoops(dir)
        val stem = source.nameWithoutExtension
        val target = File(dir, "$stem-%08.2f-%08.2f.mp3".format(startSec, endSec))
        if (target.exists() && target.length() > MIN_VALID_BYTES) return target
        val command = buildString {
            append("-hide_banner -nostdin -y -ss ").append(startSec)
            append(" -i ").append(quoteArg(source.absolutePath))
            append(" -t ").append(endSec - startSec)
            append(" -c copy -map_metadata -1 -write_xing 0 ")
            append(quoteArg(target.absolutePath))
        }
        val session = FFmpegKit.execute(command)
        if (!ReturnCode.isSuccess(session.returnCode) || !target.exists() || target.length() <= MIN_VALID_BYTES) {
            target.delete()
            val detail = (session.failStackTrace ?: session.output ?: "").takeLast(400)
            throw IllegalStateException("Découpe audio échouée : $detail")
        }
        return target
    }

    private fun pruneLoops(dir: File) {
        val files = dir.listFiles()?.filter { it.name.endsWith(".mp3") } ?: return
        val oldest = System.currentTimeMillis() - LOOP_MAX_AGE_MS
        files.filter { it.lastModified() < oldest }.forEach { it.delete() }
        val remaining = dir.listFiles()?.filter { it.name.endsWith(".mp3") } ?: return
        if (remaining.size <= LOOP_KEEP) return
        remaining.sortedBy { it.lastModified() }.dropLast(LOOP_KEEP).forEach { it.delete() }
    }
}
