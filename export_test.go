package main

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo"
)

func TestBackupStreamsNativeBook(t *testing.T) {
	s := newTestService(t)
	s.baseURL = "http://127.0.0.1:9"
	dir := t.TempDir()
	pdf := bytes.Repeat([]byte("ABCDE"), 2000)
	src := filepath.Join(dir, "book.pdf")
	if err := os.WriteFile(src, pdf, 0o644); err != nil {
		t.Fatal(err)
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "out", "lib.zip")
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		t.Fatal(err)
	}
	sess, err := s.backupBeginAtPath(dest)
	if err != nil {
		t.Fatal(err)
	}
	if sess.Canceled || sess.JobID == "" || !strings.Contains(sess.UploadURL, "/backup/"+s.token+"/"+sess.JobID+"/entry") {
		t.Fatalf("session = %+v", sess)
	}
	if err := s.BackupAddNativeBook(sess.JobID, book.ID, `PDFs\Book.pdf`); err != nil {
		t.Fatal(err)
	}
	body := []byte(`{"folio":1,"books":[]}`)
	req := httptest.NewRequest(http.MethodPost, "/backup/"+s.token+"/"+sess.JobID+"/entry?name=library.json", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	s.handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("post status = %d body=%s", rec.Code, rec.Body.Bytes())
	}
	if err := s.BackupCommit(sess.JobID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(sess.Path); err != nil {
		t.Fatal(err)
	}
	zr, err := zip.OpenReader(dest)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	got := map[string][]byte{}
	for _, f := range zr.File {
		if f.Method != zip.Store {
			t.Fatalf("%s method = %d, want store", f.Name, f.Method)
		}
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			t.Fatal(err)
		}
		got[f.Name] = b
	}
	if !bytes.Equal(got["PDFs/Book.pdf"], pdf) || !bytes.Equal(got["library.json"], body) {
		t.Fatalf("zip entries = %v", mapsKeys(got))
	}
	// The temp file is gone and the session cannot be reused.
	if matches, _ := filepath.Glob(filepath.Join(dir, "out", ".libris-backup-*")); len(matches) != 0 {
		t.Fatalf("temp zip left behind: %v", matches)
	}
	if err := s.BackupCommit(sess.JobID); err == nil {
		t.Fatal("commit after commit should fail")
	}
}

func TestBackupTokenBeforeJobLookup(t *testing.T) {
	s := newTestService(t)
	dest := filepath.Join(t.TempDir(), "lib.zip")
	sess, err := s.backupBeginAtPath(dest)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.BackupAbort(sess.JobID) })
	cases := []struct {
		name string
		path string
		code int
	}{
		{"wrong token unknown job", "/backup/deadbeef/no-such-job/entry?name=a.txt", http.StatusForbidden},
		{"missing token", "/backup/entry?name=a.txt", http.StatusForbidden},
		{"empty token", "/backup//" + sess.JobID + "/entry?name=a.txt", http.StatusForbidden},
		{"unknown job", "/backup/" + s.token + "/no-such-job/entry?name=a.txt", http.StatusNotFound},
		{"bad name", "/backup/" + s.token + "/" + sess.JobID + "/entry?name=../x", http.StatusBadRequest},
		{"absolute name", "/backup/" + s.token + "/" + sess.JobID + "/entry?name=/etc/passwd", http.StatusBadRequest},
		{"nul name", "/backup/" + s.token + "/" + sess.JobID + "/entry?name=a%00b", http.StatusBadRequest},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader("x"))
			rec := httptest.NewRecorder()
			s.handler().ServeHTTP(rec, req)
			if rec.Code != tc.code {
				t.Fatalf("status = %d, want %d; body=%s", rec.Code, tc.code, rec.Body.Bytes())
			}
		})
	}
	// PDF stays GET/HEAD/OPTIONS. A POST must not be treated as an upload.
	pdfReq := httptest.NewRequest(http.MethodPost, "/pdf/"+s.token+"/1.pdf", strings.NewReader("x"))
	pdfRec := httptest.NewRecorder()
	s.handler().ServeHTTP(pdfRec, pdfReq)
	if pdfRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST /pdf status = %d, want 405", pdfRec.Code)
	}
	pre := httptest.NewRequest(http.MethodOptions, "/backup/"+s.token+"/"+sess.JobID+"/entry", nil)
	pre.Header.Set("Origin", "http://localhost:5173")
	preRec := httptest.NewRecorder()
	s.handler().ServeHTTP(preRec, pre)
	if preRec.Code != http.StatusNoContent {
		t.Fatalf("preflight = %d", preRec.Code)
	}
	if got := preRec.Header().Get("Access-Control-Allow-Methods"); got != "POST, OPTIONS" {
		t.Fatalf("backup Allow-Methods = %q", got)
	}
	foreign := httptest.NewRequest(http.MethodPost, "/backup/"+s.token+"/"+sess.JobID+"/entry?name=a.txt", strings.NewReader("x"))
	foreign.Header.Set("Origin", "https://evil.example")
	foreignRec := httptest.NewRecorder()
	s.handler().ServeHTTP(foreignRec, foreign)
	if foreignRec.Code != http.StatusForbidden {
		t.Fatalf("foreign origin = %d", foreignRec.Code)
	}
	getBackup := httptest.NewRequest(http.MethodGet, "/backup/"+s.token+"/"+sess.JobID+"/entry", nil)
	getRec := httptest.NewRecorder()
	s.handler().ServeHTTP(getRec, getBackup)
	if getRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET backup = %d, want 405", getRec.Code)
	}
}

func TestBackupRejectsTraversalAndUnknownBooks(t *testing.T) {
	s := newTestService(t)
	src := filepath.Join(t.TempDir(), "book.pdf")
	if err := os.WriteFile(src, []byte("%PDF"), 0o644); err != nil {
		t.Fatal(err)
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	sess, err := s.backupBeginAtPath(filepath.Join(t.TempDir(), "lib.zip"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.BackupAbort(sess.JobID)
	for _, name := range []string{"", "../x", "/abs", "foo/../../x", "a\x00b", "foo/../bar", ".", "..", "foo//bar"} {
		if err := s.BackupAddNativeBook(sess.JobID, book.ID, name); err == nil {
			t.Fatalf("accepted zip name %q", name)
		}
	}
	if err := s.BackupAddNativeBook(sess.JobID, book.ID+99, "PDFs/a.pdf"); err == nil {
		t.Fatal("unknown book was accepted")
	}
	if err := s.BackupAddNativeBook("nope", book.ID, "PDFs/a.pdf"); err == nil {
		t.Fatal("unknown job was accepted")
	}
}

func TestBackupAbortAndCloseRemoveTemp(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	sess, err := s.backupBeginAtPath(filepath.Join(dir, "lib.zip"))
	if err != nil {
		t.Fatal(err)
	}
	matches, _ := filepath.Glob(filepath.Join(dir, ".libris-backup-*"))
	if len(matches) != 1 {
		t.Fatalf("temp files = %v", matches)
	}
	if err := s.BackupAbort(sess.JobID); err != nil {
		t.Fatal(err)
	}
	if err := s.BackupAbort(sess.JobID); err != nil {
		t.Fatal("abort is not idempotent")
	}
	if _, err := os.Stat(matches[0]); !os.IsNotExist(err) {
		t.Fatalf("temp file still there: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "lib.zip")); !os.IsNotExist(err) {
		t.Fatal("abort created the destination")
	}

	sess, err = s.backupBeginAtPath(filepath.Join(dir, "other.zip"))
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	left, _ := filepath.Glob(filepath.Join(dir, ".libris-backup-*"))
	if len(left) != 0 {
		t.Fatalf("Close left temp files: %v", left)
	}
}

func TestBackupLargeFileStaysFlat(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	const size = 4 << 20
	src := filepath.Join(dir, "big.pdf")
	f, err := os.Create(src)
	if err != nil {
		t.Fatal(err)
	}
	chunk := bytes.Repeat([]byte("0123456789abcdef"), 64*1024)
	written := 0
	for written < size {
		n, err := f.Write(chunk[:min(len(chunk), size-written)])
		written += n
		if err != nil {
			t.Fatal(err)
		}
	}
	f.Close()
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "lib.zip")
	sess, err := s.backupBeginAtPath(dest)
	if err != nil {
		t.Fatal(err)
	}
	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)
	if err := s.BackupAddNativeBook(sess.JobID, book.ID, "PDFs/big.pdf"); err != nil {
		t.Fatal(err)
	}
	if err := s.BackupCommit(sess.JobID); err != nil {
		t.Fatal(err)
	}
	runtime.GC()
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	if delta := after.TotalAlloc - before.TotalAlloc; delta > 2<<20 {
		t.Fatalf("backup allocated %d bytes for a %d byte file", delta, size)
	}
	zr, err := zip.OpenReader(dest)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	if len(zr.File) != 1 || zr.File[0].Method != zip.Store || zr.File[0].UncompressedSize64 != size {
		t.Fatalf("entry = %+v", zr.File[0].FileHeader)
	}
}

func TestAnnotateClassicXRef(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildClassicPDF(t, classicOpts{})
	src := filepath.Join(dir, "book.pdf")
	if err := os.WriteFile(src, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "out.pdf")
	res, err := s.exportAnnotatedPDFToPath(dest, ExportAnnotatedRequest{
		BookID: book.ID,
		Pages: []AnnotatedPage{{
			Page: 1,
			Strokes: []AnnotatedStroke{{
				RGB: [3]float64{1, 0, 0}, Opacity: 0.5, BlendMode: "Normal",
				Polygons: [][]float64{{10.5, 20.25, 30, 20.25, 30, 40}},
			}},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Count != 1 || res.Path != dest {
		t.Fatalf("result = %+v", res)
	}
	out := mustRead(t, dest)
	if !bytes.HasPrefix(out, raw) {
		t.Fatal("annotated file does not start with the original bytes")
	}
	suffix := out[len(raw):]
	for _, want := range []string{"10.5 20.25 m", "30 40 l", "/LibrisGS0 gs", "1 0 0 rg", "q\n", "f\n"} {
		if !bytes.Contains(suffix, []byte(want)) {
			t.Fatalf("suffix missing %q", want)
		}
	}
	off := startXRefOf(t, out)
	if !bytes.HasPrefix(out[off:], []byte("xref\n")) {
		t.Fatalf("startxref %d -> %q", off, out[off:min(len(out), int(off)+12)])
	}
	if !bytes.Contains(suffix, []byte(fmt.Sprintf("/Prev %d", startXRefOf(t, raw)))) {
		t.Fatal("trailer /Prev does not point at the original xref")
	}
	doc := mustOpen(t, out)
	page := mustPage(t, doc, 1)
	arr, ok := page.get("Contents").(*pdfArray)
	if !ok || len(arr.items) != 3 {
		t.Fatalf("contents = %#v", page.get("Contents"))
	}
	resDict, err := doc.resolveDict(page.get("Resources"))
	if err != nil {
		t.Fatal(err)
	}
	ext, err := doc.resolveDict(resDict.get("ExtGState"))
	if err != nil {
		t.Fatal(err)
	}
	if ext.get("LibrisGS0") == nil || resDict.get("Font") == nil {
		t.Fatalf("resources lost: %v / %v", resDict.keys, ext.keys)
	}
}

func TestAnnotateZeroMarksIsByteCopy(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildClassicPDF(t, classicOpts{})
	src := filepath.Join(dir, "book.pdf")
	os.WriteFile(src, raw, 0o644)
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "out.pdf")
	res, err := s.exportAnnotatedPDFToPath(dest, ExportAnnotatedRequest{BookID: book.ID})
	if err != nil {
		t.Fatal(err)
	}
	if res.Count != 0 || !bytes.Equal(mustRead(t, dest), raw) {
		t.Fatal("zero-mark export changed the file or the count")
	}
	// Out-of-range pages are skipped and do not rewrite the file.
	res, err = s.exportAnnotatedPDFToPath(filepath.Join(dir, "skip.pdf"), ExportAnnotatedRequest{
		BookID: book.ID,
		Pages:  []AnnotatedPage{{Page: 9, Strokes: []AnnotatedStroke{{Polygons: [][]float64{{1, 2, 3, 4, 5, 6}}}}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Count != 0 || !bytes.Equal(mustRead(t, res.Path), raw) {
		t.Fatal("out-of-range page was not skipped")
	}
}

func TestAnnotateNullEncryptIsUnencrypted(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildClassicPDF(t, classicOpts{nullEncrypt: true})
	src := filepath.Join(dir, "book.pdf")
	if err := os.WriteFile(src, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	doc := mustOpen(t, raw)
	if _, ok := doc.trailer.get("Encrypt").(pdfNull); !ok {
		t.Fatalf("Encrypt = %T", doc.trailer.get("Encrypt"))
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	res, err := s.exportAnnotatedPDFToPath(filepath.Join(dir, "out.pdf"), ExportAnnotatedRequest{
		BookID: book.ID,
		Pages:  []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{{BlendMode: "Normal", Opacity: 1, Polygons: [][]float64{{1, 2, 3, 4, 5, 6}}}}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Count != 1 {
		t.Fatalf("count = %d", res.Count)
	}
}

func TestDecodeStructuralTextFilters(t *testing.T) {
	hexSt := &pdfStream{dict: &pdfDict{}, data: []byte("4D 61\n6E 20>99")}
	hexSt.dict.set("Filter", pdfName("ASCIIHexDecode"))
	got, err := decodeStream(hexSt)
	if err != nil {
		t.Fatal(err)
	}
	// 4D 61 6E 20 is "Man ". '>' ends the stream, so the trailing 99 is not data.
	if !bytes.Equal(got, []byte("Man ")) {
		t.Fatalf("hex = %q", got)
	}
	odd := &pdfStream{dict: &pdfDict{}, data: []byte("4>")}
	odd.dict.set("Filter", pdfName("ASCIIHexDecode"))
	got, err = decodeStream(odd)
	if err != nil {
		t.Fatal(err)
	}
	// One leftover nibble is padded with zero: 0x4 -> 0x40.
	if !bytes.Equal(got, []byte{0x40}) {
		t.Fatalf("odd hex = %x", got)
	}

	a85 := &pdfStream{dict: &pdfDict{}, data: []byte("9jqo^~>")}
	a85.dict.set("Filter", pdfName("ASCII85Decode"))
	got, err = decodeStream(a85)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, []byte("Man ")) {
		t.Fatalf("ascii85 = %q", got)
	}
	partial := &pdfStream{dict: &pdfDict{}, data: []byte("5l~>")}
	partial.dict.set("Filter", pdfName("ASCII85Decode"))
	got, err = decodeStream(partial)
	if err != nil {
		t.Fatal(err)
	}
	// "A" encodes as the two-character group 5l.
	if !bytes.Equal(got, []byte{'A'}) {
		t.Fatalf("partial ascii85 = %x", got)
	}
	zeros := &pdfStream{dict: &pdfDict{}, data: []byte("z~>")}
	zeros.dict.set("Filter", pdfName("ASCII85Decode"))
	got, err = decodeStream(zeros)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, []byte{0, 0, 0, 0}) {
		t.Fatalf("z = %x", got)
	}
	lzw := &pdfStream{dict: &pdfDict{}, data: []byte{0}}
	lzw.dict.set("Filter", pdfName("LZWDecode"))
	if _, err := decodeStream(lzw); err == nil || !strings.Contains(err.Error(), "unsupported filter LZWDecode") {
		t.Fatalf("lzw err = %v", err)
	}
}

func TestAnnotateASCIIHexXRefStream(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildASCIIHexXRefPDF(t)
	src := filepath.Join(dir, "book.pdf")
	if err := os.WriteFile(src, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	if mustPage(t, mustOpen(t, raw), 1).get("MediaBox") == nil {
		t.Fatal("ASCIIHex xref did not resolve the page")
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	res, err := s.exportAnnotatedPDFToPath(filepath.Join(dir, "out.pdf"), ExportAnnotatedRequest{
		BookID: book.ID,
		Pages:  []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{{BlendMode: "Normal", Opacity: 1, Polygons: [][]float64{{1, 2, 3, 4, 5, 6}}}}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Count != 1 {
		t.Fatalf("count = %d", res.Count)
	}
}

func TestAnnotateRejectsEncrypted(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildClassicPDF(t, classicOpts{encrypt: true})
	src := filepath.Join(dir, "book.pdf")
	os.WriteFile(src, raw, 0o644)
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "out.pdf")
	_, err = s.exportAnnotatedPDFToPath(dest, ExportAnnotatedRequest{
		BookID: book.ID,
		Pages:  []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{{BlendMode: "Normal", Polygons: [][]float64{{1, 2, 3, 4, 5, 6}}}}}},
	})
	if err == nil || !strings.Contains(err.Error(), "encrypted PDFs are not supported") {
		t.Fatalf("err = %v", err)
	}
	if _, statErr := os.Stat(dest); !os.IsNotExist(statErr) {
		t.Fatal("encrypted export left a destination file")
	}
}

func TestAnnotateInheritedResourcesAndRotation(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildClassicPDF(t, classicOpts{inherit: true, rotate: 90, crop: true})
	src := filepath.Join(dir, "book.pdf")
	os.WriteFile(src, raw, 0o644)
	book, _ := s.AddBookPath(src)
	dest := filepath.Join(dir, "out.pdf")
	res, err := s.exportAnnotatedPDFToPath(dest, ExportAnnotatedRequest{
		BookID: book.ID,
		Pages: []AnnotatedPage{{
			Page: 2,
			Strokes: []AnnotatedStroke{
				{RGB: [3]float64{0, 0, 1}, Opacity: 1, BlendMode: "Multiply", Polygons: [][]float64{{1, 2, 3, 4, 5, 6}, {1, 1, 2, 2, 3, 1}}},
				{RGB: [3]float64{0, 0, 1}, Opacity: 1, BlendMode: "Multiply", Polygons: [][]float64{{8, 8, 9, 8, 9, 9}}},
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Count != 2 {
		t.Fatalf("count = %d", res.Count)
	}
	out := mustRead(t, dest)
	suffix := out[len(raw):]
	for _, want := range []string{"/Rotate 90", "/CropBox [10 20 200 400]", "/GSKeep", "/F1", "/LibrisGS0", "/Multiply", "1 0 R"} {
		if !bytes.Contains(suffix, []byte(want)) {
			t.Fatalf("suffix missing %q\n%s", want, suffix)
		}
	}
	// Two identical strokes share one ExtGState.
	if bytes.Contains(suffix, []byte("/LibrisGS1")) {
		t.Fatal("duplicate graphics state")
	}
	doc := mustOpen(t, out)
	page := mustPage(t, doc, 2)
	if _, ok := page.get("Resources").(*pdfDict); !ok {
		t.Fatalf("resources = %T", page.get("Resources"))
	}
}

func TestAnnotateSkipsUnmarkedSubtree(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildSplitTreePDF(t)
	src := filepath.Join(dir, "book.pdf")
	os.WriteFile(src, raw, 0o644)
	book, _ := s.AddBookPath(src)
	dest := filepath.Join(dir, "out.pdf")
	res, err := s.exportAnnotatedPDFToPath(dest, ExportAnnotatedRequest{
		BookID: book.ID,
		Pages:  []AnnotatedPage{{Page: 3, Strokes: []AnnotatedStroke{{BlendMode: "Normal", Opacity: 1, Polygons: [][]float64{{1, 2, 3, 4, 5, 6}}}}}},
	})
	if err != nil {
		t.Fatalf("walking the unmarked subtree: %v", err)
	}
	if res.Count != 1 {
		t.Fatalf("count = %d", res.Count)
	}
}

func TestAnnotateXRefStreamAndObjStm(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildXRefStreamPDF(t)
	src := filepath.Join(dir, "book.pdf")
	os.WriteFile(src, raw, 0o644)
	// The fixture itself must be readable, including the compressed object stream.
	if page := mustPage(t, mustOpen(t, raw), 1); page.get("Contents") == nil {
		t.Fatal("fixture page has no contents")
	}
	book, _ := s.AddBookPath(src)
	dest := filepath.Join(dir, "out.pdf")
	res, err := s.exportAnnotatedPDFToPath(dest, ExportAnnotatedRequest{
		BookID: book.ID,
		Pages: []AnnotatedPage{{
			Page: 1,
			Strokes: []AnnotatedStroke{{
				RGB: [3]float64{0, 1, 0}, Opacity: 0.25, BlendMode: "Multiply",
				Polygons: [][]float64{{12.5, 34.5, 40, 34.5, 40, 60}},
			}},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Count != 1 {
		t.Fatalf("count = %d", res.Count)
	}
	out := mustRead(t, dest)
	if !bytes.HasPrefix(out, raw) {
		t.Fatal("update is not a prefix-preserving incremental write")
	}
	suffix := out[len(raw):]
	if !bytes.Contains(suffix, []byte("/Type /XRef")) || !bytes.Contains(suffix, []byte("12.5 34.5 m")) {
		t.Fatal("xref-stream update missing the stream or the stroke")
	}
	off := startXRefOf(t, out)
	if !bytes.Contains(out[off:min(len(out), int(off)+80)], []byte(" obj")) {
		t.Fatalf("startxref %d does not point at the xref object", off)
	}
	doc := mustOpen(t, out)
	page := mustPage(t, doc, 1)
	if _, ok := page.get("Contents").(*pdfArray); !ok {
		t.Fatalf("rewritten contents = %T", page.get("Contents"))
	}
}

func TestAnnotateHybridXRefStm(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildHybridPDF(t)
	src := filepath.Join(dir, "book.pdf")
	os.WriteFile(src, raw, 0o644)
	if mustPage(t, mustOpen(t, raw), 1).get("MediaBox") == nil {
		t.Fatal("hybrid fixture did not resolve the page")
	}
	book, _ := s.AddBookPath(src)
	dest := filepath.Join(dir, "out.pdf")
	if _, err := s.exportAnnotatedPDFToPath(dest, ExportAnnotatedRequest{
		BookID: book.ID,
		Pages:  []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{{BlendMode: "Normal", Opacity: 1, Polygons: [][]float64{{1, 2, 3, 4, 5, 6}}}}}},
	}); err != nil {
		t.Fatal(err)
	}
	out := mustRead(t, dest)
	if !bytes.HasPrefix(out[startXRefOf(t, out):], []byte("xref\n")) {
		t.Fatal("hybrid file should keep a classic incremental xref")
	}
}

func TestSaveDialogDoesNotSwallowErrors(t *testing.T) {
	s := newTestService(t)
	src := filepath.Join(t.TempDir(), "book.pdf")
	if err := os.WriteFile(src, buildClassicPDF(t, classicOpts{}), 0o644); err != nil {
		t.Fatal(err)
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	boom := errors.New("save dialog failed")
	cases := []struct {
		name    string
		dest    string
		err     error
		cancel  bool
		wantErr error
	}{
		{name: "canceled", dest: "", err: mygo.ErrCanceled, cancel: true},
		{name: "empty path", dest: "", err: nil, cancel: true},
		{name: "dialog error", dest: "", err: boom, wantErr: boom},
	}
	for _, tc := range cases {
		t.Run("backup/"+tc.name, func(t *testing.T) {
			s.saveDialog = func(mygo.SaveDialogOptions) (string, error) { return tc.dest, tc.err }
			got, err := s.BackupBegin(context.Background(), "Folio.zip")
			if tc.wantErr != nil {
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("err = %v", err)
				}
				if got.Canceled {
					t.Fatal("dialog error was reported as canceled")
				}
				return
			}
			if err != nil || !got.Canceled {
				t.Fatalf("session = %+v, err = %v", got, err)
			}
		})
		t.Run("export/"+tc.name, func(t *testing.T) {
			s.saveDialog = func(mygo.SaveDialogOptions) (string, error) { return tc.dest, tc.err }
			got, err := s.ExportAnnotatedPDF(context.Background(), ExportAnnotatedRequest{BookID: book.ID, DefaultName: "out.pdf"})
			if tc.wantErr != nil {
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("err = %v", err)
				}
				if got.Canceled {
					t.Fatal("dialog error was reported as canceled")
				}
				return
			}
			if err != nil || !got.Canceled {
				t.Fatalf("result = %+v, err = %v", got, err)
			}
		})
	}
}

func TestAnnotateHybridFreePlaceholderKeepsCompressedPage(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildHybridFreePagePDF(t)
	src := filepath.Join(dir, "book.pdf")
	if err := os.WriteFile(src, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	if mustPage(t, mustOpen(t, raw), 1).get("MediaBox") == nil {
		t.Fatal("compressed page was hidden by the classic free placeholder")
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "out.pdf")
	res, err := s.exportAnnotatedPDFToPath(dest, ExportAnnotatedRequest{
		BookID: book.ID,
		Pages:  []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{{BlendMode: "Normal", Opacity: 1, Polygons: [][]float64{{1, 2, 3, 4, 5, 6}}}}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Count != 1 {
		t.Fatalf("count = %d", res.Count)
	}
	if mustPage(t, mustOpen(t, mustRead(t, dest)), 1).get("Contents") == nil {
		t.Fatal("annotated hybrid file did not round-trip")
	}
}

func TestAnnotateKeepsEncryptFromOlderTrailer(t *testing.T) {
	s := newTestService(t)
	raw := buildEncryptedIncrementalPDF(t)
	src := filepath.Join(t.TempDir(), "book.pdf")
	if err := os.WriteFile(src, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.exportAnnotatedPDFToPath(filepath.Join(t.TempDir(), "out.pdf"), ExportAnnotatedRequest{
		BookID: book.ID,
		Pages:  []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{{BlendMode: "Normal", Opacity: 1, Polygons: [][]float64{{1, 2, 3, 4, 5, 6}}}}}},
	})
	if !errors.Is(err, errEncrypted) {
		t.Fatalf("err = %v", err)
	}
}

func TestAnnotateIndirectContentsAndKids(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildIndirectPageArraysPDF(t)
	src := filepath.Join(dir, "book.pdf")
	if err := os.WriteFile(src, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "out.pdf")
	if _, err := s.exportAnnotatedPDFToPath(dest, ExportAnnotatedRequest{
		BookID: book.ID,
		Pages:  []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{{BlendMode: "Normal", Opacity: 1, Polygons: [][]float64{{1, 2, 3, 4, 5, 6}}}}}},
	}); err != nil {
		t.Fatal(err)
	}
	doc := mustOpen(t, mustRead(t, dest))
	contents, ok := mustPage(t, doc, 1).get("Contents").(*pdfArray)
	if !ok || len(contents.items) != 4 {
		t.Fatalf("contents = %#v", mustPage(t, doc, 1).get("Contents"))
	}
	refs := make([]pdfRef, len(contents.items))
	for i, it := range contents.items {
		ref, ok := it.(pdfRef)
		if !ok {
			t.Fatalf("contents[%d] = %T", i, it)
		}
		refs[i] = ref
	}
	if refs[1] != (pdfRef{num: 13, gen: 0}) || refs[2] != (pdfRef{num: 14, gen: 0}) {
		t.Fatalf("spliced contents = %v", refs)
	}
	if refs[0].num == 12 || refs[3].num == 12 {
		t.Fatal("indirect contents array was wrapped instead of flattened")
	}
}

func TestParseRefRequiresPositiveObject(t *testing.T) {
	sc := newScanner(strings.NewReader("1 0 R"))
	v, err := sc.parseNumberOrRef()
	ref, ok := v.(pdfRef)
	if err != nil || !ok || ref != (pdfRef{num: 1, gen: 0}) {
		t.Fatalf("1 0 R = %v (%T) err=%v", v, v, err)
	}
	for _, in := range []string{"0 0 R", "4 -1 R"} {
		sc = newScanner(strings.NewReader(in))
		v, err = sc.parseNumberOrRef()
		if err != nil {
			t.Fatalf("%s: %v", in, err)
		}
		if _, ok := v.(pdfRef); ok {
			t.Fatalf("%s parsed as a reference", in)
		}
	}
}

func TestAnnotateReexportPreservesExtGState(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildClassicPDF(t, classicOpts{})
	src := filepath.Join(dir, "book.pdf")
	if err := os.WriteFile(src, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	stroke := func(mode string, opacity float64) []AnnotatedPage {
		return []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{{
			RGB: [3]float64{1, 0, 0}, Opacity: opacity, BlendMode: mode,
			Polygons: [][]float64{{10, 10, 40, 10, 40, 40}},
		}}}}
	}
	once := filepath.Join(dir, "once.pdf")
	if _, err := s.exportAnnotatedPDFToPath(once, ExportAnnotatedRequest{BookID: book.ID, Pages: stroke("Normal", 0.9)}); err != nil {
		t.Fatal(err)
	}
	book2, err := s.AddBookPath(once)
	if err != nil {
		t.Fatal(err)
	}
	twice := filepath.Join(dir, "twice.pdf")
	if _, err := s.exportAnnotatedPDFToPath(twice, ExportAnnotatedRequest{BookID: book2.ID, Pages: stroke("Multiply", 0.5)}); err != nil {
		t.Fatal(err)
	}
	doc := mustOpen(t, mustRead(t, twice))
	page := mustPage(t, doc, 1)
	res, err := doc.resolveDict(page.get("Resources"))
	if err != nil {
		t.Fatal(err)
	}
	ext, err := doc.resolveDict(res.get("ExtGState"))
	if err != nil {
		t.Fatal(err)
	}
	assertGS(t, doc, ext, "LibrisGS0", "Normal", 0.9)
	assertGS(t, doc, ext, "LibrisGS1", "Multiply", 0.5)
}

func TestAnnotateSkipsStrokesWithoutValidPolygon(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	raw := buildClassicPDF(t, classicOpts{})
	src := filepath.Join(dir, "book.pdf")
	if err := os.WriteFile(src, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "out.pdf")
	res, err := s.exportAnnotatedPDFToPath(dest, ExportAnnotatedRequest{
		BookID: book.ID,
		Pages: []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{
			{BlendMode: "Normal", Opacity: 1, Polygons: [][]float64{{1, 2, 3, 4}}},
			{BlendMode: "Multiply", Opacity: 0.5, Polygons: [][]float64{{1, 2, 3, 4, 5}}},
		}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Count != 0 {
		t.Fatalf("count = %d", res.Count)
	}
	if !bytes.Equal(mustRead(t, dest), raw) {
		t.Fatal("strokes with no valid polygon still rewrote the PDF")
	}
}

func assertGS(t *testing.T, doc *pdfDoc, ext *pdfDict, name, blend string, opacity float64) {
	t.Helper()
	ref, ok := ext.get(name).(pdfRef)
	if !ok {
		t.Fatalf("%s = %T", name, ext.get(name))
	}
	obj, err := doc.object(ref.num)
	if err != nil {
		t.Fatal(err)
	}
	d, ok := obj.(*pdfDict)
	if !ok {
		t.Fatalf("%s object = %T", name, obj)
	}
	if !nameIs(d.get("BM"), blend) {
		t.Fatalf("%s blend = %v", name, d.get("BM"))
	}
	for _, key := range []string{"ca", "CA"} {
		got, ok := floatOf(d.get(key))
		if !ok || got < opacity-1e-6 || got > opacity+1e-6 {
			t.Fatalf("%s %s = %v", name, key, d.get(key))
		}
	}
}

func floatOf(v pdfValue) (float64, bool) {
	switch n := v.(type) {
	case pdfReal:
		return float64(n), true
	case pdfInt:
		return float64(n), true
	default:
		return 0, false
	}
}

func TestAnnotateLargeStreamIsNotBuffered(t *testing.T) {
	s := newTestService(t)
	dir := t.TempDir()
	const payload = 3 << 20
	raw := buildClassicPDF(t, classicOpts{streamPad: payload})
	src := filepath.Join(dir, "big.pdf")
	if err := os.WriteFile(src, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "out.pdf")
	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)
	res, err := s.exportAnnotatedPDFToPath(dest, ExportAnnotatedRequest{
		BookID: book.ID,
		Pages:  []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{{BlendMode: "Normal", Opacity: 1, Polygons: [][]float64{{1, 2, 3, 4, 5, 6}}}}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	if delta := after.TotalAlloc - before.TotalAlloc; delta > 2<<20 {
		t.Fatalf("export allocated %d bytes for a %d byte PDF", delta, len(raw))
	}
	out, err := os.Open(res.Path)
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	head := make([]byte, len(raw))
	if _, err := io.ReadFull(out, head); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(head, raw) {
		t.Fatal("large export did not keep the original bytes as a prefix")
	}
	if res.Count != 1 {
		t.Fatalf("count = %d", res.Count)
	}
}

func TestAnnotateRejectsBadBlendAndMissingBook(t *testing.T) {
	s := newTestService(t)
	raw := buildClassicPDF(t, classicOpts{})
	src := filepath.Join(t.TempDir(), "book.pdf")
	os.WriteFile(src, raw, 0o644)
	book, _ := s.AddBookPath(src)
	_, err := s.exportAnnotatedPDFToPath(filepath.Join(t.TempDir(), "out.pdf"), ExportAnnotatedRequest{
		BookID: book.ID,
		Pages:  []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{{BlendMode: "Screen", Polygons: [][]float64{{1, 2, 3, 4, 5, 6}}}}}},
	})
	if err == nil || !strings.Contains(err.Error(), "blend") {
		t.Fatalf("err = %v", err)
	}
	if _, err := s.exportAnnotatedPDFToPath(filepath.Join(t.TempDir(), "missing.pdf"), ExportAnnotatedRequest{BookID: 99}); err == nil {
		t.Fatal("missing book succeeded")
	}
}

func TestPNGAndTIFFPredictors(t *testing.T) {
	width := 7
	raw := []byte{
		1, 0, 0, 0, 10, 0, 1,
		1, 0, 0, 0, 20, 0, 2,
	}
	filtered := pngFilter(raw, width, 2)
	parm := &pdfDict{}
	parm.set("Predictor", pdfInt(12))
	parm.set("Columns", pdfInt(int64(width)))
	got, err := undoPredictor(filtered, parm)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, raw) {
		t.Fatalf("predictor 12 = %v want %v", got, raw)
	}
	// Predictor 15 stores a per-row tag. Row 0 uses Sub, row 1 uses Paeth.
	mixed := pngFilterRows(raw, width, []byte{1, 4})
	parm15 := &pdfDict{}
	parm15.set("Predictor", pdfInt(15))
	parm15.set("Columns", pdfInt(int64(width)))
	got, err = undoPredictor(mixed, parm15)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, raw) {
		t.Fatalf("predictor 15 = %v want %v", got, raw)
	}
	tiff := append([]byte(nil), raw...)
	for i := len(tiff) - 1; i > 0; i-- {
		tiff[i] -= tiff[i-1]
	}
	parm2 := &pdfDict{}
	parm2.set("Predictor", pdfInt(2))
	parm2.set("Columns", pdfInt(int64(len(raw))))
	got, err = undoPredictor(tiff, parm2)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, raw) {
		t.Fatalf("tiff predictor = %v", got)
	}
}

func TestEmitInteropFixtures(t *testing.T) {
	dir := t.TempDir()
	writeInteropFixtures(t, dir)
	if out := os.Getenv("LIBRIS_INTEROP_DIR"); out != "" {
		if err := os.MkdirAll(out, 0o755); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"backup.zip", "annotated.pdf", "annotated-xrefstm.pdf", "classic.pdf"} {
			b := mustRead(t, filepath.Join(dir, name))
			if err := os.WriteFile(filepath.Join(out, name), b, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func writeInteropFixtures(t *testing.T, dir string) {
	t.Helper()
	s := newTestService(t)
	pdf := []byte("%PDF-1.4 fixture\n")
	src := filepath.Join(dir, "book.pdf")
	if err := os.WriteFile(src, pdf, 0o644); err != nil {
		t.Fatal(err)
	}
	book, err := s.AddBookPath(src)
	if err != nil {
		t.Fatal(err)
	}
	zipPath := filepath.Join(dir, "backup.zip")
	sess, err := s.backupBeginAtPath(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.lookupBackup(sess.JobID).addReader("library.json", time.Now(), strings.NewReader(`{"folio":1}`)); err != nil {
		t.Fatal(err)
	}
	if err := s.BackupAddNativeBook(sess.JobID, book.ID, "PDFs/Book.pdf"); err != nil {
		t.Fatal(err)
	}
	if err := s.BackupCommit(sess.JobID); err != nil {
		t.Fatal(err)
	}

	classic := buildClassicPDF(t, classicOpts{})
	cpath := filepath.Join(dir, "classic.pdf")
	os.WriteFile(cpath, classic, 0o644)
	cbook, err := s.AddBookPath(cpath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.exportAnnotatedPDFToPath(filepath.Join(dir, "annotated.pdf"), ExportAnnotatedRequest{
		BookID: cbook.ID,
		Pages: []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{{
			RGB: [3]float64{1, 0, 0}, Opacity: 1, BlendMode: "Normal",
			Polygons: [][]float64{{10, 10, 20, 10, 20, 20}},
		}}}},
	}); err != nil {
		t.Fatal(err)
	}

	stream := buildXRefStreamPDF(t)
	spath := filepath.Join(dir, "stream.pdf")
	os.WriteFile(spath, stream, 0o644)
	sbook, err := s.AddBookPath(spath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.exportAnnotatedPDFToPath(filepath.Join(dir, "annotated-xrefstm.pdf"), ExportAnnotatedRequest{
		BookID: sbook.ID,
		Pages: []AnnotatedPage{{Page: 1, Strokes: []AnnotatedStroke{{
			RGB: [3]float64{0, 0, 1}, Opacity: 0.5, BlendMode: "Multiply",
			Polygons: [][]float64{{5, 5, 15, 5, 15, 25}},
		}}}},
	}); err != nil {
		t.Fatal(err)
	}
}

type classicOpts struct {
	encrypt     bool
	nullEncrypt bool
	inherit     bool
	rotate      int
	crop        bool
	streamPad   int
}

func buildClassicPDF(t *testing.T, opt classicOpts) []byte {
	t.Helper()
	var b bytes.Buffer
	b.WriteString("%PDF-1.4\n")
	offs := map[int]int{}
	writeObj := func(n int, body string) {
		offs[n] = b.Len()
		fmt.Fprintf(&b, "%d 0 obj\n%s\nendobj\n", n, body)
	}
	stream := "q\nQ\n"
	if opt.streamPad > 0 {
		stream = "q\n" + strings.Repeat(" ", opt.streamPad) + "\nQ\n"
	}
	pageBody := "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>"
	if opt.inherit {
		// Page 1 is unmarked. Page 2 inherits resources and carries rotation / crop.
		writeObj(1, "<< /Type /Catalog /Pages 2 0 R >>")
		writeObj(2, "<< /Type /Pages /Count 2 /Kids [3 0 R 6 0 R] /Resources << /Font << /F1 5 0 R >> /ExtGState << /GSKeep 7 0 R >> >> >>")
		writeObj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R >>")
		offs[4] = b.Len()
		fmt.Fprintf(&b, "4 0 obj\n<< /Length %d >>\nstream\n%sendstream\nendobj\n", len(stream), stream)
		writeObj(5, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
		rot := ""
		if opt.rotate != 0 {
			rot = fmt.Sprintf(" /Rotate %d", opt.rotate)
		}
		crop := ""
		if opt.crop {
			crop = " /CropBox [10 20 200 400]"
		}
		writeObj(6, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400]"+crop+rot+" /Contents 4 0 R >>")
		writeObj(7, "<< /Type /ExtGState /ca 1 /CA 1 >>")
	} else {
		writeObj(1, "<< /Type /Catalog /Pages 2 0 R >>")
		writeObj(2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>")
		writeObj(3, pageBody)
		offs[4] = b.Len()
		fmt.Fprintf(&b, "4 0 obj\n<< /Length %d >>\nstream\n%sendstream\nendobj\n", len(stream), stream)
		writeObj(5, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
	}
	start := b.Len()
	ids := make([]int, 0, len(offs))
	maxID := 0
	for id := range offs {
		ids = append(ids, id)
		if id > maxID {
			maxID = id
		}
	}
	fmt.Fprintf(&b, "xref\n0 %d\n", maxID+1)
	fmt.Fprintf(&b, "0000000000 65535 f \n")
	for id := 1; id <= maxID; id++ {
		fmt.Fprintf(&b, "%010d 00000 n \n", offs[id])
	}
	enc := ""
	if opt.encrypt {
		enc = " /Encrypt 9 0 R"
	} else if opt.nullEncrypt {
		enc = " /Encrypt null"
	}
	fmt.Fprintf(&b, "trailer\n<< /Size %d /Root 1 0 R%s >>\nstartxref\n%d\n%%%%EOF\n", maxID+1, enc, start)
	return b.Bytes()
}

func buildASCIIHexXRefPDF(t *testing.T) []byte {
	t.Helper()
	var b bytes.Buffer
	b.WriteString("%PDF-1.5\n")
	offs := map[int]int{}
	writeObj := func(n int, body string) {
		offs[n] = b.Len()
		fmt.Fprintf(&b, "%d 0 obj\n%s\nendobj\n", n, body)
	}
	writeObj(1, "<< /Type /Catalog /Pages 2 0 R >>")
	writeObj(2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>")
	writeObj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>")
	stream := "q\nQ\n"
	offs[4] = b.Len()
	fmt.Fprintf(&b, "4 0 obj\n<< /Length %d >>\nstream\n%sendstream\nendobj\n", len(stream), stream)

	const row = 5 // /W [1 2 2]
	entries := make([]byte, 6*row)
	put := func(i, typ, a, c int) {
		p := entries[i*row : (i+1)*row]
		p[0] = byte(typ)
		p[1] = byte(a >> 8)
		p[2] = byte(a)
		p[3] = byte(c >> 8)
		p[4] = byte(c)
	}
	put(0, 0, 0, 65535)
	put(1, 1, offs[1], 0)
	put(2, 1, offs[2], 0)
	put(3, 1, offs[3], 0)
	put(4, 1, offs[4], 0)
	off5 := b.Len()
	put(5, 1, off5, 0)
	encoded := make([]byte, hex.EncodedLen(len(entries))+1)
	hex.Encode(encoded, entries)
	encoded[len(encoded)-1] = '>'
	fmt.Fprintf(&b, "5 0 obj\n<< /Type /XRef /Size 6 /W [1 2 2] /Index [0 6] /Root 1 0 R /Filter /ASCIIHexDecode /Length %d >>\nstream\n", len(encoded))
	if !bytes.HasPrefix(b.Bytes()[off5:], []byte("5 0 obj")) {
		t.Fatalf("xref object is not at %d", off5)
	}
	b.Write(encoded)
	fmt.Fprintf(&b, "\nendstream\nendobj\nstartxref\n%d\n%%%%EOF\n", off5)
	return b.Bytes()
}

func buildSplitTreePDF(t *testing.T) []byte {
	t.Helper()
	var b bytes.Buffer
	b.WriteString("%PDF-1.4\n")
	offs := map[int]int{}
	writeObj := func(n int, body string) {
		offs[n] = b.Len()
		fmt.Fprintf(&b, "%d 0 obj\n%s\nendobj\n", n, body)
	}
	writeObj(1, "<< /Type /Catalog /Pages 2 0 R >>")
	writeObj(2, "<< /Type /Pages /Count 3 /Kids [3 0 R 6 0 R] >>")
	// Pages 1–2 live under object 3. Their kids are deliberately unreadable.
	writeObj(3, "<< /Type /Pages /Count 2 /Kids [4 0 R 5 0 R] >>")
	offs[4] = 9_999_999
	offs[5] = 9_999_999
	writeObj(6, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 7 0 R >>")
	offs[7] = b.Len()
	stream := "q\nQ\n"
	fmt.Fprintf(&b, "7 0 obj\n<< /Length %d >>\nstream\n%sendstream\nendobj\n", len(stream), stream)
	start := b.Len()
	fmt.Fprintf(&b, "xref\n0 8\n0000000000 65535 f \n")
	for id := 1; id <= 7; id++ {
		fmt.Fprintf(&b, "%010d 00000 n \n", offs[id])
	}
	fmt.Fprintf(&b, "trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", start)
	return b.Bytes()
}

func buildXRefStreamPDF(t *testing.T) []byte {
	t.Helper()
	// Object 1 is an ObjStm holding catalog 2, pages 3, page 4 and font 5.
	// Object 6 is the content stream. Object 7 is the xref stream.
	var innerHead, innerBody bytes.Buffer
	objs := []struct {
		num  int
		body string
	}{
		{2, "<< /Type /Catalog /Pages 3 0 R >>"},
		{3, "<< /Type /Pages /Count 1 /Kids [4 0 R] >>"},
		{4, "<< /Type /Page /Parent 3 0 R /MediaBox [0 0 300 400] /Contents 6 0 R /Resources << /Font << /F1 5 0 R >> >> >>"},
		{5, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"},
	}
	for _, o := range objs {
		fmt.Fprintf(&innerHead, "%d %d ", o.num, innerBody.Len())
		innerBody.WriteString(o.body)
		innerBody.WriteByte('\n')
	}
	first := innerHead.Len()
	rawStm := append(innerHead.Bytes(), innerBody.Bytes()...)
	comp := zlibBytes(t, rawStm)

	var b bytes.Buffer
	b.WriteString("%PDF-1.5\n")
	off1 := b.Len()
	fmt.Fprintf(&b, "1 0 obj\n<< /Type /ObjStm /N 4 /First %d /Filter /FlateDecode /Length %d >>\nstream\n", first, len(comp))
	b.Write(comp)
	b.WriteString("\nendstream\nendobj\n")
	stream := "q\nQ\n"
	off6 := b.Len()
	fmt.Fprintf(&b, "6 0 obj\n<< /Length %d >>\nstream\n%sendstream\nendobj\n", len(stream), stream)

	// 8 entries, /W [1 4 2], predictor 12 so each row is 8 bytes after the tag.
	const row = 7
	entries := make([]byte, 8*row)
	put := func(i, typ int, a uint32, c uint16) {
		p := entries[i*row : (i+1)*row]
		p[0] = byte(typ)
		p[1] = byte(a >> 24)
		p[2] = byte(a >> 16)
		p[3] = byte(a >> 8)
		p[4] = byte(a)
		p[5] = byte(c >> 8)
		p[6] = byte(c)
	}
	off7 := 0 // filled after we know where the xref object starts; patched below
	put(0, 0, 0, 65535)
	put(1, 1, uint32(off1), 0)
	put(2, 2, 1, 0)
	put(3, 2, 1, 1)
	put(4, 2, 1, 2)
	put(5, 2, 1, 3)
	put(6, 1, uint32(off6), 0)
	// Object 7's offset is the current end. Build the stream dict's header length
	// by writing it once we know the compressed size, which depends only on entries
	// — and entries depend on off7. Set off7 to the position where the object will
	// start, then compress.
	off7 = b.Len()
	put(7, 1, uint32(off7), 0)
	filtered := pngFilter(entries, row, 2)
	xcomp := zlibBytes(t, filtered)
	fmt.Fprintf(&b, "7 0 obj\n<< /Type /XRef /Size 8 /W [1 4 2] /Index [0 8] /Root 2 0 R /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns %d >> /Length %d >>\nstream\n", row, len(xcomp))
	if b.Len()-len(fmt.Sprintf("7 0 obj\n")) != off7 && false {
		t.Fatalf("offset math")
	}
	// The object starts at off7. Confirm before trusting the self-entry.
	if got := strings.Index(b.String()[off7:], "7 0 obj"); got != 0 {
		t.Fatalf("xref object is not at %d", off7)
	}
	b.Write(xcomp)
	fmt.Fprintf(&b, "\nendstream\nendobj\nstartxref\n%d\n%%%%EOF\n", off7)
	return b.Bytes()
}

func buildHybridPDF(t *testing.T) []byte {
	t.Helper()
	// Classic table lists the catalog and the content stream. The page tree and
	// the page live only in the /XRefStm stream, so ignoring it cannot find them.
	var b bytes.Buffer
	b.WriteString("%PDF-1.5\n")
	offs := map[int]int{}
	writeObj := func(n int, body string) {
		offs[n] = b.Len()
		fmt.Fprintf(&b, "%d 0 obj\n%s\nendobj\n", n, body)
	}
	writeObj(1, "<< /Type /Catalog /Pages 2 0 R >>")
	writeObj(2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>")
	writeObj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>")
	offs[4] = b.Len()
	stream := "q\nQ\n"
	fmt.Fprintf(&b, "4 0 obj\n<< /Length %d >>\nstream\n%sendstream\nendobj\n", len(stream), stream)

	const row = 5 // /W [1 2 2]
	entries := make([]byte, 2*row)
	put := func(i, typ int, a, c uint16) {
		p := entries[i*row : (i+1)*row]
		p[0] = byte(typ)
		p[1] = byte(a >> 8)
		p[2] = byte(a)
		p[3] = byte(c >> 8)
		p[4] = byte(c)
	}
	put(0, 1, uint16(offs[2]), 0)
	put(1, 1, uint16(offs[3]), 0)
	offs[5] = b.Len()
	fmt.Fprintf(&b, "5 0 obj\n<< /Type /XRef /Size 6 /W [1 2 2] /Index [2 2] /Root 1 0 R /Length %d >>\nstream\n", len(entries))
	b.Write(entries)
	b.WriteString("\nendstream\nendobj\n")
	start := b.Len()
	fmt.Fprintf(&b, "xref\n0 2\n0000000000 65535 f \n%010d 00000 n \n", offs[1])
	fmt.Fprintf(&b, "4 2\n%010d 00000 n \n%010d 00000 n \n", offs[4], offs[5])
	fmt.Fprintf(&b, "trailer\n<< /Size 6 /Root 1 0 R /XRefStm %d >>\nstartxref\n%d\n%%%%EOF\n", offs[5], start)
	return b.Bytes()
}

func buildHybridFreePagePDF(t *testing.T) []byte {
	t.Helper()
	// Page 4 lives in object stream 3. The classic table marks 4 free
	// (0000000000 65535 f) while /XRefStm keeps the type-2 entry.
	var b bytes.Buffer
	b.WriteString("%PDF-1.5\n")
	offs := map[int]int{}
	writeObj := func(n int, body string) {
		offs[n] = b.Len()
		fmt.Fprintf(&b, "%d 0 obj\n%s\nendobj\n", n, body)
	}
	writeObj(1, "<< /Type /Catalog /Pages 2 0 R >>")
	writeObj(2, "<< /Type /Pages /Count 1 /Kids [4 0 R] >>")
	page := "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 5 0 R >>"
	head := "4 0 "
	rawStm := append([]byte(head), []byte(page)...)
	offs[3] = b.Len()
	fmt.Fprintf(&b, "3 0 obj\n<< /Type /ObjStm /N 1 /First %d /Length %d >>\nstream\n", len(head), len(rawStm))
	b.Write(rawStm)
	b.WriteString("\nendstream\nendobj\n")
	stream := "q\nQ\n"
	offs[5] = b.Len()
	fmt.Fprintf(&b, "5 0 obj\n<< /Length %d >>\nstream\n%sendstream\nendobj\n", len(stream), stream)
	stm := []byte{2, 3, 0}
	offs[6] = b.Len()
	fmt.Fprintf(&b, "6 0 obj\n<< /Type /XRef /Size 7 /W [1 1 1] /Index [4 1] /Length %d >>\nstream\n", len(stm))
	b.Write(stm)
	b.WriteString("\nendstream\nendobj\n")
	start := b.Len()
	fmt.Fprintf(&b, "xref\n0 7\n")
	fmt.Fprintf(&b, "0000000000 65535 f \n")
	fmt.Fprintf(&b, "%010d 00000 n \n", offs[1])
	fmt.Fprintf(&b, "%010d 00000 n \n", offs[2])
	fmt.Fprintf(&b, "%010d 00000 n \n", offs[3])
	fmt.Fprintf(&b, "0000000000 65535 f \n")
	fmt.Fprintf(&b, "%010d 00000 n \n", offs[5])
	fmt.Fprintf(&b, "%010d 00000 n \n", offs[6])
	fmt.Fprintf(&b, "trailer\n<< /Size 7 /Root 1 0 R /XRefStm %d >>\nstartxref\n%d\n%%%%EOF\n", offs[6], start)
	return b.Bytes()
}

func buildEncryptedIncrementalPDF(t *testing.T) []byte {
	t.Helper()
	base := buildClassicPDF(t, classicOpts{encrypt: true})
	prev := startXRefOf(t, base)
	var b bytes.Buffer
	b.Write(base)
	start := b.Len()
	fmt.Fprintf(&b, "xref\n0 1\n0000000000 65535 f \n")
	fmt.Fprintf(&b, "trailer\n<< /Size 6 /Root 1 0 R /Prev %d >>\nstartxref\n%d\n%%%%EOF\n", prev, start)
	return b.Bytes()
}

func buildIndirectPageArraysPDF(t *testing.T) []byte {
	t.Helper()
	var b bytes.Buffer
	b.WriteString("%PDF-1.4\n")
	offs := map[int]int{}
	writeObj := func(n int, body string) {
		offs[n] = b.Len()
		fmt.Fprintf(&b, "%d 0 obj\n%s\nendobj\n", n, body)
	}
	writeObj(1, "<< /Type /Catalog /Pages 2 0 R >>")
	writeObj(2, "<< /Type /Pages /Count 1 /Kids 8 0 R >>")
	writeObj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 12 0 R >>")
	writeObj(8, "[ 3 0 R ]")
	writeObj(12, "[ 13 0 R 14 0 R ]")
	stream := "q\nQ\n"
	for _, n := range []int{13, 14} {
		offs[n] = b.Len()
		fmt.Fprintf(&b, "%d 0 obj\n<< /Length %d >>\nstream\n%sendstream\nendobj\n", n, len(stream), stream)
	}
	start := b.Len()
	maxID := 14
	fmt.Fprintf(&b, "xref\n0 %d\n0000000000 65535 f \n", maxID+1)
	for id := 1; id <= maxID; id++ {
		off := offs[id]
		if off == 0 {
			fmt.Fprintf(&b, "0000000000 65535 f \n")
			continue
		}
		fmt.Fprintf(&b, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&b, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", maxID+1, start)
	return b.Bytes()
}

func zlibBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	w := zlib.NewWriter(&b)
	if _, err := w.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func pngFilter(raw []byte, width int, tag byte) []byte {
	return pngFilterRows(raw, width, []byte{tag})
}

func pngFilterRows(raw []byte, width int, tags []byte) []byte {
	var out []byte
	prev := make([]byte, width)
	row := 0
	for i := 0; i < len(raw); i += width {
		tag := tags[0]
		if row < len(tags) {
			tag = tags[row]
		}
		cur := raw[i : i+width]
		out = append(out, tag)
		switch tag {
		case 0:
			out = append(out, cur...)
		case 1: // Sub
			var left byte
			for j := 0; j < width; j++ {
				out = append(out, cur[j]-left)
				left = cur[j]
			}
		case 2: // Up
			for j := 0; j < width; j++ {
				out = append(out, cur[j]-prev[j])
			}
		case 4: // Paeth
			var left byte
			for j := 0; j < width; j++ {
				upLeft := byte(0)
				if j > 0 {
					upLeft = prev[j-1]
				}
				out = append(out, cur[j]-paeth(left, prev[j], upLeft))
				left = cur[j]
			}
		default:
			panic(tag)
		}
		copy(prev, cur)
		row++
	}
	return out
}

func startXRefOf(t *testing.T, b []byte) int64 {
	t.Helper()
	off, err := findStartXRef(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatal(err)
	}
	return off
}

func mustOpen(t *testing.T, b []byte) *pdfDoc {
	t.Helper()
	doc, err := openPDF(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

func mustPage(t *testing.T, doc *pdfDoc, n int) *pdfDict {
	t.Helper()
	found, err := doc.collectPages(map[int][]AnnotatedStroke{n: {{Polygons: [][]float64{{1, 2, 3, 4, 5, 6}}}}})
	if err != nil {
		t.Fatal(err)
	}
	hit, ok := found[n]
	if !ok {
		t.Fatalf("page %d not found", n)
	}
	return hit.dict
}

func mapsKeys(m map[string][]byte) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
