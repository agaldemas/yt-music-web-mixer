package com.ytmusicmixer.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure helpers of the SoundCloud support: URL/id validation, yt-dlp row
 * normalization and preview detection. Nothing here touches the network, so the
 * suite stays deterministic (the extraction itself is covered by hand on the
 * emulator, like the YouTube pipeline).
 */
class SoundcloudTest {

    private fun row(vararg pairs: Pair<String, Any?>): JSONObject =
        JSONObject().apply { pairs.forEach { (key, value) -> put(key, value ?: JSONObject.NULL) } }

    @Test
    fun numericIdBecomesAnApiTrackUrl() {
        assertEquals("https://api.soundcloud.com/tracks/88335161", Soundcloud.trackUrl("88335161"))
        assertEquals("https://api.soundcloud.com/tracks/88335161", Soundcloud.trackUrl(" 88335161 "))
    }

    @Test
    fun permalinkIsAcceptedAndNormalized() {
        assertEquals(
            "https://soundcloud.com/eldjkb/get-lucky-original-version",
            Soundcloud.trackUrl("https://soundcloud.com/eldjkb/get-lucky-original-version"),
        )
    }

    @Test
    fun profileAndListingPagesAreRejected() {
        listOf(
            "https://soundcloud.com/daftpunkofficialmusic",
            "https://soundcloud.com/daftpunkofficialmusic/tracks",
            "https://soundcloud.com/daftpunkofficialmusic/sets/random-access-memories",
            "https://soundcloud.com/discover/electronic",
            "https://soundcloud.com/eldjkb/get-lucky?si=tracking",
            "http://soundcloud.com/eldjkb/get-lucky",
            "https://open.spotify.com/track/abc",
            "pas une url",
            "",
        ).forEach { assertNull("\"$it\" doit être refusé", Soundcloud.trackUrl(it)) }
    }

    @Test
    fun normalizeKeepsTrackFieldsFromAFlatSearchRow() {
        val track = Soundcloud.normalize(
            row(
                "id" to 88335161,
                "title" to "Get Lucky",
                "uploader" to "DJ KB",
                "duration" to 246.4,
                "url" to "https://soundcloud.com/eldjkb/get-lucky-original-version",
                "thumbnails" to JSONArray().put(JSONObject().put("url", "https://i1.sndcdn.com/artworks-1-original.jpg")),
            ),
        )
        assertEquals("88335161", track?.id)
        assertEquals("Get Lucky", track?.title)
        assertEquals("DJ KB", track?.uploader)
        assertEquals(246, track?.durationSec)
        assertEquals("https://i1.sndcdn.com/artworks-1-original.jpg", track?.thumbnailUrl)
    }

    @Test
    fun normalizeRejectsRowsThatAreNotTracks() {
        assertNull(Soundcloud.normalize(row("id" to 12, "url" to "https://soundcloud.com/some-user/tracks")))
        assertNull(Soundcloud.normalize(row("id" to "abc", "url" to "https://soundcloud.com/a/b")))
        assertNull(Soundcloud.normalize(null))
    }

    @Test
    fun previewOnlyTracksAreDetectedAndRefused() {
        val formats = JSONArray()
            .put(JSONObject().put("url", "https://cf-media.sndcdn.com/x.128.mp3").put("acodec", "mp3").put("vcodec", "none").put("format_id", "http_mp3_128"))
        assertEquals("full", Soundcloud.audioAvailability(row("formats" to formats)))

        val previews = JSONArray()
            .put(JSONObject().put("url", "https://cf-media.sndcdn.com/x.128.mp3").put("acodec", "mp3").put("vcodec", "none").put("format_id", "preview"))
        assertEquals("preview-only", Soundcloud.audioAvailability(row("formats" to previews)))

        assertNull(Soundcloud.audioAvailability(row("formats" to JSONArray())))
        assertNull(Soundcloud.audioAvailability(row()))
    }

    @Test
    fun checkPlayableRejectsPreviewsAndUnknownDurations() {
        val previews = JSONArray()
            .put(JSONObject().put("url", "https://cf-media.sndcdn.com/x.128.mp3").put("acodec", "mp3").put("vcodec", "none").put("format_id", "preview"))
        val full = JSONArray()
            .put(JSONObject().put("url", "https://cf-media.sndcdn.com/x.128.mp3").put("acodec", "mp3").put("vcodec", "none").put("format_id", "http_mp3_128"))

        assertThrows { Soundcloud.checkPlayable(row("formats" to previews), 200) }
        assertThrows { Soundcloud.checkPlayable(row("formats" to full), 0) }
        Soundcloud.checkPlayable(row("formats" to full), 200)
        // Aucun plafond de durée arbitraire : une piste d'une heure reste jouable.
        Soundcloud.checkPlayable(row("formats" to full), 3600)
    }

    @Test
    fun searchParametersAreValidatedBeforeAnyNetworkCall() {
        assertEquals(1, Soundcloud.parseSearchQuery("daft punk", null).page)
        assertEquals("daft punk", Soundcloud.parseSearchQuery("  daft punk  ", "1").text)
        // Une extraction couvre deux pages de 12 résultats : la limite grandit par paliers.
        assertEquals(25, Soundcloud.parseSearchQuery("daft punk", "1").limit)
        assertEquals(25, Soundcloud.parseSearchQuery("daft punk", "2").limit)
        assertEquals(49, Soundcloud.parseSearchQuery("daft punk", "3").limit)
        assertThrows { Soundcloud.parseSearchQuery("daft punk", "11") }
        assertThrows { Soundcloud.parseSearchQuery("daft punk", "0") }
        assertThrows { Soundcloud.parseSearchQuery("", "1") }
        assertThrows { Soundcloud.parseSearchQuery("x".repeat(201), "1") }
    }

    @Test
    fun trackJsonCarriesTheProviderContract() {
        val json = Soundcloud.trackJson(
            Soundcloud.Track("42", "https://soundcloud.com/a/b", "T", "U", 90, "https://i1.sndcdn.com/x.jpg"),
        )
        val parsed = JSONObject(json)
        assertEquals("42", parsed.getString("id"))
        assertEquals("soundcloud", parsed.getString("provider"))
        assertEquals(90, parsed.getInt("duration"))
        assertTrue(json.contains("\"thumbnailUrl\""))
        assertFalse(parsed.has("audioStreams"))
    }

    @Test
    fun previewBatchIdsAreBoundedAndDeduplicated() {
        val three = JSONArray().put("88335161").put("88335162").put("88335161")
        assertEquals(listOf("88335161", "88335162"), Soundcloud.previewIds(three))

        assertThrows { Soundcloud.previewIds(null) }
        assertThrows { Soundcloud.previewIds(JSONArray()) }
        assertThrows { Soundcloud.previewIds(JSONArray().put(12)) }
        assertThrows { Soundcloud.previewIds(JSONArray().put("https://soundcloud.com/a/b")) }
        // Un lot plus large que le contrat est refusé avant toute résolution.
        val oversized = JSONArray()
        for (i in 1..Soundcloud.PREVIEW_BATCH_MAX + 1) oversized.put("8833516$i")
        assertThrows { Soundcloud.previewIds(oversized) }
    }

    @Test
    fun previewFlagsAnswerFromCacheAfterOneInspection() {
        Soundcloud.resetPreviewState()
        val inspected = ArrayList<String>()
        val now = 1_700_000_000_000L
        val verdicts = mapOf("101" to "preview-only", "102" to "full", "103" to "preview-only")
        val inspect = { id: String -> inspected.add(id); verdicts[id] }

        assertEquals(listOf("101", "103"), Soundcloud.previewFlags(listOf("101", "102", "103"), now, inspect))
        assertEquals(3, inspected.size)
        // Deuxième appel : aucun nouveau relevé, le cache répond.
        assertEquals(listOf("103"), Soundcloud.previewFlags(listOf("103"), now + 1_000, inspect))
        assertEquals(3, inspected.size)
        Soundcloud.resetPreviewState()
    }

    @Test
    fun previewFlagsRespectTheGapAndForgetFailedInspections() {
        Soundcloud.resetPreviewState()
        var calls = 0
        var failNext = true
        val inspect = { _: String ->
            calls++
            if (failNext) { throw IllegalStateException("réseau") } else { "preview-only" }
        }
        val now = 1_600_000_000_000L
        // Un échec ne produit aucun verdict et n'est pas mémorisé…
        assertEquals(emptyList<String>(), Soundcloud.previewFlags(listOf("201"), now, inspect))
        assertEquals(1, calls)
        // …mais deux lots rapprochés sont espacés : rien n'est retenté maintenant.
        assertEquals(emptyList<String>(), Soundcloud.previewFlags(listOf("201"), now + 5_000, inspect))
        assertEquals(1, calls)
        // Après la fenêtre de silence, la piste est réévaluée et le verdict est gardé.
        failNext = false
        assertEquals(listOf("201"), Soundcloud.previewFlags(listOf("201"), now + 12_000, inspect))
        assertEquals(2, calls)
        assertEquals(listOf("201"), Soundcloud.previewFlags(listOf("201"), now + 20_000, inspect))
        assertEquals(2, calls)
        Soundcloud.resetPreviewState()
    }

    @Test
    fun previewVerdictsExpireAfterOneHour() {
        Soundcloud.resetPreviewState()
        var calls = 0
        val inspect = { _: String -> calls++; "preview-only" }
        val now = 1_650_000_000_000L
        assertEquals(listOf("301"), Soundcloud.previewFlags(listOf("301"), now, inspect))
        // Toujours en cache juste avant l'heure…
        assertEquals(listOf("301"), Soundcloud.previewFlags(listOf("301"), now + 59 * 60_000L, inspect))
        assertEquals(1, calls)
        // …puis réévalué (le verdict reste le même, le relevé change de source).
        assertEquals(listOf("301"), Soundcloud.previewFlags(listOf("301"), now + 61 * 60_000L, inspect))
        assertEquals(2, calls)
        Soundcloud.resetPreviewState()
    }

    private fun assertThrows(block: () -> Unit) {
        try {
            block()
        } catch (_: Exception) {
            return
        }
        throw AssertionError("une exception était attendue")
    }
}
