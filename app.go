// Library service: SQLite metadata store plus a local, Range-capable PDF server.
// PDFs are never read fully into memory. The page reads them via HTTP Range requests,
// and http.ServeContent streams only the requested byte ranges from disk.
package main

import (
	"database/sql"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

type Book struct {
	ID    int64  `json:"id"`
	Title string `json:"title"`
	Path  string `json:"path"`
	Size  int64  `json:"size"`
	Added int64  `json:"added"`
}

type Service struct {
	db      *sql.DB
	srv     *http.Server
	ln      net.Listener
	baseURL string
	mu      sync.Mutex
	files   map[int64]string // book id -> absolute path, only paths the user has added
}

func newService() (*Service, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return nil, err
	}
	dir = filepath.Join(dir, "Libris")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", filepath.Join(dir, "library.db")+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1) // single writer, small footprint
	if err := migrate(db); err != nil {
		return nil, err
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0") // loopback only, random port
	if err != nil {
		return nil, err
	}
	s := &Service{
		db:      db,
		ln:      ln,
		baseURL: fmt.Sprintf("http://%s", ln.Addr().String()),
		files:   map[int64]string{},
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/pdf/", s.servePDF)
	s.srv = &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go s.srv.Serve(ln)
	return s, nil
}

func migrate(db *sql.DB) error {
	_, err := db.Exec(`
CREATE TABLE IF NOT EXISTS books (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  size INTEGER NOT NULL,
  added INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS annotations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  payload TEXT NOT NULL
);`)
	return err
}

func (s *Service) Close() {
	s.srv.Close()
	s.db.Close()
}

// ListBooks returns the shelf. Cheap: no PDF bytes touched.
func (s *Service) ListBooks() ([]Book, error) {
	rows, err := s.db.Query(`SELECT id, title, path, size, added FROM books ORDER BY added DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Book{}
	for rows.Next() {
		var b Book
		if err := rows.Scan(&b.ID, &b.Title, &b.Path, &b.Size, &b.Added); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// AddBookPath records a PDF by path. Only stat() is called; contents are not read.
func (s *Service) AddBookPath(path string) (Book, error) {
	fi, err := os.Stat(path)
	if err != nil {
		return Book{}, err
	}
	if fi.IsDir() || !strings.EqualFold(filepath.Ext(path), ".pdf") {
		return Book{}, fmt.Errorf("not a PDF: %s", path)
	}
	title := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	now := time.Now().Unix()
	res, err := s.db.Exec(`INSERT INTO books(title, path, size, added) VALUES(?,?,?,?)
		ON CONFLICT(path) DO UPDATE SET size=excluded.size`, title, path, fi.Size(), now)
	if err != nil {
		return Book{}, err
	}
	id, _ := res.LastInsertId()
	if id == 0 {
		_ = s.db.QueryRow(`SELECT id FROM books WHERE path=?`, path).Scan(&id)
	}
	s.mu.Lock()
	s.files[id] = path
	s.mu.Unlock()
	return Book{ID: id, Title: title, Path: path, Size: fi.Size(), Added: now}, nil
}

// PDFURL returns a loopback URL that pdf.js can stream with Range requests.
func (s *Service) PDFURL(bookID int64) (string, error) {
	s.mu.Lock()
	_, ok := s.files[bookID]
	s.mu.Unlock()
	if !ok {
		var p string
		if err := s.db.QueryRow(`SELECT path FROM books WHERE id=?`, bookID).Scan(&p); err != nil {
			return "", err
		}
		s.mu.Lock()
		s.files[bookID] = p
		s.mu.Unlock()
	}
	return fmt.Sprintf("%s/pdf/%d.pdf", s.baseURL, bookID), nil
}

func (s *Service) servePDF(w http.ResponseWriter, r *http.Request) {
	var id int64
	if _, err := fmt.Sscanf(strings.TrimPrefix(r.URL.Path, "/pdf/"), "%d.pdf", &id); err != nil {
		http.NotFound(w, r)
		return
	}
	s.mu.Lock()
	path, ok := s.files[id]
	s.mu.Unlock()
	if !ok {
		http.NotFound(w, r)
		return
	}
	f, err := os.Open(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/pdf")
	w.Header().Set("Accept-Ranges", "bytes")
	// ServeContent honours Range headers and copies only the requested span.
	http.ServeContent(w, r, fi.Name(), fi.ModTime(), f)
}
