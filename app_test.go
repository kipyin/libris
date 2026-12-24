package main

import (
	"bytes"
	"database/sql"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func newTestService(t *testing.T) *Service {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "libris.db"))
	if err != nil {
		t.Fatal(err)
	}
	if err := migrate(db); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return &Service{db: db, files: map[int64]string{}}
}

func writeTestPDF(t *testing.T, size int) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "sample.pdf")
	data := make([]byte, size)
	for i := range data {
		data[i] = byte(i * 31 % 251)
	}
	if err := os.WriteFile(p, data, 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestServePDFRangeStreamsOnlyRequestedSpan(t *testing.T) {
	s := newTestService(t)
	path := writeTestPDF(t, 200_000)
	book, err := s.AddBookPath(path)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := s.PDFURL(book.ID)
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodGet, u.Path, nil)
	req.Header.Set("Origin", "mygo://localhost")
	req.Header.Set("Range", "bytes=65536-131071")
	rec := httptest.NewRecorder()
	s.handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusPartialContent {
		t.Fatalf("status = %d, want 206; body=%q", rec.Code, rec.Body.String())
	}
	wantBody, _ := os.ReadFile(path)
	if !bytes.Equal(rec.Body.Bytes(), wantBody[65536:131072]) {
		t.Fatalf("range body mismatch: got %d bytes, want %d", rec.Body.Len(), 65536)
	}
	if got := rec.Header().Get("Content-Range"); got != "bytes 65536-131071/200000" {
		t.Errorf("Content-Range = %q", got)
	}
	if got := rec.Header().Get("Accept-Ranges"); got != "bytes" {
		t.Errorf("Accept-Ranges = %q", got)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/pdf" {
		t.Errorf("Content-Type = %q", got)
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "mygo://localhost" {
		t.Errorf("Access-Control-Allow-Origin = %q", got)
	}
	if got := rec.Header().Get("Access-Control-Expose-Headers"); !strings.Contains(got, "Content-Range") {
		t.Errorf("Access-Control-Expose-Headers = %q", got)
	}
}

func TestServePDFFullAndPreflight(t *testing.T) {
	s := newTestService(t)
	book, err := s.AddBookPath(writeTestPDF(t, 4096))
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := s.PDFURL(book.ID)
	u, _ := url.Parse(raw)

	req := httptest.NewRequest(http.MethodGet, u.Path, nil)
	rec := httptest.NewRecorder()
	s.handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if rec.Body.Len() != 4096 {
		t.Fatalf("body len = %d, want 4096", rec.Body.Len())
	}

	pre := httptest.NewRequest(http.MethodOptions, u.Path, nil)
	pre.Header.Set("Origin", "http://localhost:5173")
	pre.Header.Set("Access-Control-Request-Method", "GET")
	pre.Header.Set("Access-Control-Request-Headers", "range")
	prec := httptest.NewRecorder()
	s.handler().ServeHTTP(prec, pre)
	if prec.Code != http.StatusNoContent {
		t.Fatalf("preflight status = %d, want 204", prec.Code)
	}
	if got := prec.Header().Get("Access-Control-Allow-Origin"); got != "http://localhost:5173" {
		t.Errorf("preflight origin = %q", got)
	}
	if got := prec.Header().Get("Access-Control-Allow-Headers"); !strings.Contains(strings.ToLower(got), "range") {
		t.Errorf("preflight allow headers = %q", got)
	}
}

func TestServePDFRejectsForeignOrigin(t *testing.T) {
	s := newTestService(t)
	book, err := s.AddBookPath(writeTestPDF(t, 1024))
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := s.PDFURL(book.ID)
	u, _ := url.Parse(raw)
	req := httptest.NewRequest(http.MethodGet, u.Path, nil)
	req.Header.Set("Origin", "https://evil.example")
	rec := httptest.NewRecorder()
	s.handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", rec.Code)
	}
	if rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("foreign origin was allowed")
	}
}

func TestPDFURLReopensPathFromDatabase(t *testing.T) {
	s := newTestService(t)
	path := writeTestPDF(t, 2048)
	book, err := s.AddBookPath(path)
	if err != nil {
		t.Fatal(err)
	}
	// Simulate a restart: the in-memory allowlist is empty, the row remains.
	s.files = map[int64]string{}
	raw, err := s.PDFURL(book.ID)
	if err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(raw)
	rec := httptest.NewRecorder()
	s.handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, u.Path, nil))
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), mustRead(t, path)) {
		t.Fatalf("served after restart: status=%d len=%d", rec.Code, rec.Body.Len())
	}
	if _, err := s.PDFURL(99999); err == nil {
		t.Fatal("unknown book id should fail")
	}
}

func TestAddBookPathRejectsNonPDF(t *testing.T) {
	s := newTestService(t)
	notPDF := filepath.Join(t.TempDir(), "notes.txt")
	if err := os.WriteFile(notPDF, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AddBookPath(notPDF); err == nil {
		t.Fatal("expected error for non-PDF path")
	}
}

func TestAddPathsIgnoresDuplicates(t *testing.T) {
	s := newTestService(t)
	p1 := writeTestPDF(t, 512)
	p2 := filepath.Join(t.TempDir(), "second.pdf")
	if err := os.WriteFile(p2, []byte("%PDF-1.4\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	books, err := s.AddPaths([]string{p1, p2})
	if err != nil {
		t.Fatalf("AddPaths: %v", err)
	}
	if len(books) != 2 {
		t.Fatalf("len = %d, want 2", len(books))
	}
	again, err := s.AddPaths([]string{p1})
	if err != nil || len(again) != 1 || again[0].ID != books[0].ID {
		t.Fatalf("re-add = %+v, %v; want same id %d", again, err, books[0].ID)
	}
}

func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	b, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func Example_allowedOrigin() {
	for _, o := range []string{"mygo://localhost", "http://mygo.localhost", "http://localhost:5173", "http://127.0.0.1:8765"} {
		fmt.Println(o, allowedOrigin(o))
	}
	// Output:
	// mygo://localhost true
	// http://mygo.localhost true
	// http://localhost:5173 true
	// http://127.0.0.1:8765 true
}
