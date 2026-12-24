// Library service: SQLite metadata store plus a local, Range-capable PDF server.
// PDFs are never read fully into memory. The page reads them via HTTP Range requests,
// and http.ServeContent streams only the requested byte ranges from disk.
package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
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
	token   string
	mu      sync.Mutex
	files   map[int64]string // book id -> absolute path, only paths the user has added
	backups map[string]*backupSession
	// saveDialog overrides mygo.Dialog.Save. Nil uses the real dialog.
	saveDialog func(mygo.SaveDialogOptions) (string, error)
}

func newService() (*Service, error) {
	// Before the listener: a rand failure must not leave a bound port behind.
	token, err := generateToken()
	if err != nil {
		return nil, err
	}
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
		token:   token,
		files:   map[int64]string{},
		backups: map[string]*backupSession{},
	}
	s.srv = &http.Server{Handler: s.handler(), ReadHeaderTimeout: 5 * time.Second}
	go s.srv.Serve(ln)
	return s, nil
}

// handler wires the PDF route and the CORS policy: only the app's own webview
// origins (and localhost dev servers) may read PDF bytes from the loopback port.
func (s *Service) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		backup := strings.HasPrefix(r.URL.Path, "/backup/")
		if origin != "" {
			if !allowedOrigin(origin) {
				http.Error(w, "origin not allowed", http.StatusForbidden)
				return
			}
			h := w.Header()
			h.Set("Access-Control-Allow-Origin", origin)
			h.Set("Vary", "Origin")
			if backup {
				h.Set("Access-Control-Allow-Methods", "POST, OPTIONS")
			} else {
				h.Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
			}
			h.Set("Access-Control-Allow-Headers", "Range, If-Range, If-None-Match, If-Modified-Since, Content-Type")
			h.Set("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range, Content-Length, Content-Type")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		// POST is only the backup upload. /pdf/ stays GET, HEAD, OPTIONS.
		if backup {
			if r.Method != http.MethodPost {
				w.Header().Set("Allow", "POST, OPTIONS")
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
				return
			}
			s.serveBackupEntry(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD, OPTIONS")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		// Go 1.22+ ServeMux collapses repeated slashes before the handler,
		// which would hide an empty token segment.
		if strings.HasPrefix(r.URL.Path, "/pdf/") {
			s.servePDF(w, r)
			return
		}
		http.NotFound(w, r)
	})
}

// allowedOrigin permits the MyGo webview origins and loopback dev servers.
func allowedOrigin(origin string) bool {
	switch origin {
	case "mygo://localhost", "http://mygo.localhost", "https://mygo.localhost":
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	host := u.Hostname()
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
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
	s.abortAllBackups()
	if s.srv != nil {
		s.srv.Close()
	}
	if s.db != nil {
		s.db.Close()
	}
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
	var id int64
	err = s.db.QueryRow(`INSERT INTO books(title, path, size, added) VALUES(?,?,?,?)
		ON CONFLICT(path) DO UPDATE SET size=excluded.size RETURNING id`, title, path, fi.Size(), now).Scan(&id)
	if err != nil {
		return Book{}, err
	}
	s.mu.Lock()
	s.files[id] = path
	s.mu.Unlock()
	return Book{ID: id, Title: title, Path: path, Size: fi.Size(), Added: now}, nil
}

// AddPaths records several PDFs in one call and returns their books.
func (s *Service) AddPaths(paths []string) ([]Book, error) {
	books := make([]Book, 0, len(paths))
	for _, p := range paths {
		b, err := s.AddBookPath(p)
		if err != nil {
			return books, err
		}
		books = append(books, b)
	}
	return books, nil
}

// ImportDialog shows the native PDF picker and registers the chosen files.
// Files stay where they are; the Go server streams them by path.
func (s *Service) ImportDialog(ctx context.Context) ([]Book, error) {
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:   mygo.CallerWindow(ctx),
		Title:    "Add PDFs",
		Multiple: true,
		Filters:  []mygo.FileFilter{{Name: "PDF", Extensions: []string{"pdf"}, MIMETypes: []string{"application/pdf"}}},
	})
	if err != nil {
		return nil, err
	}
	if len(paths) == 0 {
		return []Book{}, nil
	}
	return s.AddPaths(paths)
}

// RemoveBook forgets a book in the library database (the file itself is kept).
func (s *Service) RemoveBook(bookID int64) error {
	if _, err := s.db.Exec(`DELETE FROM books WHERE id=?`, bookID); err != nil {
		return err
	}
	s.mu.Lock()
	delete(s.files, bookID)
	s.mu.Unlock()
	return nil
}

// pathFor returns the path of a registered book, loading it from the DB after a restart.
func (s *Service) pathFor(bookID int64) (string, bool) {
	s.mu.Lock()
	path, ok := s.files[bookID]
	s.mu.Unlock()
	if ok {
		return path, true
	}
	var p string
	if err := s.db.QueryRow(`SELECT path FROM books WHERE id=?`, bookID).Scan(&p); err != nil {
		return "", false
	}
	s.mu.Lock()
	s.files[bookID] = p
	s.mu.Unlock()
	return p, true
}

func generateToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

// ConstantTimeCompare treats two empty strings as equal.
func (s *Service) validateToken(got string) bool {
	if s.token == "" || got == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.token)) == 1
}

// PDFURL returns a loopback URL that pdf.js can stream with Range requests.
func (s *Service) PDFURL(bookID int64) (string, error) {
	if _, ok := s.pathFor(bookID); !ok {
		return "", fmt.Errorf("book %d not found", bookID)
	}
	return fmt.Sprintf("%s/pdf/%s/%d.pdf", s.baseURL, s.token, bookID), nil
}

func (s *Service) servePDF(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/pdf/"), "/")
	if len(parts) != 2 || !s.validateToken(parts[0]) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	if !strings.HasSuffix(parts[1], ".pdf") {
		http.NotFound(w, r)
		return
	}
	id, err := strconv.ParseInt(strings.TrimSuffix(parts[1], ".pdf"), 10, 64)
	if err != nil || id <= 0 {
		http.NotFound(w, r)
		return
	}
	path, ok := s.pathFor(id)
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
