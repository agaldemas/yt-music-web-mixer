package com.ytmusicmixer.app

import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.provider.DocumentsContract
import android.webkit.MimeTypeMap

/** SAF folder selected by the user for building and playing a local playlist. */
object MobileFolderStore {
    private const val PREFS = "mobile-folder"
    private const val URI_KEY = "tree-uri"
    private val audioExtensions = setOf("mp3", "m4a", "wav", "ogg", "flac", "aac", "opus")
    @Volatile private var treeUri: Uri? = null
    @Volatile private var folderName: String = ""
    private data class StoredFile(val uri: Uri, val size: Long)
    @Volatile private var files: Map<String, StoredFile> = emptyMap()

    data class Entry(val path: String, val name: String, val size: Long)

    @Synchronized
    fun initialize(context: Context) {
        if (treeUri != null) return
        val stored = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(URI_KEY, null)
            ?: return
        try {
            select(context, Uri.parse(stored), persist = false)
        } catch (_: Exception) {
            clear()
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
        files = scan(context, uri, rootId)
        return folderName
    }

    @Synchronized
    fun clear() {
        treeUri = null
        folderName = ""
        files = emptyMap()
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
        files = scan(context, tree, DocumentsContract.getTreeDocumentId(tree))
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

    fun size(path: String): Long = files[path]?.size ?: -1L

    fun file(path: String): Uri? {
        if (path.isBlank() || path.startsWith('/') || path.split('/').any { it.isBlank() || it == "." || it == ".." }) return null
        return files[path]?.uri
    }

    private fun scan(context: Context, tree: Uri, rootId: String): Map<String, StoredFile> {
        val result = linkedMapOf<String, StoredFile>()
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
                    if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                        walk(id, if (prefix.isEmpty()) name else "$prefix/$name")
                    } else {
                        val ext = name.substringAfterLast('.', "").lowercase()
                        if (ext in audioExtensions || name.equals("playlist.json", true)) {
                            val path = if (prefix.isEmpty() && name.equals("playlist.json", true)) {
                                "playlist.json"
                            } else if (prefix.isEmpty()) name else "$prefix/$name"
                            val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
                            val size = if (cursor.isNull(3)) -1L else cursor.getLong(3)
                            result[path] = StoredFile(uri, size)
                        }
                    }
                }
            }
        }
        walk(rootId, "")
        return result
    }

    private fun query(context: Context, uri: Uri, columns: Array<String>): Cursor? =
        context.contentResolver.query(uri, columns, null, null, null)

    fun mimeType(path: String): String {
        val extension = path.substringAfterLast('.', "").lowercase()
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: "application/octet-stream"
    }
}
