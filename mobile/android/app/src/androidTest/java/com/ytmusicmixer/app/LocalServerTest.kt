package com.ytmusicmixer.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedInputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.Socket
import java.net.URL

/**
 * Contract tests for the embedded server, run over real loopback HTTP.
 *
 * Port 0 lets the OS pick a free port, so the suite also runs while the app
 * itself is listening on 18734 on the same device.
 */
@RunWith(AndroidJUnit4::class)
class LocalServerTest {

    private lateinit var server: LocalServer
    private lateinit var context: Context
    private var port: Int = 0

    @Before
    fun startServer() {
        context = InstrumentationRegistry.getInstrumentation().targetContext
        server = LocalServer(context, 0)
        server.start(2000, false)
        port = server.listeningPort
        assertTrue("server did not bind", port > 0)
    }

    @After
    fun stopServer() {
        server.stop()
    }

    private class Reply(
        val code: Int,
        val bytes: ByteArray,
        val headers: Map<String, String>,
    ) {
        /** Body as text: asset responses are UTF-8, JSON routes even more so. */
        val body: String get() = bytes.toString(Charsets.UTF_8)
    }

    private fun request(
        path: String,
        method: String = "GET",
        headers: Map<String, String> = emptyMap(),
        body: String? = null,
    ): Reply {
        val connection = URL("http://127.0.0.1:$port$path").openConnection() as HttpURLConnection
        connection.requestMethod = method
        headers.forEach { (name, value) -> connection.setRequestProperty(name, value) }
        if (body != null) {
            connection.doOutput = true
            connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
        }
        connection.connectTimeout = 5000
        connection.readTimeout = 5000
        val code = connection.responseCode
        val stream = if (code >= 400) connection.errorStream else connection.inputStream
        val bytes = stream?.let { input -> BufferedInputStream(input).use { it.readBytes() } }
            ?: ByteArray(0)
        // Header names come back with platform-specific casing: normalise them.
        val responseHeaders = connection.headerFields
            .filterKeys { it != null }
            .mapKeys { (name, _) -> name.lowercase() }
            .mapValues { (_, values) -> values.joinToString(",") }
        connection.disconnect()
        return Reply(code, bytes, responseHeaders)
    }

    /** Raw request line: HttpURLConnection rewrites `..` before it leaves the JVM. */
    private fun rawRequestLine(requestLine: String): String {
        Socket("127.0.0.1", port).use { socket ->
            socket.soTimeout = 5000
            socket.getOutputStream().write(
                ("$requestLine HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                    .toByteArray(Charsets.US_ASCII),
            )
            socket.getOutputStream().flush()
            return socket.getInputStream().bufferedReader().readLine() ?: ""
        }
    }

    @Test
    fun healthAdvertisesTheAudioCapabilityThatUnlocksDjMode() {
        val reply = request("/api/health")
        assertEquals(200, reply.code)
        assertTrue(reply.body.contains("\"ok\":true"))
        assertTrue(reply.body.contains("\"audio\":true"))
    }

    /**
     * The About window (`js/about.js`) renders `app.version` / `app.build`; they
     * must be the installed APK's own coordinates, so a build that bumps
     * `package.json` shows the new version without touching any page.
     */
    @Test
    fun healthAdvertisesTheInstalledApkVersion() {
        val reply = request("/api/health")
        assertEquals(200, reply.code)
        val packageInfo = context.packageManager.getPackageInfo(context.packageName, 0)
        assertTrue(
            "versionName missing from ${reply.body}",
            reply.body.contains("\"version\":\"${packageInfo.versionName}\""),
        )
        assertTrue(
            "build number missing from ${reply.body}",
            reply.body.contains("\"build\":${packageInfo.longVersionCode}"),
        )
        assertTrue(
            "platform must tell the About window it is the Android shell",
            reply.body.contains("\"platform\":\"android\""),
        )
    }

    @Test
    fun sessionReturnsAFreshHexToken() {
        val first = request("/api/session")
        val second = request("/api/session")
        assertEquals(200, first.code)
        val token = Regex("\"token\":\"([0-9a-f]{48})\"").find(first.body)?.groupValues?.get(1)
        assertTrue("token missing in ${first.body}", token != null)
        assertEquals(token, Regex("\"token\":\"([0-9a-f]{48})\"").find(second.body)
            ?.groupValues?.get(1))
    }

    @Test
    fun mobileFolderRouteIsEmptyUntilTheUserSelectsADirectory() {
        MobileFolderStore.clear()
        context.getSharedPreferences("mobile-folder", Context.MODE_PRIVATE).edit().clear().commit()
        val folder = request("/api/mobile-folder")
        assertEquals(200, folder.code)
        assertTrue(folder.body.contains("\"configured\":false"))
        assertTrue(folder.body.contains("\"files\":[]"))
        val file = request("/api/mobile-folder/file?path=not-found.mp3")
        assertEquals(404, file.code)
        val write = request(
            "/api/mobile-folder/playlist",
            method = "POST",
            headers = mapOf("Content-Type" to "application/json"),
            body = """{"text":"{}"}""",
        )
        assertEquals(403, write.code)
        assertTrue(write.body.contains("folder_not_writable"))
    }

    @Test
    fun unimplementedApiRoutesAnswer501InsteadOfFakingSuccess() {
        val reply = request("/api/scratch/abc")
        assertEquals(501, reply.code)
        assertTrue(reply.body.contains("not_implemented"))
    }

    @Test
    fun healthAdvertisesTheShazamRelayThatUnlocksInPageIdentification() {
        val reply = request("/api/health")
        assertEquals(200, reply.code)
        assertTrue(
            "identification popup needs capabilities.shazamLookup, got ${reply.body}",
            reply.body.contains("\"shazamLookup\":true"),
        )
    }

    @Test
    fun shazamLookupRefusesAnythingButAValidSignature() {
        val get = request("/api/shazam-lookup")
        assertEquals(405, get.code)

        val noSignature = request(
            "/api/shazam-lookup",
            method = "POST",
            headers = mapOf("Content-Type" to "application/json"),
            body = """{"startSec":0}""",
        )
        assertEquals(400, noSignature.code)
        assertTrue(noSignature.body.contains("shazam-signature"))

        val wrongPrefix = request(
            "/api/shazam-lookup",
            method = "POST",
            headers = mapOf("Content-Type" to "application/json"),
            body = """{"signature":{"uri":"data:audio/mpeg;base64,AAAA","samplems":11997}}""",
        )
        assertEquals(400, wrongPrefix.code)
        assertTrue(wrongPrefix.body.contains("shazam-signature"))

        val noDuration = request(
            "/api/shazam-lookup",
            method = "POST",
            headers = mapOf("Content-Type" to "application/json"),
            body = """{"signature":{"uri":"data:audio/vnd.shazam.sig;base64,AAAA","samplems":0}}""",
        )
        assertEquals(400, noDuration.code)
        assertTrue(noDuration.body.contains("shazam-signature"))
    }

    @Test
    fun theShazamSignatureEngineIsServedAsWebAssembly() {
        val reply = request("/vendor/shazamio-core/shazamio-core_bg.wasm")
        assertEquals(200, reply.code)
        assertEquals("application/wasm", reply.headers["content-type"])
        // Magic number of a WebAssembly module: the bundle really ships the engine.
        assertEquals(0x00, reply.bytes[0].toInt())
        assertEquals(0x61, reply.bytes[1].toInt())
        assertEquals(0x73, reply.bytes[2].toInt())
        assertEquals(0x6d, reply.bytes[3].toInt())
    }

    @Test
    fun malformedVideoIdsAreRejectedBeforeTouchingYtDlp() {
        assertEquals(400, request("/api/meta/trop-court").code)
        // NanoHTTPD collapses the ".." before the route sees it: the request
        // must still be refused, whatever the exact rejection code.
        val traversal = request("/api/streams/../etc/passwd")
        assertTrue(
            "traversal id answered ${traversal.code}: ${traversal.body}",
            traversal.code in listOf(400, 404, 501) && !traversal.body.contains("root:"),
        )
        assertEquals(400, request("/api/progress/abc").code)
    }

    @Test
    fun indexHtmlIsServedWithItsContentType() {
        val reply = request("/index.html")
        assertEquals(200, reply.code)
        assertTrue(
            "unexpected content type: ${reply.headers["content-type"]}",
            reply.headers["content-type"]?.startsWith("text/html") == true,
        )
        assertTrue(reply.body.contains("<html", ignoreCase = true))
    }

    @Test
    fun rootMapsToIndexHtml() {
        val reply = request("/")
        assertEquals(200, reply.code)
        assertTrue(reply.body.contains("<html", ignoreCase = true))
    }

    @Test
    fun missingAssetsReturn404Json() {
        val reply = request("/pas-la.html")
        assertEquals(404, reply.code)
        assertTrue(reply.body.contains("not_found"))
    }

    @Test
    fun headAnnouncesTheRealLengthWithoutABody() {
        val reply = request("/index.html", method = "HEAD")
        assertEquals(200, reply.code)
        assertEquals(0, reply.bytes.size)
        assertTrue(
            "HEAD must advertise the asset length, got ${reply.headers}",
            (reply.headers["content-length"]?.toIntOrNull() ?: 0) > 0,
        )
    }

    @Test
    fun aHeadDoesNotPoisonTheKeepAliveConnection() {
        // Regression: NanoHTTPD writes a gzip body even for HEAD, and a HEAD
        // client never reads it — the stray bytes then prefix the next
        // response on the same connection ("Unexpected status line: <gzip>...").
        Socket("127.0.0.1", port).use { socket ->
            socket.soTimeout = 5000
            val out = socket.getOutputStream()
            val input = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)

            out.write("HEAD /index.html HTTP/1.1\r\nHost: localhost\r\n\r\n".toByteArray(Charsets.US_ASCII))
            out.flush()
            var line = input.readLine()
            assertTrue("first status line: $line", line.startsWith("HTTP/1.1 200"))
            while (line.isNotEmpty()) {
                line = input.readLine() ?: ""
            }

            out.write(
                "GET /index.html HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
                    .toByteArray(Charsets.US_ASCII),
            )
            out.flush()
            val second = input.readLine()
            assertTrue("second status line corrupted: $second", second.startsWith("HTTP/1.1 200"))
        }
    }

    @Test
    fun rangeRequestsReturnPartialContentForCachedAudio() {
        // 5 KiB of real bytes, above AudioCache's minimum valid size, so ensure()
        // returns the file instead of trying to download anything.
        val id = "FTQbiNvZqaY"
        val file = AudioCache.mp3File(context, id)
        // The file must look like it came from the current encoder: a cache
        // written by another quality is purged on access by design.
        val stamp = File(AudioCache.audioDir(context), "encoder.stamp")
        val previousStamp = if (stamp.exists()) stamp.readText() else null
        AudioCache.invalidateOutdatedCaches(context)
        file.writeBytes(ByteArray(5000) { index -> (index % 251).toByte() })
        try {
            val reply = request("/api/audio/$id", headers = mapOf("Range" to "bytes=1000-1999"))
            assertEquals(206, reply.code)
            assertEquals("bytes 1000-1999/5000", reply.headers["content-range"])
            assertEquals("audio/mpeg", reply.headers["content-type"])
            // The body must stop at the range end, not stream the whole file.
            assertEquals(1000, reply.bytes.size)
        } finally {
            file.delete()
            if (previousStamp == null) stamp.delete() else stamp.writeText(previousStamp)
        }
    }

    @Test
    fun textAssetsAreGzippedWhenTheClientAcceptsIt() {
        // NanoHTTPD gzips text/* and /json, which is why a Range request on a
        // text asset is not honoured; audio (the only ranged resource) is.
        val reply = request("/index.html", headers = mapOf("Accept-Encoding" to "gzip"))
        assertEquals(200, reply.code)
        assertEquals("gzip", reply.headers["content-encoding"])
    }

    @Test
    fun healthAdvertisesThePreviewBatchThatEnablesTheBadge() {
        val reply = request("/api/health")
        assertEquals(200, reply.code)
        // 0 would tell js/search.js to skip /api/sc/prefetch-flags entirely, so
        // the badge must follow the real batch size of the embedded route.
        assertTrue(
            "scPreviewBatch missing in ${reply.body}",
            reply.body.contains("\"scPreviewBatch\":${Soundcloud.PREVIEW_BATCH_MAX}"),
        )
    }

    @Test
    fun previewFlagsRefuseBadRequestsWithoutResolvingAnything() {
        val json = mapOf("Content-Type" to "application/json")
        // GET is not the contract: the client posts a bounded id list.
        assertEquals(405, request("/api/sc/prefetch-flags").code)
        assertEquals(400, request("/api/sc/prefetch-flags", "POST", json, "{ pas du json").code)
        assertEquals(
            400,
            request("/api/sc/prefetch-flags", "POST", json, """{"ids":[]}""").code,
        )
        assertEquals(
            400,
            request("/api/sc/prefetch-flags", "POST", json, """{"ids":["https://soundcloud.com/a/b"]}""").code,
        )
        // A batch over PREVIEW_BATCH_MAX is refused before any yt-dlp process.
        val oversized = (1..Soundcloud.PREVIEW_BATCH_MAX + 1).joinToString(",") { "\"8833516$it\"" }
        assertEquals(
            400,
            request("/api/sc/prefetch-flags", "POST", json, """{"ids":[$oversized]}""").code,
        )
    }

    @Test
    fun downloadsKeepTheExtensionOfTheSavedFile() {
        // Regression: MediaStore treated a `playlist-….json` name as audio and
        // stored it as `playlist-….json.mp3`, so the exported playlist arrived
        // under a name no player — nor the app — would open back as JSON.
        if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.Q) return
        val name = "playlist-test-" + System.currentTimeMillis() + ".json"
        val bytes = """{"format":"ytwm-playlist","items":[]}""".toByteArray()
        assertTrue("save failed", MobileFolderStore.saveToDownloads(context, name, bytes) != null)

        val resolver = context.contentResolver
        val collection = android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI
        val columns = arrayOf(
            android.provider.MediaStore.Downloads._ID,
            android.provider.MediaStore.Downloads.DISPLAY_NAME,
        )
        val found = ArrayList<Pair<Long, String>>()
        resolver.query(collection, columns, "${android.provider.MediaStore.Downloads.DISPLAY_NAME} LIKE ?", arrayOf("playlist-test-%"), null)
            ?.use { cursor ->
                while (cursor.moveToNext()) found.add(cursor.getLong(0) to cursor.getString(1))
            }
        try {
            assertTrue("export missing from Downloads", found.isNotEmpty())
            assertTrue(
                "name rewritten by MediaStore: ${found.map { it.second }}",
                found.any { it.second == name },
            )
        } finally {
            found.forEach { (id, _) ->
                runCatching {
                    resolver.delete(
                        android.content.ContentUris.withAppendedId(collection, id),
                        null,
                        null,
                    )
                }
            }
        }
    }

    @Test
    fun pathTraversalIsRefused() {
        val statusLine = rawRequestLine("GET /../AndroidManifest.xml")
        assertTrue(
            "path traversal leaked a file: $statusLine",
            statusLine.contains("404") || statusLine.contains("400") || statusLine.contains("403"),
        )
    }

    @Test
    fun assetsAreNeverListedFromOutsideTheBundle() {
        // The allowlist is the asset dir itself: /web/index.html is not a route.
        assertEquals(404, request("/web/index.html").code)
    }

    @Test
    fun folderPickerStartsAtThePreviouslySelectedTree() {
        MobileFolderStore.clear()
        val preferences = context.getSharedPreferences("mobile-folder", Context.MODE_PRIVATE)
        val selected = Uri.parse("content://com.android.externalstorage.documents/tree/primary%3AMusic")
        try {
            preferences.edit().putString("tree-uri", selected.toString()).commit()
            assertEquals(selected, MobileFolderStore.selectedUri(context))

            val intent = MobileFolderModule.createPickerIntent(MobileFolderStore.selectedUri(context))
            assertEquals(Intent.ACTION_OPEN_DOCUMENT_TREE, intent.action)
            assertEquals(selected, intent.getParcelableExtra<Uri>(DocumentsContract.EXTRA_INITIAL_URI))
        } finally {
            preferences.edit().remove("tree-uri").commit()
            MobileFolderStore.clear()
        }
    }

    @Test
    fun folderFileAnswersGoneWhileTheSelectedTreeIsUnreachable() {
        // Clé USB démontée à l'inactivité : l'URI du dossier est toujours
        // persistée mais aucun document ne répond plus. La route doit le dire
        // (410 folder-unreachable) au lieu d'un 404 « fichier absent », qui
        // laissait croire que le morceau avait disparu de la playlist.
        MobileFolderStore.clear()
        val preferences = context.getSharedPreferences("mobile-folder", Context.MODE_PRIVATE)
        preferences.edit()
            .putString("tree-uri", "content://com.ytmusicmixer.absent/tree/absent%3Aroot")
            .commit()
        try {
            MobileFolderStore.initialize(context)
            assertTrue("l'URI persistée survit à un scan impossible", MobileFolderStore.isSelected())
            val reply = request("/api/mobile-folder/file?path=Piste-1.mp3")
            assertEquals(410, reply.code)
            assertTrue(reply.body.contains("folder-unreachable"))
        } finally {
            preferences.edit().remove("tree-uri").commit()
            MobileFolderStore.clear()
        }
    }

    @Test
    fun probeReportsAnUnreachableTreeAndPublishesTheFlag() {
        // La veille (`FolderWatch`) interroge la racine du dossier associé : le
        // résultat doit être faux ET publié, sinon la page réessaie de charger
        // une clé absente et retombe sur un message de fichier illisible.
        MobileFolderStore.clear()
        val preferences = context.getSharedPreferences("mobile-folder", Context.MODE_PRIVATE)
        preferences.edit()
            .putString("tree-uri", "content://com.ytmusicmixer.absent/tree/absent%3Aroot")
            .commit()
        try {
            MobileFolderStore.initialize(context)
            assertTrue("l'URI persistée survit à un scan impossible", MobileFolderStore.isSelected())
            // L'état du volume est publié par la sonde, jamais par
            // l'initialisation : celle-ci tourne sur le fil principal et une
            // requête au fournisseur y figeait l'écran de lancement.
            assertTrue("la racine d'un arbre absent ne répond pas", !MobileFolderStore.probe(context))
            assertTrue("le drapeau est publié pour la page", !MobileFolderStore.reachable)
            val reply = request("/api/mobile-folder")
            assertTrue("la route annonce le dossier hors d'atteinte",
                reply.body.contains("\"reachable\":false"))
        } finally {
            preferences.edit().remove("tree-uri").commit()
            MobileFolderStore.clear()
        }
    }
}
