# PDF bridge

`pdf-bridge.js` connects Folio's pdf.js pipeline to the loopback Go server in `app.go`.

- `openByUrl(url)` opens a PDF with `disableRange: false` and `rangeChunkSize: 64 * 1024`. pdf.js
  requests only the byte ranges it needs; the Go server answers with `http.ServeContent`
  (`206 Partial Content`, CORS-enabled for the WebView origins).
- `openByBlob(blob)` is the browser/development fallback: it wraps an IndexedDB `Blob` in an
  object URL, revoking it on `doc.destroy()`.
- `PageCache` is a bounded LRU (default 6 canvases). Evicted canvases are passed to `disposeCanvas()`,
  which resets the 2D context, sets `canvas.width = 0; canvas.height = 0` and detaches the canvas from
  the DOM so WebKit/WebView2 release its backing store immediately. `cacheKey()` names a cached canvas
  from the page number, rounded box size, and background.
- `closeDocument()` clears the cache and cleans up/destroys the document.

`pdf-bridge.js` provides `openByUrl`, `openByBlob`, `PageCache`, `disposeCanvas`, `cacheKey`, and
`closeDocument`. Page rendering is consolidated in `frontend/app/js/pdfdoc.js`'s `renderPageToCanvas()`.

Folio integration lives in `frontend/app/js/pdfdoc.js`, which exposes `openBookDocument(meta)`
(native books use `window.mygo.call("Service.PDFURL", nativeId)`, browser books use
`openByBlob`) and routes every render through the page cache. `frontend/three/scene-lifecycle.js`
handles shelf GPU-resource release on entering the reader and rebuilding on return; Libris passes
`disposeRenderer: false` because Folio's open book shares the renderer with the shelf.

## Token-authenticated PDF reads

`Service.PDFURL` returns `/pdf/{token}/{id}.pdf` (joined with the loopback base URL). `token` is
32 random bytes, hex-encoded, generated once per process. `servePDF` checks it with a constant-time
compare before it opens the allowlisted file. A missing or wrong token is 403 and the handler writes
no file bytes. `/pdf/` accepts only `GET`, `HEAD`, and `OPTIONS`.

## Streaming backup and annotated export

`loadBookBlob(meta)` throws when `meta.nativeId != null`. Native PDFs are not fetched into a Blob.
Browser books still come from IndexedDB.

Backup, when `mygo.call` exists, is `Service.BackupBegin` → per book `Service.BackupAddNativeBook`
or `POST /backup/{token}/{jobID}/entry?name=` → `Service.BackupCommit`. Go writes a `zip.Store`
archive from disk (32 KB copy buffer). The token is checked before the job id is looked up. Cancel
and `Service.Close` delete the temp file. Without `mygo`, `makeBackup` still builds the ZIP in
`zip.js` from IndexedDB.

Annotated export of a native book reads marks, opens only the marked pages with `openNativePdf`
(Range requests), and calls `Service.ExportAnnotatedPDF`. Go copies the original file, then appends
an incremental update when there are strokes: classic xref tables (including hybrid `/XRefStm`) and
PDF 1.5 xref streams with FlateDecode, PNG predictors, and compressed object streams. Page
dictionaries keep their existing resources; new ink is one shared `q` prefix, deduplicated
ExtGState objects, and an overlay content stream. Encrypted files are rejected. A browser book
(`nativeId == null`) still goes through pdf-lib and `loadBookBlob`.
