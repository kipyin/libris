package main

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

// BackupSession is one native save-dialog ZIP. PDF bytes stay on disk: native
// books are copied from the allowlisted path, and browser books are posted to
// UploadURL in 32 KB chunks.
type BackupSession struct {
	Canceled  bool   `json:"canceled"`
	JobID     string `json:"jobId,omitempty"`
	Path      string `json:"path,omitempty"`
	UploadURL string `json:"uploadUrl,omitempty"`
}

type backupSession struct {
	mu       sync.Mutex // zip.Writer is not safe for concurrent writes
	destPath string
	tmpPath  string
	tmp      *os.File
	zw       *zip.Writer
	closed   bool
}

// BackupBegin asks where to save the library ZIP, then opens a streaming session.
func (s *Service) BackupBegin(ctx context.Context, defaultName string) (BackupSession, error) {
	dest, err := s.chooseSavePath(mygo.SaveDialogOptions{
		Parent:      mygo.CallerWindow(ctx),
		Title:       "Save Backup",
		DefaultPath: defaultName,
		Filters:     []mygo.FileFilter{{Name: "Folio Backup", Extensions: []string{"zip"}, MIMETypes: []string{"application/zip"}}},
	})
	if err != nil {
		if errors.Is(err, mygo.ErrCanceled) {
			return BackupSession{Canceled: true}, nil
		}
		return BackupSession{}, err
	}
	if dest == "" {
		return BackupSession{Canceled: true}, nil
	}
	return s.backupBeginAtPath(dest)
}

func (s *Service) chooseSavePath(opts mygo.SaveDialogOptions) (string, error) {
	if s != nil && s.saveDialog != nil {
		return s.saveDialog(opts)
	}
	return mygo.Dialog.Save(opts)
}

func (s *Service) backupBeginAtPath(destPath string) (BackupSession, error) {
	jobID, err := generateToken()
	if err != nil {
		return BackupSession{}, err
	}
	tmp, err := os.CreateTemp(filepath.Dir(destPath), ".libris-backup-*.zip")
	if err != nil {
		return BackupSession{}, err
	}
	sess := &backupSession{
		destPath: destPath,
		tmpPath:  tmp.Name(),
		tmp:      tmp,
		zw:       zip.NewWriter(tmp),
	}
	s.mu.Lock()
	if s.backups == nil {
		s.backups = map[string]*backupSession{}
	}
	if _, exists := s.backups[jobID]; exists {
		s.mu.Unlock()
		tmp.Close()
		os.Remove(tmp.Name())
		return BackupSession{}, fmt.Errorf("backup job collision")
	}
	s.backups[jobID] = sess
	s.mu.Unlock()
	return BackupSession{
		JobID:     jobID,
		Path:      destPath,
		UploadURL: fmt.Sprintf("%s/backup/%s/%s/entry", s.baseURL, s.token, jobID),
	}, nil
}

// BackupAddNativeBook copies a registered PDF into the ZIP. The path comes from
// the library database, never from the caller.
func (s *Service) BackupAddNativeBook(jobID string, nativeID int64, zipPath string) error {
	name, err := validateZipEntryName(zipPath)
	if err != nil {
		return err
	}
	srcPath, ok := s.pathFor(nativeID)
	if !ok {
		return fmt.Errorf("book %d not found", nativeID)
	}
	sess := s.lookupBackup(jobID)
	if sess == nil {
		return fmt.Errorf("unknown backup job %q", jobID)
	}
	f, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return err
	}
	return sess.addReader(name, fi.ModTime(), f)
}

func (s *Service) BackupCommit(jobID string) error {
	sess := s.takeBackup(jobID)
	if sess == nil {
		return fmt.Errorf("unknown backup job %q", jobID)
	}
	return sess.commit()
}

// BackupAbort drops a session and its temp file. A second call is a no-op.
func (s *Service) BackupAbort(jobID string) error {
	sess := s.takeBackup(jobID)
	if sess == nil {
		return nil
	}
	sess.abort()
	return nil
}

func (s *Service) abortAllBackups() {
	s.mu.Lock()
	ids := make([]string, 0, len(s.backups))
	for id := range s.backups {
		ids = append(ids, id)
	}
	s.mu.Unlock()
	for _, id := range ids {
		s.BackupAbort(id)
	}
}

func (s *Service) lookupBackup(jobID string) *backupSession {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.backups[jobID]
}

func (s *Service) takeBackup(jobID string) *backupSession {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess := s.backups[jobID]
	delete(s.backups, jobID)
	return sess
}

func (b *backupSession) addReader(name string, mod time.Time, r io.Reader) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return fmt.Errorf("backup closed")
	}
	hdr := &zip.FileHeader{Name: name, Method: zip.Store, Modified: mod}
	hdr.SetMode(0o644)
	w, err := b.zw.CreateHeader(hdr)
	if err != nil {
		return err
	}
	buf := make([]byte, 32*1024)
	_, err = io.CopyBuffer(w, r, buf)
	return err
}

func (b *backupSession) commit() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return fmt.Errorf("backup closed")
	}
	b.closed = true
	err := b.zw.Close()
	if err == nil {
		err = b.tmp.Sync()
	}
	if cerr := b.tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(b.tmpPath, b.destPath)
	}
	if err != nil {
		os.Remove(b.tmpPath)
		return err
	}
	return nil
}

func (b *backupSession) abort() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		os.Remove(b.tmpPath)
		return
	}
	b.closed = true
	if b.zw != nil {
		b.zw.Close()
	}
	if b.tmp != nil {
		b.tmp.Close()
	}
	os.Remove(b.tmpPath)
}

// validateZipEntryName normalizes slashes and rejects empty names, NUL bytes,
// absolute paths, and any "." or ".." segment.
func validateZipEntryName(name string) (string, error) {
	if name == "" || strings.ContainsRune(name, 0) {
		return "", fmt.Errorf("invalid zip entry name")
	}
	name = strings.ReplaceAll(name, `\`, "/")
	if strings.HasPrefix(name, "/") {
		return "", fmt.Errorf("invalid zip entry name")
	}
	for _, seg := range strings.Split(name, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("invalid zip entry name")
		}
	}
	return name, nil
}

// serveBackupEntry streams a POST body into the open ZIP. The per-process token
// is checked before the job id is looked up.
func (s *Service) serveBackupEntry(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/backup/"), "/")
	if len(parts) < 1 || !s.validateToken(parts[0]) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	if len(parts) != 3 || parts[1] == "" || parts[2] != "entry" {
		http.NotFound(w, r)
		return
	}
	sess := s.lookupBackup(parts[1])
	if sess == nil {
		http.NotFound(w, r)
		return
	}
	name, err := validateZipEntryName(r.URL.Query().Get("name"))
	if err != nil {
		http.Error(w, "invalid zip entry name", http.StatusBadRequest)
		return
	}
	if err := sess.addReader(name, time.Now(), r.Body); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
