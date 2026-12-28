package com.ytmusicmixer.app

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import java.io.File

/** SAF folder selected by the user for building and playing a local playlist. */
object MobileFolderStore {
    private const val PREFS = "mobile-folder"
    private const val URI_KEY = "tree-uri"
    private val audioExtensions = setOf("mp3", "m4a", "wav", "ogg", "flac", "aac", "opus")
    @Volatile private var treeUri: Uri? = null
    @Volatile private var folderName: String = ""
    private data class StoredFile(val uri: Uri, val size: Long)
    @Volatile private var files: Map<String, StoredFile> = emptyMap()

    /** Relative directory path → document id, so a write can target the right folder. */
    @Volatile private var dirs: Map<String, String> = emptyMap()

    /**
     * True while the selected tree answers. Android démonte un volume USB OTG
     * resté inactif : l'arbre SAF persisté devient alors injoignable alors que
     * le dossier reste « associé ». La page lit ce drapeau pour annoncer la
     * clé démontée plutôt qu'un fichier illisible (`FolderLibrary.isReachable`).
     */
    @Volatile var reachable: Boolean = true
        private set

    data class Entry(val path: String, val name: String, val size: Long)

    /** Result of a write: the relative path the file now has, and its bytes. */
    data class Written(val path: String, val name: String, val size: Long)

    @Synchronized
    fun initialize(context: Context) {
        if (treeUri != null) return
        val stored = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(URI_KEY, null)
            ?: return
        val uri = try { Uri.parse(stored) } catch (_: Exception) { return }
        // Le scan peut échouer légitimement au démarrage : clé USB pas encore
        // montée, fournisseur endormi. On garde l'URI persistée — l'oublier ici
        // rendait la playlist muette jusqu'au prochain choix de dossier — et
        // chaque lecture retentera le scan (`open`).
        try {
            select(context, uri, persist = false)
        } catch (_: Exception) {
            treeUri = uri
            // Pas de sonde ici : `initialize()` tourne sur le fil principal au
            // démarrage du serveur, et interroger le fournisseur de documents y
            // bloquait l'écran de lancement. L'état réel est publié par
            // `/api/mobile-folder` et par `FolderWatch`, hors fil principal.
        }
    }

    @Synchronized
    fun selectedUri(context: Context): Uri? {
        treeUri?.let { return it }
        val stored = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(URI_KEY, null)
            ?: return null
        return try { Uri.parse(stored) } catch (_: Exception) { null }
    }

    @Synchronized
    fun select(context: Context, uri: Uri, persist: Boolean = true): String {
        treeUri = uri
        if (persist) context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(URI_KEY, uri.toString()).apply()
        val rootId = DocumentsContract.getTreeDocumentId(uri)
        val root = DocumentsContract.buildDocumentUriUsingTree(uri, rootId)
        folderName = query(context, root, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME))
            ?.use { if (it.moveToFirst()) it.getString(0) else null }
            ?.takeIf { it.isNotBlank() } ?: "Dossier"
        val scanned = scan(context, uri, rootId)
        files = scanned.first
        dirs = scanned.second
        return folderName
    }

    @Synchronized
    fun clear() {
        treeUri = null
        folderName = ""
        files = emptyMap()
        dirs = emptyMap()
    }

    fun isSelected(): Boolean = treeUri != null
    fun name(): String = folderName

    fun entries(): List<Entry> = files.filterKeys { path ->
        path != "playlist.json" && path.substringAfterLast('.', "").lowercase() in audioExtensions
    }.map { (path, file) ->
        Entry(path, path.substringAfterLast('/'), file.size)
    }.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.path })

    @Synchronized
    fun refresh(context: Context) {
        val tree = treeUri ?: return
        // Un fournisseur injoignable (clé USB démontée) lève une exception :
        // on garde alors l'instantané précédent, et la lecture répond 410.
        val scanned = try {
            scan(context, tree, DocumentsContract.getTreeDocumentId(tree))
        } catch (_: Exception) {
            reachable = false
            return
        }
        files = scanned.first
        dirs = scanned.second
        reachable = true
    }

    /**
     * Le volume du dossier associé est-il encore monté ? Les racines du
     * fournisseur de documents sont la seule réponse fiable : quand Android
     * démonte une clé USB OTG, la racine du volume disparaît de la liste, alors
     * que la racine du dossier continue de répondre aux requêtes — c'est ce qui
     * faisait croire le dossier joignable. `null` quand le fournisseur ne sait
     * pas répondre : on retombe alors sur la sonde du document.
     */
    private fun volumeListed(context: Context, tree: Uri): Boolean? {
        val authority = tree.authority ?: return null
        val rootId = try {
            DocumentsContract.getTreeDocumentId(tree).substringBefore(':')
        } catch (_: Exception) {
            return null
        }
        if (rootId.isEmpty()) return null
        val cursor = try {
            context.contentResolver.query(
                DocumentsContract.buildRootsUri(authority),
                arrayOf(DocumentsContract.Root.COLUMN_ROOT_ID),
                null, null, null,
            )
        } catch (_: Exception) {
            return null
        }
        if (cursor == null) return null
        return try {
            cursor.use { c ->
                var listed = false
                while (c.moveToNext()) {
                    if (c.getString(0) == rootId) { listed = true; break }
                }
                listed
            }
        } catch (_: Exception) {
            null
        }
    }

    /** Sonde de repli : un fournisseur quelconque répond-il sur la racine ? */
    private fun documentAnswers(context: Context, tree: Uri): Boolean {
        val rootId = try {
            DocumentsContract.getTreeDocumentId(tree)
        } catch (_: Exception) {
            return false
        }
        val root = DocumentsContract.buildDocumentUriUsingTree(tree, rootId)
        val cursor = try {
            query(context, root, arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID))
        } catch (_: Exception) {
            null
        }
        return try {
            cursor?.use { it.moveToFirst() } == true
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Le dossier associé répond-il encore ? `FolderWatch` l'appelle pendant la
     * veille — cette activité est ce qui évite l'éjection du volume resté
     * inactif — et au retour du volume, où l'arbre est rescané avant de rendre
     * la main. Un volume démonté laisse un instantané et des URI périmés dans
     * le dernier scan : c'est cette sonde qui les invalide.
     */
    @Synchronized
    fun probe(context: Context): Boolean {
        val tree = treeUri ?: selectedUri(context) ?: return false
        treeUri = tree
        val alive = volumeListed(context, tree) ?: documentAnswers(context, tree)
        val was = reachable
        reachable = alive
        if (alive && !was) refresh(context)
        return alive
    }

    @Synchronized
    fun writePlaylist(context: Context, text: String): Boolean {
        val tree = treeUri ?: return false
        val rootId = DocumentsContract.getTreeDocumentId(tree)
        val root = DocumentsContract.buildDocumentUriUsingTree(tree, rootId)
        val existing = files.entries.firstOrNull { it.key.equals("playlist.json", ignoreCase = true) }?.value
        val uri = existing?.uri ?: DocumentsContract.createDocument(
            context.contentResolver, root, "application/json", "playlist.json",
        ) ?: return false
        val bytes = text.toByteArray(Charsets.UTF_8)
        val output = context.contentResolver.openOutputStream(uri, "wt") ?: return false
        output.use { it.write(bytes) }
        files = files.toMutableMap().apply { put("playlist.json", StoredFile(uri, bytes.size.toLong())) }
        return true
    }

    /**
     * Writes [bytes] as [rawName] inside the selected folder.
     *
     * [replacePath] is the entry the new file supersedes (a renamed MP3): the
     * write lands in the same sub-directory and the old document is deleted,
     * which is what the desktop route does to the library on disk.
     */
    @Synchronized
    fun writeAudio(context: Context, rawName: String, bytes: ByteArray, replacePath: String?): Written? {
        val tree = treeUri ?: return null
        val name = sanitizeName(rawName) ?: return null
        val rootId = DocumentsContract.getTreeDocumentId(tree)
        val parentPath = replacePath?.substringBeforeLast('/', "") ?: ""
        val parentId = if (parentPath.isEmpty()) rootId else dirs[parentPath] ?: return null
        val resolver = context.contentResolver
        val existing = findChild(context, tree, parentId, name)
        val uri = existing ?: DocumentsContract.createDocument(
            resolver,
            DocumentsContract.buildDocumentUriUsingTree(tree, parentId),
            mimeFor(name),
            name,
        ) ?: return null
        try {
            val output = resolver.openOutputStream(uri, "wt") ?: return null
            output.use { it.write(bytes) }
        } catch (_: Exception) {
            return null
        }
        val newPath = if (parentPath.isEmpty()) name else "$parentPath/$name"
        // Only a *different* document is deleted: rewriting a file onto itself
        // must never remove the entry it just wrote.
        val replaced = replacePath?.let { files[it] }
        if (replaced != null && replaced.uri != uri) {
            try { DocumentsContract.deleteDocument(resolver, replaced.uri) } catch (_: Exception) { }
        }
        files = files.toMutableMap().apply {
            if (replacePath != null) remove(replacePath)
            put(newPath, StoredFile(uri, bytes.size.toLong()))
        }
        return Written(newPath, name, bytes.size.toLong())
    }

    /**
     * Saves [bytes] where the user can find them without a selected folder:
     * the shared Downloads collection (API 29+), or the app's own external
     * Music directory on older devices, which have no scoped-storage waiver.
     */
    fun saveToDownloads(context: Context, rawName: String, bytes: ByteArray): String? {
        val name = sanitizeName(rawName) ?: return null
        // MediaStore renomme un document dont l'extension ne correspond pas au
        // MIME déclaré : un export `playlist-….json` annoncé en `audio/mpeg`
        // arrivait dans Téléchargements sous le nom `playlist-….json.mp3`.
        val mime = mimeFor(name)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mime)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val resolver = context.contentResolver
            val uri = try {
                resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            } catch (_: Exception) {
                null
            } ?: return writeExternalFilesDir(context, name, bytes)
            try {
                val output = resolver.openOutputStream(uri, "wt") ?: return null
                output.use { it.write(bytes) }
            } catch (_: Exception) {
                try { resolver.delete(uri, null, null) } catch (_: Exception) { }
                return null
            }
            values.clear()
            values.put(MediaStore.Downloads.IS_PENDING, 0)
            try { resolver.update(uri, values, null, null) } catch (_: Exception) { }
            return "Download/$name"
        }
        return writeExternalFilesDir(context, name, bytes)
    }

    private fun writeExternalFilesDir(context: Context, name: String, bytes: ByteArray): String? {
        val root = context.getExternalFilesDir(Environment.DIRECTORY_MUSIC) ?: context.filesDir
        val dir = File(root, "YT Music Mixer").apply { mkdirs() }
        val target = File(dir, name)
        return try {
            target.outputStream().use { it.write(bytes) }
            target.absolutePath
        } catch (_: Exception) {
            null
        }
    }

    fun size(path: String): Long = files[path]?.size ?: -1L

    fun file(path: String): Uri? {
        if (path.isBlank() || path.startsWith('/') || path.split('/').any { it.isBlank() || it == "." || it == ".." }) return null
        return files[path]?.uri
    }

    /** Open document: its URI, a live descriptor, and the size read from it. */
    class Opened(val uri: Uri, val descriptor: ParcelFileDescriptor, val size: Long)

    /**
     * Opens [path] for streaming, re-scanning the tree once when the cached
     * document no longer answers.
     *
     * A USB stick is unmounted by the system when it idles, then remounted: its
     * cached size goes stale and a document id can come back different, which
     * used to leave every playlist row answering 404 until the user picked the
     * folder again. The size is taken from the descriptor, never from the scan
     * snapshot — a stale Content-Length truncated playback to the previous
     * file's length and the `<audio>` element then reported an unreadable file.
     */
    @Synchronized
    fun open(context: Context, path: String): Opened? {
        openOnce(context, path)?.let { return it }
        refresh(context)
        return openOnce(context, path)
    }

    private fun openOnce(context: Context, path: String): Opened? {
        val uri = file(path) ?: return null
        val descriptor = try {
            context.contentResolver.openFileDescriptor(uri, "r")
        } catch (_: Exception) {
            null
        } ?: return null
        val size = try { descriptor.statSize } catch (_: Exception) { -1L }
        return Opened(uri, descriptor, size)
    }

    /** A file name, never a path: no separator, no traversal, no control byte. */
    private fun sanitizeName(rawName: String): String? {
        val trimmed = rawName.trim()
        if (trimmed.isEmpty() || trimmed.length > 180) return null
        if (trimmed == "." || trimmed == "..") return null
        if (trimmed.contains('/') || trimmed.contains('\\')) return null
        if (trimmed.any { it.code < 32 }) return null
        val hasExtension = trimmed.substringAfterLast('.', "").isNotEmpty()
        return if (hasExtension) trimmed else "$trimmed.mp3"
    }

    private fun mimeFor(name: String): String =
        MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
            ?: "audio/mpeg"

    /** Existing child of [parentId] with the same display name, case aside. */
    private fun findChild(context: Context, tree: Uri, parentId: String, name: String): Uri? {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId)
        val columns = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        )
        query(context, children, columns)?.use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getString(0) ?: continue
                val display = cursor.getString(1) ?: continue
                if (display.equals(name, ignoreCase = true)) {
                    return DocumentsContract.buildDocumentUriUsingTree(tree, id)
                }
            }
        }
        return null
    }

    private fun scan(context: Context, tree: Uri, rootId: String): Pair<Map<String, StoredFile>, Map<String, String>> {
        val result = linkedMapOf<String, StoredFile>()
        val directories = linkedMapOf<String, String>()
        fun walk(documentId: String, prefix: String) {
            val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, documentId)
            val columns = arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
            )
            query(context, children, columns)?.use { cursor ->
                while (cursor.moveToNext()) {
                    val id = cursor.getString(0) ?: continue
                    val name = cursor.getString(1)?.takeIf { it.isNotBlank() } ?: continue
                    val mime = cursor.getString(2) ?: ""
                    val path = if (prefix.isEmpty()) name else "$prefix/$name"
                    if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                        directories[path] = id
                        walk(id, path)
                    } else {
                        val ext = name.substringAfterLast('.', "").lowercase()
                        if (ext in audioExtensions || name.equals("playlist.json", true)) {
                            val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
                            val size = if (cursor.isNull(3)) -1L else cursor.getLong(3)
                            result[path] = StoredFile(uri, size)
                        }
                    }
                }
            }
        }
        walk(rootId, "")
        return result to directories
    }

    private fun query(context: Context, uri: Uri, columns: Array<String>): Cursor? =
        context.contentResolver.query(uri, columns, null, null, null)

    fun mimeType(path: String): String {
        val extension = path.substringAfterLast('.', "").lowercase()
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: "application/octet-stream"
    }
}
