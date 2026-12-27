package com.ytmusicmixer.app

import android.content.Context
import com.chaquo.python.Python
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/**
 * SoundCloud support, mirroring `server/soundcloud.js` on the desktop side.
 *
 * Same extractor as the DJ pipeline (the pinned yt-dlp wheel), so nothing new
 * ships in the APK: `scsearch` for search, the track URL for resolution, and
 * the same `api.soundcloud.com/tracks/<id>` form for audio extraction.
 *
 * Preview-only tracks (SoundCloud serves a 30 s extract) are rejected here
 * exactly like on the desktop, because a truncated MP3 breaks the DJ path.
 */
object Soundcloud {

    /** SoundCloud track ids are decimal; anything else is a URL. */
    val ID = Regex("^\\d{1,20}$")

    const val SOURCE = "sc"

    /**
     * Lot « aperçu seulement » (`/api/sc/prefetch-flags`), même contrat que
     * `server/soundcloud.js` : au plus quatre pistes par requête, verdicts
     * gardés une heure, deux relevés espacés de douze secondes.
     *
     * Chaque relévé lance un yt-dlp : sans ces bornes, afficher une grille de
     * résultats concurrencerait la lecture demandée par l'utilisateur.
     */
    const val PREVIEW_BATCH_MAX = 4
    private const val PREVIEW_CACHE_MAX = 200
    private const val PREVIEW_TTL_MS = 60 * 60 * 1000L
    private const val PREVIEW_GAP_MS = 12_000L

    // 12 = multiple of 3: the results grid shows 3 columns; 10 left the last
    // row with a single card. Mirrored by server/soundcloud.js SEARCH_PAGE_SIZE.
    private const val PAGE_SIZE = 12
    private const val MAX_PAGES = 10
    private const val SEARCH_MAX = 32
    private const val SEARCH_TTL_MS = 10 * 60 * 1000L
    // Aucun plafond de durée : une piste longue se décode simplement plus
    // lentement, elle n'a pas à être refusée en mode DJ.
    private const val MAX_DURATION_SEC = 0

    data class Track(
        val id: String,
        val url: String,
        val title: String,
        val uploader: String,
        val durationSec: Int,
        val thumbnailUrl: String,
    )

    data class SearchPage(val results: List<Track>, val nextCursor: String?)

    private class Entry(val results: List<Track>, val limit: Int, val exhausted: Boolean, val until: Long)

    private val searches = ConcurrentHashMap<String, Entry>()
    private val searchLocks = ConcurrentHashMap<String, Any>()
    private val resolveLocks = ConcurrentHashMap<String, Any>()

    /** An `api.soundcloud.com` URL is what yt-dlp resolves fastest for an id. */
    fun mediaUrl(id: String): String = "https://api.soundcloud.com/tracks/$id"

    /**
     * Accepts a numeric id or a track permalink. Anything else — profile,
     * playlist, search page — is rejected before hitting the network.
     */
    fun trackUrl(input: String?): String? {
        val value = input?.trim() ?: return null
        if (value.isEmpty() || value.length > 512) return null
        if (ID.matches(value)) return mediaUrl(value)
        val parsed = try { java.net.URI(value) } catch (_: Exception) { return null }
        if (parsed.scheme != "https" || parsed.host != "soundcloud.com") return null
        if (parsed.userInfo != null || parsed.query != null) return null
        val path = parsed.path ?: return null
        if (!Regex("^/[\\w-]+/[\\w-]+/?$").matches(path)) return null
        if (Regex("^/(discover|search|popular|charts|stream|settings|you)/", RegexOption.IGNORE_CASE).containsMatchIn(path)) return null
        if (Regex("/(tracks|albums|sets|reposts|likes|spotlight|followers|following)/?$", RegexOption.IGNORE_CASE).containsMatchIn(path)) return null
        return "https://soundcloud.com" + path
    }

    /** Maps a yt-dlp row onto our track shape, or null when it is not a track. */
    fun normalize(row: JSONObject?): Track? {
        if (row == null) return null
        val raw = row.optString("webpage_url").ifEmpty { row.optString("url") }
        val url = trackUrl(raw) ?: return null
        if (!url.startsWith("https://soundcloud.com/")) return null
        val id = row.opt("id")?.toString() ?: return null
        if (!ID.matches(id)) return null
        return Track(
            id = id,
            url = url,
            title = row.optString("title", ""),
            uploader = row.optString("uploader", row.optString("channel", "")),
            durationSec = row.optDouble("duration", 0.0).toInt(),
            thumbnailUrl = artworkOf(row),
        )
    }

    /**
     * `null` when no audio stream exists, `preview-only` when SoundCloud only
     * offers extracts, `full` otherwise.
     */
    fun audioAvailability(row: JSONObject): String? {
        val formats = row.optJSONArray("formats") ?: return null
        val audio = (0 until formats.length()).mapNotNull { formats.optJSONObject(it) }.filter { f ->
            val url = f.optString("url")
            val acodec = f.optString("acodec", "none")
            url.isNotEmpty() && acodec.isNotEmpty() && acodec != "none" &&
                f.optString("vcodec", "none") == "none" && !f.optBoolean("has_drm", false)
        }
        if (audio.isEmpty()) return null
        val onlyPreviews = audio.all { f ->
            Regex("preview", RegexOption.IGNORE_CASE).containsMatchIn(f.optString("format_id")) ||
                Regex("preview", RegexOption.IGNORE_CASE).containsMatchIn(f.optString("format_note"))
        }
        return if (onlyPreviews) "preview-only" else "full"
    }

    /** Rejects tracks the DJ path cannot handle, before downloading anything. */
    fun checkPlayable(row: JSONObject, durationSec: Int) {
        when (audioAvailability(row)) {
            null -> throw IllegalStateException("Aucun flux audio SoundCloud disponible.")
            "preview-only" -> throw IllegalStateException("SoundCloud ne fournit qu'un extrait pour cette piste.")
        }
        if (durationSec <= 0) throw IllegalStateException("Durée de la piste SoundCloud inconnue.")
        if (MAX_DURATION_SEC > 0 && durationSec > MAX_DURATION_SEC) {
            throw IllegalStateException("Piste SoundCloud trop longue pour le mode DJ.")
        }
    }

    // --- Aperçu seulement (badge de la grille de résultats) ---------------

    private class Verdict(val status: String, val until: Long)

    private val verdicts = ConcurrentHashMap<String, Verdict>()
    private val verdictLock = Any()
    private var nextInspectAt = 0L

    /** Identifiants d'un lot : bornés, décimaux, dédoublonnés dans l'ordre reçu. */
    fun previewIds(raw: JSONArray?): List<String> {
        if (raw == null || raw.length() == 0 || raw.length() > PREVIEW_BATCH_MAX) {
            throw IllegalArgumentException("Liste d’identifiants SoundCloud invalide.")
        }
        val ids = LinkedHashSet<String>(raw.length())
        for (i in 0 until raw.length()) {
            val value = raw.opt(i) as? String
            if (value == null || !ID.matches(value)) {
                throw IllegalArgumentException("Liste d’identifiants SoundCloud invalide.")
            }
            ids.add(value)
        }
        return ids.toList()
    }

    /**
     * Identifiants du lot dont SoundCloud ne sert qu'un extrait.
     *
     * Un seul relevé par lot, puis le cache répond : `inspect` est injecté ici
     * pour que le contrat (validation, cache, cadence) se teste sans réseau.
     * Un relevé en échec n'est **pas** mémorisé — la piste sera re-testée au lot
     * suivant, alors qu'un verdict négatif gardé une heure masquerait l'aperçu.
     */
    internal fun previewFlags(
        ids: List<String>,
        now: Long = System.currentTimeMillis(),
        inspect: (String) -> String?,
    ): List<String> {
        val missing = ids.filter { cachedVerdict(it, now) == null }
        if (missing.isEmpty()) return ids.filter { cachedVerdict(it, now) == "preview-only" }
        val allowed = synchronized(verdictLock) {
            if (now < nextInspectAt) {
                false
            } else {
                nextInspectAt = now + PREVIEW_GAP_MS
                true
            }
        }
        if (allowed) {
            for (id in missing) {
                val status = try { inspect(id) } catch (_: Throwable) { null }
                if (status != null) rememberVerdict(id, status, now)
            }
        }
        return ids.filter { cachedVerdict(it, now) == "preview-only" }
    }

    /** Route `/api/sc/prefetch-flags` : mêmes bornes, résolution yt-dlp réelle. */
    fun previewFlags(context: Context, raw: JSONArray?): List<String> {
        val ids = previewIds(raw)
        return previewFlags(ids) { id -> audioAvailability(runYtDlp(context, mediaUrl(id), flat = false)) }
    }

    /** Réservé aux tests instrumentés : vide le cache et rouvre la cadence. */
    internal fun resetPreviewState() {
        verdicts.clear()
        synchronized(verdictLock) { nextInspectAt = 0L }
    }

    private fun cachedVerdict(id: String, now: Long): String? {
        val hit = verdicts[id] ?: return null
        if (hit.until > now) return hit.status
        verdicts.remove(id)
        return null
    }

    private fun rememberVerdict(id: String, status: String, now: Long) {
        verdicts.remove(id)
        if (verdicts.size >= PREVIEW_CACHE_MAX) verdicts.keys.firstOrNull()?.let { verdicts.remove(it) }
        verdicts[id] = Verdict(status, now + PREVIEW_TTL_MS)
    }

    /** Validated search parameters, split out so it can be unit-tested. */
    data class SearchQuery(val text: String, val page: Int, val limit: Int)

    fun parseSearchQuery(rawQuery: String?, rawPage: String?): SearchQuery {
        val query = rawQuery?.trim().orEmpty()
        if (query.isEmpty() || query.length > 200) {
            throw IllegalArgumentException("Saisissez une recherche de 1 à 200 caractères.")
        }
        val page = rawPage?.takeIf { it.isNotEmpty() } ?: "1"
        if (!Regex("^([1-9]|10)$").matches(page)) throw IllegalArgumentException("Page SoundCloud invalide.")
        val number = page.toInt()
        // Two pages of results per extraction: a PAGE_SIZE-item fetch per page would
        // re-run yt-dlp on every "next" click.
        val limit = PAGE_SIZE * minOf(MAX_PAGES, ((number + 1) / 2) * 2) + 1
        return SearchQuery(query, number, limit)
    }

    fun search(context: Context, rawQuery: String?, rawPage: String?): SearchPage {
        val parsed = parseSearchQuery(rawQuery, rawPage)
        val query = parsed.text
        val number = parsed.page
        val limit = parsed.limit

        var entry = searches[query]
        if (entry == null || entry.until <= System.currentTimeMillis() || (entry.limit < limit && !entry.exhausted)) {
            entry = synchronized(searchLocks.getOrPut(query) { Any() }) {
                val current = searches[query]
                if (current != null && current.until > System.currentTimeMillis() && current.limit >= limit) {
                    current
                } else {
                    fetchSearch(context, query, limit, current)
                }
            }
        }
        searches.remove(query)
        searches.putIfAbsent(query, entry)
        if (searches.size > SEARCH_MAX) searches.keys.firstOrNull()?.let { searches.remove(it) }

        val end = number * PAGE_SIZE
        val slice = entry.results.drop(end - PAGE_SIZE).take(PAGE_SIZE)
        val next = if (number < MAX_PAGES && entry.results.size > end) (number + 1).toString() else null
        return SearchPage(slice, next)
    }

    private fun fetchSearch(context: Context, query: String, limit: Int, prior: Entry?): Entry {
        val root = runYtDlp(context, "scsearch$limit:$query", flat = true)
        val entries = root.optJSONArray("entries")
            ?: throw IllegalStateException("Réponse de recherche SoundCloud invalide.")
        val seen = LinkedHashMap<String, Track>()
        for (i in 0 until entries.length()) {
            val track = normalize(entries.optJSONObject(i)) ?: continue
            seen.putIfAbsent(track.id, track)
            if (seen.size >= limit) break
        }
        // Keep the order already shown if the remote ranking shifted between
        // two batches, so "next page" never repeats or reorders results.
        val stable = LinkedHashMap<String, Track>()
        prior?.takeIf { it.until > System.currentTimeMillis() }?.results?.forEach { stable[it.id] = it }
        seen.forEach { (id, track) -> stable.putIfAbsent(id, track) }
        val now = System.currentTimeMillis()
        return Entry(
            results = stable.values.take(limit),
            limit = limit,
            exhausted = entries.length() < limit,
            until = now + SEARCH_TTL_MS,
        )
    }

    fun resolve(context: Context, input: String?): Track {
        val url = trackUrl(input)
            ?: throw IllegalArgumentException("Collez un lien de piste soundcloud.com ou un identifiant numérique.")
        return synchronized(resolveLocks.getOrPut(url) { Any() }) {
            val root = runYtDlp(context, url, flat = false)
            if (root.optString("_type") == "playlist") {
                throw IllegalStateException("Piste SoundCloud introuvable.")
            }
            val extractor = root.optString("extractor_key")
            if (extractor.isNotEmpty() && extractor != "Soundcloud") {
                throw IllegalStateException("Piste SoundCloud introuvable.")
            }
            normalize(root) ?: throw IllegalStateException("Piste SoundCloud introuvable.")
        }
    }

    // --- yt-dlp bridge ----------------------------------------------------

    /**
     * Runs yt-dlp through its Python API and returns the sanitized info dict.
     * `flat` is used for `scsearch`, which returns a playlist of stubs.
     */
    private fun runYtDlp(context: Context, target: String, flat: Boolean): JSONObject {
        AudioCache.warmUp(context)
        val python = Python.getInstance()
        val options = python.getModule("builtins").callAttr("dict")
        options.callAttr("__setitem__", "quiet", true)
        options.callAttr("__setitem__", "no_warnings", true)
        options.callAttr("__setitem__", "skip_download", true)
        options.callAttr("__setitem__", "noplaylist", !flat)
        if (flat) options.callAttr("__setitem__", "extract_flat", "in_playlist")
        val json = try {
            val ydl = python.getModule("yt_dlp").callAttr("YoutubeDL", options)
            val info = ydl.callAttr("extract_info", target, true)
            python.getModule("json").callAttr("dumps", ydl.callAttr("sanitize_info", info)).toString()
        } catch (e: Throwable) {
            throw IllegalStateException("Recherche SoundCloud échouée : ${messageOf(e)}")
        }
        return JSONObject(json)
    }

    private fun artworkOf(row: JSONObject): String {
        val candidates = ArrayList<String>()
        row.optString("thumbnail").takeIf { it.isNotEmpty() }?.let { candidates.add(it) }
        val thumbnails = row.optJSONArray("thumbnails")
        if (thumbnails != null) {
            for (i in thumbnails.length() - 1 downTo 0) {
                thumbnails.optJSONObject(i)?.optString("url")?.takeIf { it.isNotEmpty() }?.let { candidates.add(it) }
            }
        }
        return candidates.firstOrNull { it.startsWith("https://i1.sndcdn.com/") } ?: candidates.firstOrNull().orEmpty()
    }

    private fun messageOf(e: Throwable): String {
        val text = (e as? com.chaquo.python.PyException)?.message ?: e.message ?: e.toString()
        return text.lineSequence().lastOrNull { it.isNotBlank() }?.take(300) ?: text.take(300)
    }

    /** Builds the JSON body of `/api/sc/search` and `/api/sc/resolve`. */
    fun trackJson(track: Track): String = buildString {
        append("{\"id\":").append(quote(track.id))
        append(",\"url\":").append(quote(track.url))
        append(",\"provider\":\"soundcloud\"")
        append(",\"title\":").append(quote(track.title))
        append(",\"uploader\":").append(quote(track.uploader))
        append(",\"duration\":").append(track.durationSec)
        append(",\"thumbnailUrl\":").append(quote(track.thumbnailUrl))
        append("}")
    }

    fun quote(value: String): String =
        "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "") + "\""

    /** Unused but kept for symmetry with [JSONArray]-based callers. */
    fun tracks(list: List<Track>): JSONArray = JSONArray().apply { list.forEach { put(trackJson(it)) } }
}
