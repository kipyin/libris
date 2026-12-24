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
