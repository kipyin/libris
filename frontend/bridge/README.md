Wiring notes (Libris bridge; the upstream Folio main.js is not yet modified):
1. Replace the File-based openPdf(bytes) call in pdfdoc.js with openByUrl(await window.go.Service.PDFURL(id)).
2. Create one PageCache per open book. Call closeDocument() on Back to shelf.
3. On enterReader(), call shelf lifecycle enterReader. On exitReader(), recreate the renderer.
Status: untested. The mygo JS binding path (window.go.Service) is assumed from the generated-client pattern in the MyGo docs and must be verified after mygo init.
