package com.ytmusicmixer.app

import android.content.Context
import android.content.pm.PackageManager
import android.content.res.AssetManager
import android.os.Build
import android.os.ParcelFileDescriptor
import org.json.JSONObject
import fi.iki.elonen.NanoHTTPD
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.URL
import java.security.SecureRandom
import java.util.UUID

/**
 * Loopback HTTP server embedded in the APK.
 *
 * It serves the bundled web app (`assets/web`) and the `/api/…` routes that the
 * web client calls in relative form, so the existing frontend runs unchanged
 * against an on-device backend instead of the desktop Express server.
 *
 * Bound to 127.0.0.1 only: nothing outside the device (and nothing outside the
 * app sandbox, since no other app can reach an unexported loopback listener of a
 * different UID on modern Android) can call it.
 */
class LocalServer(
    private val context: Context,
    private val port: Int = PORT,
) : NanoHTTPD(HOST, port) {

    companion object {
        const val HOST = "127.0.0.1"
        const val PORT = 18734
        private const val WEB_ROOT = "web"

        /** Unofficial Shazam endpoint the desktop server uses too. */
        private const val SHAZAM_URL = "https://amp.shazam.com/discovery/v5/en/US/iphone/-/tag/"
        private const val SHAZAM_QUERY =
            "sync=true&webv3=true&sampling=true&connected=&shazamapiversion=v3&sharehub=true&video=v3"
        private const val SHAZAM_SIGNATURE_PREFIX = "data:audio/vnd.shazam.sig;base64,"
        private const val SHAZAM_USER_AGENT =
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15"
        /** A real 12 s signature is ~6 k base64 chars; anything huge is refused. */
        private const val MAX_SIGNATURE_CHARS = 200_000
        private const val MAX_SHAZAM_BYTES = 2 * 1024 * 1024
        /** Cap on a file the page uploads back (tagged MP3, cached track, loop). */
        private const val MAX_SAVE_BYTES = 64L * 1024 * 1024
        /** Same 16 MiB artwork ceiling as the desktop server (`MAX_ARTWORK_BYTES`). */
        private const val MAX_ARTWORK_FETCH = 16L * 1024 * 1024

        private val MIME = mapOf(
            "html" to "text/html; charset=utf-8",
            "js" to "text/javascript; charset=utf-8",
            "mjs" to "text/javascript; charset=utf-8",
            "css" to "text/css; charset=utf-8",
            "json" to "application/json; charset=utf-8",
            "svg" to "image/svg+xml",
            "png" to "image/png",
            "jpg" to "image/jpeg",
            "jpeg" to "image/jpeg",
            "gif" to "image/gif",
            "webp" to "image/webp",
            "ico" to "image/x-icon",
            "mp3" to "audio/mpeg",
            "wav" to "audio/wav",
            "ogg" to "audio/ogg",
            "m4a" to "audio/mp4",
            "woff" to "font/woff",
            "woff2" to "font/woff2",
            "ttf" to "font/ttf",
            "map" to "application/json; charset=utf-8",
            // Shazam signature engine bundled under `web/vendor/shazamio-core`.
            "wasm" to "application/wasm",
        )
    }

    /** Per-launch token, mirrored by `GET /api/session` (same contract as the desktop server). */
    val token: String = ByteArray(24).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }

    /**
     * Never gzip a HEAD response.
     *
     * NanoHTTPD 2.3.1 writes the gzip body even for HEAD (no request-method
     * check in `sendBody`), and `fetch(..., {method: 'HEAD'})` — which the web
     * client uses on `/api/download-ready/:id` — never reads it. The leftover
     * bytes stay in the keep-alive connection and corrupt the next response.
     */
    override fun useGzipWhenAccepted(r: Response): Boolean =
        r.requestMethod != Method.HEAD && super.useGzipWhenAccepted(r)

    override fun serve(session: IHTTPSession): Response {
        val rawPath = session.uri.substringBefore('?')
        android.util.Log.d("LocalServer", "${session.method} $rawPath")
        MobileFolderStore.initialize(context)
        return try {
            when {
                rawPath == "/api/session" -> json(Response.Status.OK, """{"token":"$token"}""")
                rawPath == "/api/health" || rawPath == "/api/ready" -> json(
                    Response.Status.OK,
                    // `dependencies.ytDlp` is what makes the web client offer the
                    // SoundCloud mode: search and resolution go through yt-dlp.
                    // `capabilities.shazamLookup` tells the identification popup to
                    // build the Shazam signature in the page (wasm) and post it to
                    // `/api/shazam-lookup`; the desktop server answers `/api/identify`
                    // itself and must not advertise it.
                    """{"ok":true,"ready":true,"port":$port,"host":"$HOST",""" +
                        """"app":${appInfo()},""" +
                        """"capabilities":{"metadata":true,"audio":true,"soundcloud":true,"shazamLookup":true,"saveLocal":true,"writeTags":true,"scPreviewBatch":${Soundcloud.PREVIEW_BATCH_MAX}},""" +
                        """"dependencies":{"ytDlp":true,"ffmpeg":true}}""",
                )
                rawPath == "/api/config" -> json(Response.Status.OK, """{"maxTrackDurationSec":0,"scratchMaxDurationSec":600}""")
                rawPath == "/api/queue" -> json(
                    Response.Status.OK,
                    """{"ok":true,"count":0,"maxEntries":50,"totals":{"durationSec":0,"cached":0,"downloading":0,"unresolved":0},"items":[]}""",
                )
                rawPath == "/api/msg/list" -> json(Response.Status.OK, """{"ok":true,"head":null,"pending":0}""")
                // Touche du casque : la page relève la file elle-même. Un
                // JavaScript injecté depuis React Native n'est exécuté qu'au
                // retour au premier plan, alors qu'un relevé par la page
                // fonctionne aussi page cachée.
                rawPath == "/api/mobile/command" -> json(
                    Response.Status.OK,
                    PlaybackService.takePendingCommand()?.let { """{"command":"$it"}""" } ?: """{"command":null}""",
                )
                rawPath == "/api/library" -> json(Response.Status.OK, """{"configured":false,"name":"","audio":true}""")
                rawPath == "/api/mobile-folder" -> mobileFolder(session)
                rawPath == "/api/mobile-folder/file" -> mobileFolderFile(session)
                rawPath == "/api/mobile-folder/playlist" -> mobileFolderWritePlaylist(session)
                rawPath == "/api/mobile-folder/write" -> mobileFolderWrite(session)
                rawPath == "/api/mobile-save" -> mobileSave(session)
                rawPath == "/api/mobile-artwork" -> mobileArtwork(session)
                rawPath == "/api/shazam-lookup" -> shazamLookup(session)
                rawPath == "/api/msg/events" -> newFixedLengthResponse(Response.Status.NO_CONTENT, "text/plain", "")
                rawPath == "/api/sc/prefetch-flags" -> scPreviewFlags(session)
                rawPath == "/api/sc/search" -> scSearch(session)
                rawPath == "/api/sc/resolve" -> scResolve(session)
                rawPath.startsWith("/api/sc/streams/") -> scStreams(rawPath.removePrefix("/api/sc/streams/"))
                rawPath.startsWith("/api/streams/") -> streams(rawPath.removePrefix("/api/streams/"))
                rawPath.startsWith("/api/meta/") -> meta(rawPath.removePrefix("/api/meta/"))
                rawPath.startsWith("/api/video-info/") -> videoInfo(rawPath.removePrefix("/api/video-info/"))
                rawPath.startsWith("/api/progress/") ->
                    progress(rawPath.removePrefix("/api/progress/"), sourceOf(session))
                rawPath.startsWith("/api/download-ready/") ->
                    downloadReady(rawPath.removePrefix("/api/download-ready/"), sourceOf(session))
                rawPath.startsWith("/api/prepare/") ->
                    prepare(rawPath.removePrefix("/api/prepare/"), sourceOf(session))
                rawPath.startsWith("/api/audio/") ->
                    serveAudio(session, rawPath.removePrefix("/api/audio/"), sourceOf(session))
                rawPath.startsWith("/api/download/") ->
                    downloadMp3(session, rawPath.removePrefix("/api/download/"), sourceOf(session))
                rawPath.startsWith("/api/") -> json(
                    Response.Status.NOT_IMPLEMENTED,
                    """{"error":"not_implemented","route":"$rawPath"}""",
                )
                else -> serveAsset(session, rawPath)
            }
        } catch (e: FileNotFoundException) {
            json(Response.Status.NOT_FOUND, """{"error":"not_found","path":"$rawPath"}""")
        } catch (e: IllegalArgumentException) {
            // normalize() refuses ".." this way; answer like any missing asset
            // instead of letting the exception kill the connection.
            json(Response.Status.NOT_FOUND, """{"error":"not_found","path":"$rawPath"}""")
        } catch (e: IOException) {
            json(Response.Status.INTERNAL_ERROR, """{"error":"io_error"}""")
        }
    }

    private fun serveAsset(session: IHTTPSession, rawPath: String): Response {
        val relative = normalize(rawPath)
        val assetPath = "$WEB_ROOT/$relative"
        val assets: AssetManager = context.assets

        val length = assetLength(assets, assetPath)
        if (length < 0) throw FileNotFoundException(rawPath)

        val mime = MIME[assetPath.substringAfterLast('.', "").lowercase()] ?: "application/octet-stream"
        val headers = mutableMapOf(
            "Access-Control-Allow-Origin" to "*",
            "Accept-Ranges" to "bytes",
            "Cache-Control" to "no-cache",
        )

        val range = session.headers["range"]
        if (range != null && length > 0) {
            val parsed = parseRange(range, length)
            if (parsed != null) {
                val (start, end) = parsed
                val chunk = end - start + 1
                headers["Content-Range"] = "bytes $start-$end/$length"
                val stream = assets.open(assetPath).also { it.skipFully(start) }
                return newFixedLengthResponse(Response.Status.PARTIAL_CONTENT, mime, stream, chunk).apply {
                    headers.forEach { (k, v) -> addHeader(k, v) }
                }
            }
        }

        // A HEAD response must advertise the real size while sending no body:
        // the declared length drives the Content-Length header, and the empty
        // stream is what actually gets written.
        val body: InputStream = if (session.method == Method.HEAD) ByteArrayInputStream(ByteArray(0)) else assets.open(assetPath)
        return newFixedLengthResponse(Response.Status.OK, mime, body, length).apply {
            headers.forEach { (k, v) -> addHeader(k, v) }
        }
    }

    private fun json(status: Response.Status, payload: String): Response =
        newFixedLengthResponse(status, "application/json; charset=utf-8", payload).apply {
            addHeader("Cache-Control", "no-store")
            addHeader("Access-Control-Allow-Origin", "*")
        }

    /** Same body/headers for the statuses NanoHTTPD's enum lacks (413). */
    private fun json(status: Response.IStatus, payload: String): Response =
        newFixedLengthResponse(status, "application/json; charset=utf-8", payload).apply {
            addHeader("Cache-Control", "no-store")
            addHeader("Access-Control-Allow-Origin", "*")
        }

    /**
     * `app` block of `/api/health`: the installed APK's own coordinates, read
     * from the package manager rather than hardcoded here. `versionName` /
     * `versionCode` come from the repository root `package.json` through
     * `app/build.gradle`, so the APK and the web page it serves always agree.
     * The About window (`js/about.js`) renders these rows.
     */
    private fun appInfo(): String {
        val manager = context.packageManager
        val info = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                manager.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                manager.getPackageInfo(context.packageName, 0)
            }
        } catch (error: Exception) {
            null
        }
        val versionName = JSONObject.quote(info?.versionName ?: "")
        val versionCode = if (info == null) 0L else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode
        } else {
            @Suppress("DEPRECATION")
            info.versionCode.toLong()
        }
        val name = JSONObject.quote(
            info?.applicationInfo?.let { manager.getApplicationLabel(it).toString() } ?: "YT Music Web Mixer",
        )
        return """{"name":$name,"version":$versionName,"build":$versionCode,"platform":"android"}"""
    }

    // --- audio pipeline routes -------------------------------------------

    private val VIDEO_ID = Regex("^[A-Za-z0-9_-]{11}$")

    /** NanoHTTPD has no 502 in its enum; the client expects a gateway error here. */
    private val BAD_GATEWAY: Response.IStatus = object : Response.IStatus {
        override fun getRequestStatus(): Int = 502
        override fun getDescription(): String = "502 Bad Gateway"
    }

    /** Same gap for 429 and 504: the identification popup maps both codes. */
    private val TOO_MANY_REQUESTS: Response.IStatus = object : Response.IStatus {
        override fun getRequestStatus(): Int = 429
        override fun getDescription(): String = "429 Too Many Requests"
    }

    private val GATEWAY_TIMEOUT: Response.IStatus = object : Response.IStatus {
        override fun getRequestStatus(): Int = 504
        override fun getDescription(): String = "504 Gateway Timeout"
    }

    private fun gatewayError(payload: String): Response =
        newFixedLengthResponse(BAD_GATEWAY, "application/json; charset=utf-8", payload).apply {
            addHeader("Cache-Control", "no-store")
        }

    /** `?src=sc` selects SoundCloud, everything else stays YouTube. */
    private fun sourceOf(session: IHTTPSession): String =
        if (session.parms["src"] == Soundcloud.SOURCE) Soundcloud.SOURCE else "yt"

    private fun validId(id: String, source: String): Boolean =
        if (source == Soundcloud.SOURCE) Soundcloud.ID.matches(id) else VIDEO_ID.matches(id)

    private fun streams(id: String): Response {
        if (!VIDEO_ID.matches(id)) return invalidId()
        return try {
            val meta = AudioCache.describe(context, id)
            json(
                Response.Status.OK,
                buildString {
                    append("{\"title\":").append(quote(meta.title))
                    append(",\"duration\":").append(meta.durationSec)
                    append(",\"thumbnailUrl\":").append(quote(meta.thumbnailUrl))
                    append(",\"uploader\":").append(quote(meta.uploader))
                    append(",\"proxyUrl\":\"\",\"views\":0,\"uploadDate\":\"\"")
                    append(",\"description\":").append(quote(meta.description.take(4000)))
                    append(",\"audioAvailable\":true")
                    append(",\"audioStreams\":[{\"url\":\"/api/audio/").append(id)
                    append("\",\"format\":\"MP3\",\"bitrate\":256,\"mimeType\":\"audio/mpeg\",\"videoOnly\":false}]")
                    append(",\"videoStreams\":[]}")
                },
            )
        } catch (e: Throwable) {
            gatewayError("""{"error":${quote(messageOf(e))},"code":"extract"}""")
        }
    }

    private fun meta(id: String): Response {
        if (!VIDEO_ID.matches(id)) return invalidId()
        return try {
            val meta = AudioCache.describe(context, id)
            json(
                Response.Status.OK,
                buildString {
                    append("{\"id\":").append(quote(id))
                    append(",\"title\":").append(quote(meta.title))
                    append(",\"uploader\":").append(quote(meta.uploader))
                    append(",\"duration\":").append(meta.durationSec)
                    append(",\"thumbnailUrl\":").append(quote(meta.thumbnailUrl))
                    append(",\"description\":").append(quote(meta.description.take(4000)))
                    append(",\"views\":0,\"uploadDate\":\"\"}")
                },
            )
        } catch (e: Throwable) {
            gatewayError("""{"error":${quote(messageOf(e))},"code":"extract"}""")
        }
    }

    private fun videoInfo(id: String): Response {
        if (!VIDEO_ID.matches(id)) return invalidId()
        return try {
            val meta = AudioCache.metaOf(id) ?: AudioCache.describe(context, id)
            json(
                Response.Status.OK,
                """{"title":${quote(meta.title)},"uploader":${quote(meta.uploader)},"thumbnailUrl":${quote(meta.thumbnailUrl)}}""",
            )
        } catch (e: Throwable) {
            json(Response.Status.NOT_FOUND, """{"error":"Titre indisponible."}""")
        }
    }

    private fun progress(id: String, source: String): Response {
        if (!validId(id, source)) return invalidId()
        val stage = AudioCache.stageOf(id, source)
        val body = buildString {
            append("{\"videoId\":").append(quote(id))
            append(",\"ready\":").append(AudioCache.isReady(context, id, source))
            append(",\"progress\":")
            if (stage == null) {
                append("null")
            } else {
                append("{\"stage\":").append(quote(stage.name))
                append(",\"percent\":").append(stage.percent).append("}")
            }
            append("}")
        }
        return json(Response.Status.OK, body)
    }

    private fun downloadReady(id: String, source: String): Response {
        if (!validId(id, source)) return invalidId()
        return if (AudioCache.isReady(context, id, source)) {
            newFixedLengthResponse(Response.Status.OK, "text/plain", "")
        } else {
            newFixedLengthResponse(Response.Status.NO_CONTENT, "text/plain", "")
        }
    }

    /** Warm the cache without streaming (the client preloads the next track). */
    private fun prepare(id: String, source: String): Response {
        if (!validId(id, source)) return invalidId()
        if (!AudioCache.isReady(context, id, source) && AudioCache.stageOf(id, source) == null) {
            Thread {
                try {
                    AudioCache.ensure(context, id, source)
                    AudioCache.prune(context)
                } catch (_: Throwable) {
                    // Failures surface through /api/progress; nothing to report here.
                }
            }.start()
        }
        return json(Response.Status.ACCEPTED, """{"queued":true}""")
    }

    private fun serveAudio(session: IHTTPSession, id: String, source: String): Response {
        if (!validId(id, source)) return invalidId()
        val file = try {
            AudioCache.ensure(context, id, source)
        } catch (e: Throwable) {
            return gatewayError("""{"error":${quote(messageOf(e))},"code":"extract"}""")
        }
        return serveFile(session, file, "audio/mpeg", null)
    }

    private fun downloadMp3(session: IHTTPSession, id: String, source: String): Response {
        if (!validId(id, source)) return invalidId()
        val cached = try {
            AudioCache.ensure(context, id, source)
        } catch (e: Throwable) {
            return gatewayError("""{"error":${quote(messageOf(e))},"code":"extract"}""")
        }
        // `?in=&out=` exports one cue-bounded loop, exactly like the desktop
        // route: the extract is cut, never the cache entry.
        val start = session.parms["in"]?.toDoubleOrNull()
        val end = session.parms["out"]?.toDoubleOrNull()
        val file = if (start != null && end != null && end > start + 0.05) {
            try {
                AudioCache.cutLoop(context, cached, start, end)
            } catch (e: Throwable) {
                return json(Response.Status.INTERNAL_ERROR, """{"error":${quote(messageOf(e))},"code":"cut"}""")
            }
        } else cached
        val name = AudioCache.metaOf(id, source)?.title?.replace(Regex("[^A-Za-z0-9 _-]"), "").orEmpty()
        val safe = if (name.isBlank()) id else name
        return serveFile(session, file, "audio/mpeg", "$safe.mp3")
    }

    private fun invalidId(): Response =
        json(Response.Status.BAD_REQUEST, """{"error":"videoId invalide."}""")

    private fun mobileFolder(session: IHTTPSession): Response {
        if (!MobileFolderStore.isSelected()) {
            return json(Response.Status.OK, """{"configured":false,"name":"","files":[]}""")
        }
        // Sonde hors fil principal (worker NanoHTTPD) : elle publie l'état réel
        // du volume pour la page, sans bloquer le démarrage de l'activité.
        MobileFolderStore.probe(context)
        if (session.parms["refresh"] == "1") MobileFolderStore.refresh(context)
        val files = MobileFolderStore.entries()
        val body = buildString {
            append("{\"configured\":true,\"name\":${quote(MobileFolderStore.name())},\"reachable\":${MobileFolderStore.reachable},\"files\":[")
            files.forEachIndexed { index, entry ->
                if (index > 0) append(',')
                append("{\"path\":${quote(entry.path)},\"name\":${quote(entry.name)},\"size\":${entry.size}}")
            }
            append("]}")
        }
        return json(Response.Status.OK, body)
    }

    private fun mobileFolderWritePlaylist(session: IHTTPSession): Response {
        if (session.method != Method.POST) {
            return json(Response.Status.METHOD_NOT_ALLOWED, """{"error":"method_not_allowed"}""")
        }
        val body = mutableMapOf<String, String>()
        try { session.parseBody(body) } catch (e: Exception) {
            return json(Response.Status.BAD_REQUEST, """{"error":"invalid_body"}""")
        }
        val raw = body["postData"] ?: return json(Response.Status.BAD_REQUEST, """{"error":"missing_body"}""")
        val text = try { JSONObject(raw).getString("text") } catch (_: Exception) {
            return json(Response.Status.BAD_REQUEST, """{"error":"invalid_playlist"}""")
        }
        return try {
            if (!MobileFolderStore.writePlaylist(context, text)) {
                json(Response.Status.FORBIDDEN, """{"error":"folder_not_writable"}""")
            } else {
                json(Response.Status.OK, """{"ok":true}""")
            }
        } catch (e: Exception) {
            json(Response.Status.INTERNAL_ERROR, """{"error":"playlist_write_failed"}""")
        }
    }

    // --- device writes (Save local, identification) ------------------------

    /** 413 is missing from NanoHTTPD's enum; the client maps it to « trop gros ». */
    private val PAYLOAD_TOO_LARGE: Response.IStatus = object : Response.IStatus {
        override fun getRequestStatus(): Int = 413
        override fun getDescription(): String = "413 Payload Too Large"
    }

    /**
     * Saves a file the page built (cached MP3, tagged MP3, loop extract).
     *
     * Where: the SAF folder the user picked for local tracks when there is
     * one — that is the folder they browse from the app — otherwise the shared
     * Downloads collection. `replace`, when present, is the entry the new file
     * supersedes (renaming an identified track), so the old document goes.
     */
    private fun mobileSave(session: IHTTPSession): Response {
        if (session.method != Method.POST) {
            return json(Response.Status.METHOD_NOT_ALLOWED, """{"error":"method_not_allowed"}""")
        }
        val name = session.parms["name"]
            ?: return json(Response.Status.BAD_REQUEST, """{"error":"missing_name","code":"invalid-request"}""")
        val bytes = readUpload(session)
            ?: return json(PAYLOAD_TOO_LARGE, """{"error":"upload_too_large","code":"upload-too-large"}""")
        if (MobileFolderStore.isSelected()) {
            val written = MobileFolderStore.writeAudio(context, name, bytes, session.parms["replace"])
            if (written != null) {
                return json(
                    Response.Status.OK,
                    """{"ok":true,"target":"folder","path":${quote(written.path)},""" +
                        """"name":${quote(written.name)},"size":${written.size}}""",
                )
            }
        }
        val location = MobileFolderStore.saveToDownloads(context, name, bytes)
            ?: return json(Response.Status.INTERNAL_ERROR, """{"error":"save_failed","code":"save-failed"}""")
        return json(
            Response.Status.OK,
            """{"ok":true,"target":"downloads","location":${quote(location)},"name":${quote(name)}}""",
        )
    }

    /**
     * Writes bytes into the selected folder under `name`, deleting `replace`.
     * A renaming write has to stay in the same sub-directory, so it needs the
     * folder — there is no Downloads fallback here.
     */
    private fun mobileFolderWrite(session: IHTTPSession): Response {
        if (session.method != Method.POST) {
            return json(Response.Status.METHOD_NOT_ALLOWED, """{"error":"method_not_allowed"}""")
        }
        if (!MobileFolderStore.isSelected()) {
            return json(Response.Status.CONFLICT, """{"error":"folder_not_selected","code":"folder-missing"}""")
        }
        val name = session.parms["name"]
            ?: return json(Response.Status.BAD_REQUEST, """{"error":"missing_name","code":"invalid-request"}""")
        val bytes = readUpload(session)
            ?: return json(PAYLOAD_TOO_LARGE, """{"error":"upload_too_large","code":"upload-too-large"}""")
        val written = MobileFolderStore.writeAudio(context, name, bytes, session.parms["replace"])
            ?: return json(Response.Status.INTERNAL_ERROR, """{"error":"write_failed","code":"save-failed"}""")
        return json(
            Response.Status.OK,
            """{"ok":true,"target":"folder","path":${quote(written.path)},""" +
                """"name":${quote(written.name)},"size":${written.size}}""",
        )
    }

    /**
     * Reads one binary request body (a tagged MP3 can be tens of megabytes:
     * `parseBody` is text-only, so the stream is consumed directly).
     * `null` means "missing or over the cap"; the caller answers 413/400.
     */
    private fun readUpload(session: IHTTPSession): ByteArray? {
        val size = session.headers["content-length"]?.toLongOrNull() ?: -1L
        if (size <= 0 || size > MAX_SAVE_BYTES) return null
        val out = ByteArrayOutputStream(if (size < 1048576L) size.toInt() else 1048576)
        val buffer = ByteArray(64 * 1024)
        var remaining = size
        val input = session.inputStream
        while (remaining > 0) {
            val read = input.read(buffer, 0, minOf(remaining, buffer.size.toLong()).toInt())
            if (read <= 0) break
            out.write(buffer, 0, read)
            remaining -= read
        }
        return if (remaining > 0) null else out.toByteArray()
    }

    /**
     * Fetches a cover image for the page.
     *
     * The identification popup shows artwork URLs from Shazam (or one pasted by
     * the user) and must embed the bytes in the ID3 tag. `fetch()` from the
     * page would need CORS from `mzstatic.com`; the loopback server has no such
     * limit. Bound to https, image content types only, and 16 MiB — the same
     * artwork cap as the desktop server.
     */
    private fun mobileArtwork(session: IHTTPSession): Response {
        val raw = session.parms["url"]
            ?: return json(Response.Status.BAD_REQUEST, """{"error":"missing_url","code":"invalid-artwork"}""")
        val url = try { URL(raw) } catch (_: Exception) {
            return json(Response.Status.BAD_REQUEST, """{"error":"invalid_url","code":"invalid-artwork"}""")
        }
        if (!url.protocol.equals("https", ignoreCase = true)) {
            return json(Response.Status.BAD_REQUEST, """{"error":"https_required","code":"invalid-artwork"}""")
        }
        var connection: HttpURLConnection? = null
        return try {
            connection = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 10_000
                readTimeout = 20_000
                instanceFollowRedirects = true
                setRequestProperty("User-Agent", SHAZAM_USER_AGENT)
            }
            val status = connection.responseCode
            if (status != 200) {
                return gatewayError("""{"error":"artwork_http_$status","code":"invalid-artwork"}""")
            }
            val type = (connection.contentType ?: "").substringBefore(';').trim().lowercase()
            if (!type.startsWith("image/")) {
                return json(Response.Status.BAD_REQUEST, """{"error":"not_an_image","code":"invalid-artwork"}""")
            }
            val bytes = connection.inputStream.use { readCapped(it, MAX_ARTWORK_FETCH.toInt()) }
            if (bytes.isEmpty()) {
                return gatewayError("""{"error":"empty_artwork","code":"invalid-artwork"}""")
            }
            if (bytes.size >= MAX_ARTWORK_FETCH) {
                return json(PAYLOAD_TOO_LARGE, """{"error":"artwork_too_large","code":"invalid-artwork"}""")
            }
            newFixedLengthResponse(
                Response.Status.OK,
                type,
                ByteArrayInputStream(bytes),
                bytes.size.toLong(),
            ).apply { addHeader("Cache-Control", "no-store") }
        } catch (e: IOException) {
            gatewayError("""{"error":${quote(messageOf(e))},"code":"invalid-artwork"}""")
        } finally {
            connection?.disconnect()
        }
    }

    /** Streams a selected SAF audio file without copying it into app storage. */
    private fun mobileFolderFile(session: IHTTPSession): Response {
        val path = session.parms["path"] ?: return json(Response.Status.BAD_REQUEST, """{"error":"missing_path"}""")
        if (!MobileFolderStore.isSelected()) {
            return json(Response.Status.NOT_FOUND, """{"error":"not_found"}""")
        }
        // `open` rouvre le document et relit sa taille : une clé USB démontée
        // puis remontée laisse une taille et un identifiant périmés dans le
        // dernier scan, ce qui tronquait le flux ou répondait 404 pour toujours.
        val opened = MobileFolderStore.open(context, path)
        if (opened == null) {
            // Dossier injoignable (clé démontée) vs fichier retiré du dossier :
            // un 404 laissait la page accuser le morceau, un 410 lui demande de
            // signaler la clé. La racine répond encore ? alors c'est le fichier.
            val alive = MobileFolderStore.probe(context)
            return if (alive) {
                json(Response.Status.NOT_FOUND, """{"error":"not_found","code":"not_found"}""")
            } else {
                json(Response.Status.GONE, """{"error":"folder-unreachable","code":"folder-unreachable"}""")
            }
        }
        val length = opened.size
        val mime = MobileFolderStore.mimeType(path)
        if (length > 0) {
            val range = session.headers["range"]
            val parsed = range?.let { parseRange(it, length) }
            if (parsed != null) {
                val (start, end) = parsed
                val stream = ParcelFileDescriptor.AutoCloseInputStream(opened.descriptor)
                stream.skipFully(start)
                return newFixedLengthResponse(Response.Status.PARTIAL_CONTENT, mime, stream, end - start + 1).apply {
                    addHeader("Accept-Ranges", "bytes")
                    addHeader("Content-Range", "bytes $start-$end/$length")
                    addHeader("Cache-Control", "no-store")
                }
            }
            val stream = ParcelFileDescriptor.AutoCloseInputStream(opened.descriptor)
            return newFixedLengthResponse(Response.Status.OK, mime, stream, length).apply {
                addHeader("Accept-Ranges", "bytes")
                addHeader("Cache-Control", "no-store")
            }
        }
        val stream = ParcelFileDescriptor.AutoCloseInputStream(opened.descriptor)
        return newChunkedResponse(Response.Status.OK, mime, stream).apply {
            addHeader("Accept-Ranges", "bytes")
            addHeader("Cache-Control", "no-store")
        }
    }

    // --- Audio identification (Shazam) -------------------------------------

    /**
     * Forwards a signature computed in the WebView.
     *
     * The signature itself is generated on device by the bundled `shazamio-core`
     * wasm (`web/vendor/shazamio-core`), so the audio never leaves the phone; only
     * this POST has to happen outside the page because the provider answers
     * without CORS headers. There is no AcoustID fallback: `fpcalc` is not part
     * of the APK (see `mobile-app-tasks-list.md`).
     */
    private fun shazamLookup(session: IHTTPSession): Response {
        if (session.method != Method.POST) {
            return json(Response.Status.METHOD_NOT_ALLOWED, """{"error":"method_not_allowed","code":"invalid-request"}""")
        }
        val body = mutableMapOf<String, String>()
        try {
            session.parseBody(body)
        } catch (e: Exception) {
            return json(Response.Status.BAD_REQUEST, """{"error":"invalid_body","code":"invalid-request"}""")
        }
        val raw = body["postData"]
            ?: return json(Response.Status.BAD_REQUEST, """{"error":"missing_body","code":"invalid-request"}""")
        val invalidSignature = json(
            Response.Status.BAD_REQUEST,
            """{"error":"invalid_signature","code":"shazam-signature"}""",
        )
        val signature = try {
            JSONObject(raw).optJSONObject("signature")
        } catch (e: Exception) {
            null
        } ?: return invalidSignature
        val uri = signature.optString("uri")
        val samplems = signature.optLong("samplems", 0)
        if (!uri.startsWith(SHAZAM_SIGNATURE_PREFIX) || uri.length > MAX_SIGNATURE_CHARS || samplems <= 0) {
            return invalidSignature
        }
        val outbound = JSONObject()
            .put("timezone", "Europe/Paris")
            .put("signature", JSONObject().put("uri", uri).put("samplems", samplems))
            .put("timestamp", System.currentTimeMillis())
            .put("context", JSONObject())
            .put("geolocation", JSONObject())
        val url = URL(SHAZAM_URL + UUID.randomUUID() + "/" + UUID.randomUUID() + "?" + SHAZAM_QUERY)
        var connection: HttpURLConnection? = null
        return try {
            connection = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 30_000
                doOutput = true
                setRequestProperty("X-Shazam-Platform", "IPHONE")
                setRequestProperty("X-Shazam-AppVersion", "14.1.0")
                setRequestProperty("Accept", "*/*")
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("Accept-Language", "en")
                setRequestProperty("User-Agent", SHAZAM_USER_AGENT)
            }
            connection.outputStream.use { it.write(outbound.toString().toByteArray(Charsets.UTF_8)) }
            when (val status = connection.responseCode) {
                200 -> {
                    val payload = connection.inputStream.use { readCapped(it) }
                    newFixedLengthResponse(
                        Response.Status.OK,
                        "application/json; charset=utf-8",
                        String(payload, Charsets.UTF_8),
                    ).apply { addHeader("Cache-Control", "no-store") }
                }
                429 -> newFixedLengthResponse(
                    TOO_MANY_REQUESTS,
                    "application/json; charset=utf-8",
                    """{"error":"shazam_rate_limited","code":"shazam-rate-limited"}""",
                )
                else -> gatewayError("""{"error":"shazam_http_$status","code":"shazam-http"}""")
            }
        } catch (e: SocketTimeoutException) {
            newFixedLengthResponse(
                GATEWAY_TIMEOUT,
                "application/json; charset=utf-8",
                """{"error":"shazam_timeout","code":"recognition-timeout"}""",
            )
        } catch (e: IOException) {
            gatewayError("""{"error":${quote(messageOf(e))},"code":"shazam-http"}""")
        } finally {
            connection?.disconnect()
        }
    }

    private fun readCapped(stream: InputStream, limit: Int = MAX_SHAZAM_BYTES): ByteArray {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        while (out.size() < limit) {
            val read = stream.read(buffer)
            if (read <= 0) break
            out.write(buffer, 0, minOf(read, limit - out.size()))
        }
        return out.toByteArray()
    }

    // --- SoundCloud routes ------------------------------------------------

    private fun scSearch(session: IHTTPSession): Response {
        val query = session.parms["q"]
        val page = session.parms["page"]
        return try {
            val result = Soundcloud.search(context, query, page)
            val body = buildString {
                append("{\"results\":[")
                result.results.forEachIndexed { index, track ->
                    if (index > 0) append(',')
                    append(Soundcloud.trackJson(track))
                }
                append("],\"nextCursor\":")
                append(result.nextCursor?.let { quote(it) } ?: "null")
                append("}")
            }
            json(Response.Status.OK, body)
        } catch (e: IllegalArgumentException) {
            json(Response.Status.BAD_REQUEST, """{"error":${quote(messageOf(e))},"code":"invalid-query"}""")
        } catch (e: Throwable) {
            gatewayError("""{"error":${quote(messageOf(e))},"code":"extract"}""")
        }
    }

    private fun scResolve(session: IHTTPSession): Response = try {
        val track = Soundcloud.resolve(context, session.parms["url"])
        json(Response.Status.OK, """{"track":${Soundcloud.trackJson(track)}}""")
    } catch (e: IllegalArgumentException) {
        json(Response.Status.BAD_REQUEST, """{"error":${quote(messageOf(e))},"code":"invalid-track"}""")
    } catch (e: Throwable) {
        gatewayError("""{"error":${quote(messageOf(e))},"code":"notfound"}""")
    }

    /**
     * Badge « aperçu seulement » de la grille de résultats.
     *
     * `js/search.js` n'appelle cette route que si `/api/health` annonce
     * `capabilities.scPreviewBatch` ; elle reçoit au plus quatre identifiants et
     * répond la sous-liste dont SoundCloud ne sert qu'un extrait. Un relevé en
     * échec garde la grille utilisable : la réponse reste `previewOnly: []`.
     */
    private fun scPreviewFlags(session: IHTTPSession): Response {
        if (session.method != Method.POST) {
            return json(Response.Status.METHOD_NOT_ALLOWED, """{"error":"method_not_allowed"}""")
        }
        val body = mutableMapOf<String, String>()
        try {
            session.parseBody(body)
        } catch (e: Exception) {
            return json(Response.Status.BAD_REQUEST, """{"error":"invalid_body","code":"invalid-track"}""")
        }
        val raw = body["postData"]
            ?: return json(Response.Status.BAD_REQUEST, """{"error":"missing_body","code":"invalid-track"}""")
        val ids = try {
            JSONObject(raw).optJSONArray("ids")
        } catch (_: Exception) {
            null
        }
        return try {
            val previewOnly = Soundcloud.previewFlags(context, ids)
            json(
                Response.Status.OK,
                "{\"previewOnly\":[" + previewOnly.joinToString(",") { quote(it) } + "]}",
            )
        } catch (e: IllegalArgumentException) {
            json(
                Response.Status.BAD_REQUEST,
                """{"error":${quote(messageOf(e))},"code":"invalid-track"}""",
            )
        } catch (e: Throwable) {
            json(Response.Status.OK, """{"previewOnly":[]}""")
        }
    }

    private fun scStreams(id: String): Response {
        if (!Soundcloud.ID.matches(id)) {
            return json(Response.Status.BAD_REQUEST, """{"error":"Identifiant SoundCloud invalide."}""")
        }
        return try {
            val track = Soundcloud.resolve(context, id)
            val body = buildString {
                append(Soundcloud.trackJson(track).removeSuffix("}"))
                append(",\"audioStreams\":[{\"url\":\"/api/audio/").append(id)
                append("?src=sc\",\"format\":\"MP3\",\"mimeType\":\"audio/mpeg\",\"videoOnly\":false}]}")
            }
            json(Response.Status.OK, body)
        } catch (e: Throwable) {
            gatewayError("""{"error":${quote(messageOf(e))},"code":"notfound"}""")
        }
    }

    private fun messageOf(e: Throwable): String {
        val text = (e as? com.chaquo.python.PyException)?.message ?: e.message ?: e.toString()
        return text.lineSequence().lastOrNull { it.isNotBlank() }?.take(300) ?: text.take(300)
    }

    /** Serves a cache file with HTTP Range support (required for seeking). */
    private fun serveFile(
        session: IHTTPSession,
        file: File,
        mime: String,
        downloadName: String?,
    ): Response {
        val length = file.length()
        val headers = mutableMapOf("Accept-Ranges" to "bytes", "Cache-Control" to "no-store")
        if (downloadName != null) {
            headers["Content-Disposition"] = "attachment; filename=\"$downloadName\""
        }
        val range = session.headers["range"]
        if (range != null && length > 0) {
            val parsed = parseRange(range, length)
            if (parsed != null) {
                val (start, end) = parsed
                val chunk = end - start + 1
                headers["Content-Range"] = "bytes $start-$end/$length"
                val stream = java.io.FileInputStream(file).apply { channel.position(start) }
                return newFixedLengthResponse(Response.Status.PARTIAL_CONTENT, mime, stream, chunk).apply {
                    headers.forEach { (key, value) -> addHeader(key, value) }
                }
            }
        }
        return newFixedLengthResponse(
            Response.Status.OK,
            mime,
            java.io.FileInputStream(file),
            length,
        ).apply {
            headers.forEach { (key, value) -> addHeader(key, value) }
        }
    }

    private fun quote(value: String): String =
        "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "") + "\""

    /** Rejects traversal and maps a directory request onto `index.html`. */
    private fun normalize(rawPath: String): String {
        val clean = rawPath.trimStart('/')
        if (clean.isEmpty()) return "index.html"
        require(!clean.split('/').contains(".."))
        return if (clean.endsWith("/")) "${clean}index.html" else clean
    }

    private fun assetLength(assets: AssetManager, path: String): Long = try {
        assets.openFd(path).use { it.length }
    } catch (e: IOException) {
        // Compressed assets have no file descriptor: fall back to a full read.
        try {
            assets.open(path).use { input ->
                val buffer = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    val read = input.read(buffer)
                    if (read <= 0) break
                    total += read
                }
                total
            }
        } catch (e2: IOException) {
            -1L
        }
    }

    private fun parseRange(header: String, length: Long): Pair<Long, Long>? {
        val spec = header.removePrefix("bytes=").substringBefore(',')
        val parts = spec.split('-', limit = 2)
        if (parts.size != 2) return null
        val startText = parts[0].trim()
        val endText = parts[1].trim()
        return when {
            startText.isEmpty() && endText.isEmpty() -> null
            startText.isEmpty() -> {
                val suffix = endText.toLongOrNull() ?: return null
                val start = (length - suffix).coerceAtLeast(0)
                start to (length - 1)
            }
            else -> {
                val start = startText.toLongOrNull() ?: return null
                val end = endText.toLongOrNull()?.coerceAtMost(length - 1) ?: (length - 1)
                if (start > end || start >= length) null else start to end
            }
        }
    }

    private fun InputStream.skipFully(count: Long) {
        var remaining = count
        while (remaining > 0) {
            val skipped = skip(remaining)
            if (skipped <= 0) {
                if (read() < 0) break
                remaining -= 1
            } else {
                remaining -= skipped
            }
        }
    }
}
