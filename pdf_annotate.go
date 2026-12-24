package main

import (
	"bytes"
	"compress/zlib"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/egoist/mygo"
)

// AnnotatedStroke is one mark in PDF user space (y up). Polygons are flat
// [x0, y0, x1, y1, ...] rings, already mapped by the page.
type AnnotatedStroke struct {
	RGB       [3]float64  `json:"rgb"`
	Opacity   float64     `json:"opacity"`
	BlendMode string      `json:"blendMode"`
	Polygons  [][]float64 `json:"polygons"`
}

// AnnotatedPage collects the strokes for a 1-based page.
type AnnotatedPage struct {
	Page    int               `json:"page"`
	Strokes []AnnotatedStroke `json:"strokes"`
}

// ExportAnnotatedRequest is the native export: the book is an allowlisted id,
// and Pages carries only the marked pages' vectors, not the PDF.
type ExportAnnotatedRequest struct {
	BookID      int64           `json:"bookId"`
	DefaultName string          `json:"defaultName"`
	Pages       []AnnotatedPage `json:"pages"`
}

// ExportAnnotatedResult is a canceled dialog or the file that was written.
type ExportAnnotatedResult struct {
	Canceled bool   `json:"canceled"`
	Path     string `json:"path,omitempty"`
	Count    int    `json:"count"`
}

var errEncrypted = errors.New("encrypted PDFs are not supported for native annotated export")

// ExportAnnotatedPDF checks the book, asks where to save, then writes.
func (s *Service) ExportAnnotatedPDF(ctx context.Context, req ExportAnnotatedRequest) (ExportAnnotatedResult, error) {
	if _, ok := s.pathFor(req.BookID); !ok {
		return ExportAnnotatedResult{}, fmt.Errorf("book %d not found", req.BookID)
	}
	dest, err := s.chooseSavePath(mygo.SaveDialogOptions{
		Parent:      mygo.CallerWindow(ctx),
		Title:       "Export Annotated PDF",
		DefaultPath: req.DefaultName,
		Filters:     []mygo.FileFilter{{Name: "PDF", Extensions: []string{"pdf"}, MIMETypes: []string{"application/pdf"}}},
	})
	if err != nil {
		if errors.Is(err, mygo.ErrCanceled) {
			return ExportAnnotatedResult{Canceled: true}, nil
		}
		return ExportAnnotatedResult{}, err
	}
	if dest == "" {
		return ExportAnnotatedResult{Canceled: true}, nil
	}
	return s.exportAnnotatedPDFToPath(dest, req)
}

func (s *Service) exportAnnotatedPDFToPath(destPath string, req ExportAnnotatedRequest) (ExportAnnotatedResult, error) {
	srcPath, ok := s.pathFor(req.BookID)
	if !ok {
		return ExportAnnotatedResult{}, fmt.Errorf("book %d not found", req.BookID)
	}
	src, err := os.Open(srcPath)
	if err != nil {
		return ExportAnnotatedResult{}, err
	}
	defer src.Close()
	tmp, err := os.CreateTemp(filepath.Dir(destPath), ".libris-ann-*.pdf")
	if err != nil {
		return ExportAnnotatedResult{}, err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			tmp.Close()
			os.Remove(tmpPath)
		}
	}()
	buf := make([]byte, 32*1024)
	if _, err := io.CopyBuffer(tmp, src, buf); err != nil {
		return ExportAnnotatedResult{}, err
	}
	count := 0
	for _, p := range req.Pages {
		for _, st := range p.Strokes {
			if hasValidPolygon(st) {
				count++
			}
		}
	}
	if count > 0 {
		if _, err := src.Seek(0, io.SeekStart); err != nil {
			return ExportAnnotatedResult{}, err
		}
		fi, err := src.Stat()
		if err != nil {
			return ExportAnnotatedResult{}, err
		}
		n, err := appendAnnotations(tmp, src, fi.Size(), req)
		if err != nil {
			return ExportAnnotatedResult{}, err
		}
		count = n
	}
	if err := tmp.Sync(); err != nil {
		return ExportAnnotatedResult{}, err
	}
	if err := tmp.Close(); err != nil {
		return ExportAnnotatedResult{}, err
	}
	if err := os.Rename(tmpPath, destPath); err != nil {
		return ExportAnnotatedResult{}, err
	}
	cleanup = false
	return ExportAnnotatedResult{Path: destPath, Count: count}, nil
}

// appendAnnotations copies nothing itself: the original bytes are already in dst.
// It appends an incremental update and returns how many strokes were written.
// Pages that are not in the file are skipped, matching the JS exporter.
func appendAnnotations(dst *os.File, src io.ReadSeeker, size int64, req ExportAnnotatedRequest) (int, error) {
	doc, err := openPDF(src, size)
	if err != nil {
		return 0, err
	}
	// A PDF null is an absent value. /Encrypt null is not an encryption dictionary.
	if v := doc.trailer.get("Encrypt"); v != nil {
		if _, isNull := v.(pdfNull); !isNull {
			return 0, errEncrypted
		}
	}
	wanted := map[int][]AnnotatedStroke{}
	for _, p := range req.Pages {
		if p.Page < 1 {
			continue
		}
		for _, st := range p.Strokes {
			if !hasValidPolygon(st) {
				continue
			}
			wanted[p.Page] = append(wanted[p.Page], st)
		}
	}
	found, err := doc.collectPages(wanted)
	if err != nil {
		return 0, err
	}
	if len(found) == 0 {
		return 0, nil
	}
	if err := ensureNL(dst); err != nil {
		return 0, err
	}
	w, err := newObjWriter(dst, doc)
	if err != nil {
		return 0, err
	}
	prefixNum := w.alloc()
	if err := w.writeStream(prefixNum, 0, &pdfDict{}, []byte("q\n")); err != nil {
		return 0, err
	}
	prefix := pdfRef{num: prefixNum, gen: 0}
	gsByKey := map[gsKey]gsDef{}
	written := 0
	pages := make([]int, 0, len(found))
	for n := range found {
		pages = append(pages, n)
	}
	sort.Ints(pages)
	taken := map[string]struct{}{}
	for _, n := range pages {
		if err := collectExtGStateNames(doc, found[n].resources, taken); err != nil {
			return 0, err
		}
	}
	for _, n := range pages {
		hit := found[n]
		body, used, err := contentFor(hit.strokes, gsByKey, taken, w)
		if err != nil {
			return 0, err
		}
		overNum := w.alloc()
		if err := w.writeStream(overNum, 0, &pdfDict{}, body); err != nil {
			return 0, err
		}
		merged, err := doc.mergeResources(hit.resources, used)
		if err != nil {
			return 0, err
		}
		page := hit.dict.clone()
		wrapped, err := wrapContents(doc, hit.dict.get("Contents"), prefix, pdfRef{num: overNum, gen: 0})
		if err != nil {
			return 0, err
		}
		page.set("Contents", wrapped)
		page.set("Resources", merged)
		gen := 0
		if ent, ok := doc.xref[hit.ref.num]; ok {
			gen = ent.writeGen()
		}
		if err := w.writeObj(hit.ref.num, gen, page); err != nil {
			return 0, err
		}
		written += len(hit.strokes)
	}
	if err := w.finish(doc); err != nil {
		return 0, err
	}
	return written, nil
}

type gsKey struct {
	op    string
	blend string
}

type gsDef struct {
	ref  pdfRef
	name string
}

func contentFor(strokes []AnnotatedStroke, gsByKey map[gsKey]gsDef, taken map[string]struct{}, w *objWriter) ([]byte, map[string]pdfRef, error) {
	var b strings.Builder
	// The prefix stream did `q`. `Q` throws away graphics state the original
	// page left behind, then `q` ... `Q` brackets the marks.
	b.WriteString("Q\nq\n")
	used := map[string]pdfRef{}
	for _, st := range strokes {
		if !hasValidPolygon(st) {
			continue
		}
		op, blend, err := normInk(st)
		if err != nil {
			return nil, nil, err
		}
		key := gsKey{op: pdfFloat(op), blend: blend}
		gs, ok := gsByKey[key]
		if !ok {
			num := w.alloc()
			name := nextExtGStateName(taken)
			gs = gsDef{ref: pdfRef{num: num, gen: 0}, name: name}
			dict := &pdfDict{}
			dict.set("Type", pdfName("ExtGState"))
			dict.set("ca", pdfReal(mustFloat(key.op)))
			dict.set("CA", pdfReal(mustFloat(key.op)))
			dict.set("BM", pdfName(blend))
			if err := w.writeObj(num, 0, dict); err != nil {
				return nil, nil, err
			}
			gsByKey[key] = gs
		}
		used[gs.name] = gs.ref
		fmt.Fprintf(&b, "/%s gs\n%s %s %s rg\n", gs.name, pdfFloat(clamp01(st.RGB[0])), pdfFloat(clamp01(st.RGB[1])), pdfFloat(clamp01(st.RGB[2])))
		drew := false
		for _, poly := range st.Polygons {
			if len(poly) < 6 || len(poly)%2 != 0 {
				continue
			}
			fmt.Fprintf(&b, "%s %s m\n", pdfFloat(poly[0]), pdfFloat(poly[1]))
			for i := 2; i < len(poly); i += 2 {
				fmt.Fprintf(&b, "%s %s l\n", pdfFloat(poly[i]), pdfFloat(poly[i+1]))
			}
			b.WriteString("h\n")
			drew = true
		}
		if drew {
			b.WriteString("f\n")
		}
	}
	b.WriteString("Q\n")
	return []byte(b.String()), used, nil
}

func hasValidPolygon(st AnnotatedStroke) bool {
	for _, poly := range st.Polygons {
		if len(poly) >= 6 && len(poly)%2 == 0 {
			return true
		}
	}
	return false
}

func nextExtGStateName(taken map[string]struct{}) string {
	for k := 0; ; k++ {
		name := fmt.Sprintf("LibrisGS%d", k)
		if _, ok := taken[name]; ok {
			continue
		}
		taken[name] = struct{}{}
		return name
	}
}

func collectExtGStateNames(doc *pdfDoc, resources pdfValue, taken map[string]struct{}) error {
	if resources == nil {
		return nil
	}
	res, err := doc.resolveDict(resources)
	if err != nil {
		return err
	}
	ev := res.get("ExtGState")
	if ev == nil {
		return nil
	}
	ext, err := doc.resolveDict(ev)
	if err != nil {
		return err
	}
	for _, k := range ext.keys {
		taken[k] = struct{}{}
	}
	return nil
}

func normInk(st AnnotatedStroke) (float64, string, error) {
	switch st.BlendMode {
	case "Normal", "Multiply":
	default:
		return 0, "", fmt.Errorf("unsupported blend mode %q", st.BlendMode)
	}
	return clamp01(st.Opacity), st.BlendMode, nil
}

func wrapContents(doc *pdfDoc, orig pdfValue, prefix, overlay pdfRef) (*pdfArray, error) {
	a := &pdfArray{}
	a.items = append(a.items, prefix)
	if ref, ok := orig.(pdfRef); ok {
		obj, err := doc.derefContents(ref)
		if err != nil {
			return nil, err
		}
		if arr, ok := obj.(*pdfArray); ok {
			a.items = append(a.items, arr.items...)
		} else {
			a.items = append(a.items, ref)
		}
	} else if arr, ok := orig.(*pdfArray); ok {
		a.items = append(a.items, arr.items...)
	} else if orig != nil {
		a.items = append(a.items, orig)
	}
	a.items = append(a.items, overlay)
	return a, nil
}

func ensureNL(f *os.File) error {
	off, err := f.Seek(0, io.SeekEnd)
	if err != nil || off == 0 {
		return err
	}
	var b [1]byte
	if _, err := f.ReadAt(b[:], off-1); err != nil {
		return err
	}
	if b[0] == '\n' {
		return nil
	}
	_, err = f.Write([]byte{'\n'})
	return err
}

func clamp01(x float64) float64 {
	if x != x || x < 0 {
		return 0
	}
	if x > 1 {
		return 1
	}
	return x
}

func pdfFloat(f float64) string {
	if f != f {
		return "0"
	}
	s := strconv.FormatFloat(f, 'f', 5, 64)
	s = strings.TrimRight(s, "0")
	s = strings.TrimRight(s, ".")
	if s == "" || s == "-" || s == "-0" {
		return "0"
	}
	return s
}

func mustFloat(s string) float64 {
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0
	}
	return f
}

// --- PDF objects -----------------------------------------------------------

type pdfInt int64
type pdfReal float64
type pdfBool bool
type pdfName string
type pdfNull struct{}

type pdfString struct{ b []byte }

type pdfRef struct{ num, gen int }

type pdfArray struct{ items []pdfValue }

type pdfDict struct {
	keys []string
	vals []pdfValue
}

type pdfStream struct {
	dict *pdfDict
	data []byte
}

type pdfValue interface{ pdfValue() }

func (pdfInt) pdfValue()     {}
func (pdfReal) pdfValue()    {}
func (pdfBool) pdfValue()    {}
func (pdfName) pdfValue()    {}
func (pdfNull) pdfValue()    {}
func (pdfString) pdfValue()  {}
func (pdfRef) pdfValue()     {}
func (*pdfArray) pdfValue()  {}
func (*pdfDict) pdfValue()   {}
func (*pdfStream) pdfValue() {}

func (d *pdfDict) get(k string) pdfValue {
	if d == nil {
		return nil
	}
	for i, key := range d.keys {
		if key == k {
			return d.vals[i]
		}
	}
	return nil
}

func (d *pdfDict) set(k string, v pdfValue) {
	for i, key := range d.keys {
		if key == k {
			d.vals[i] = v
			return
		}
	}
	d.keys = append(d.keys, k)
	d.vals = append(d.vals, v)
}

func (d *pdfDict) clone() *pdfDict {
	if d == nil {
		return &pdfDict{}
	}
	return &pdfDict{
		keys: append([]string(nil), d.keys...),
		vals: append([]pdfValue(nil), d.vals...),
	}
}

func nameIs(v pdfValue, want string) bool {
	n, ok := v.(pdfName)
	return ok && string(n) == want
}

func intOf(v pdfValue) (int, bool) {
	n, ok := int64Of(v)
	return int(n), ok
}

func int64Of(v pdfValue) (int64, bool) {
	switch t := v.(type) {
	case pdfInt:
		return int64(t), true
	case pdfReal:
		return int64(t), true
	default:
		return 0, false
	}
}

func writePDF(w io.Writer, v pdfValue) error {
	switch t := v.(type) {
	case nil:
		_, err := io.WriteString(w, "null")
		return err
	case pdfNull:
		_, err := io.WriteString(w, "null")
		return err
	case pdfBool:
		s := "false"
		if t {
			s = "true"
		}
		_, err := io.WriteString(w, s)
		return err
	case pdfInt:
		_, err := fmt.Fprintf(w, "%d", int64(t))
		return err
	case pdfReal:
		_, err := io.WriteString(w, pdfFloat(float64(t)))
		return err
	case pdfName:
		return writeName(w, string(t))
	case pdfString:
		return writeHex(w, t.b)
	case pdfRef:
		_, err := fmt.Fprintf(w, "%d %d R", t.num, t.gen)
		return err
	case *pdfArray:
		if _, err := io.WriteString(w, "["); err != nil {
			return err
		}
		for i, it := range t.items {
			if i > 0 {
				if _, err := io.WriteString(w, " "); err != nil {
					return err
				}
			}
			if err := writePDF(w, it); err != nil {
				return err
			}
		}
		_, err := io.WriteString(w, "]")
		return err
	case *pdfDict:
		if _, err := io.WriteString(w, "<<"); err != nil {
			return err
		}
		for i, k := range t.keys {
			if _, err := io.WriteString(w, " "); err != nil {
				return err
			}
			if err := writeName(w, k); err != nil {
				return err
			}
			if _, err := io.WriteString(w, " "); err != nil {
				return err
			}
			if err := writePDF(w, t.vals[i]); err != nil {
				return err
			}
		}
		_, err := io.WriteString(w, " >>")
		return err
	case *pdfStream:
		if err := writePDF(w, t.dict); err != nil {
			return err
		}
		if _, err := io.WriteString(w, "\nstream\n"); err != nil {
			return err
		}
		if _, err := w.Write(t.data); err != nil {
			return err
		}
		_, err := io.WriteString(w, "\nendstream")
		return err
	default:
		return fmt.Errorf("cannot write %T", v)
	}
}

func writeName(w io.Writer, n string) error {
	if _, err := io.WriteString(w, "/"); err != nil {
		return err
	}
	for i := 0; i < len(n); i++ {
		c := n[i]
		if c < 33 || c > 126 || strings.ContainsRune("#()<>[]{}/%", rune(c)) {
			if _, err := fmt.Fprintf(w, "#%02X", c); err != nil {
				return err
			}
			continue
		}
		if _, err := w.Write([]byte{c}); err != nil {
			return err
		}
	}
	return nil
}

func writeHex(w io.Writer, b []byte) error {
	if _, err := io.WriteString(w, "<"); err != nil {
		return err
	}
	for _, c := range b {
		if _, err := fmt.Fprintf(w, "%02X", c); err != nil {
			return err
		}
	}
	_, err := io.WriteString(w, ">")
	return err
}

// --- file reader -----------------------------------------------------------

type xrefEnt struct {
	typ byte  // 0 free, 1 uncompressed, 2 compressed
	a   int64 // offset or object-stream number
	b   int   // generation or index in the object stream
}

func (e xrefEnt) writeGen() int {
	if e.typ == 2 || e.b < 0 {
		return 0
	}
	return e.b
}

type xrefSec struct {
	entries  map[int]xrefEnt
	trailer  *pdfDict
	isStream bool
	prev     int64
}

type objStm struct {
	nums  []int
	offs  []int
	first int
	data  []byte
	vals  map[int]pdfValue
}

type pdfDoc struct {
	r          io.ReadSeeker
	size       int64
	sc         *scanner
	xref       map[int]xrefEnt
	trailer    *pdfDict
	xrefStream bool
	startxref  int64
	cache      map[int]pdfValue
	objstms    map[int]*objStm
}

func openPDF(r io.ReadSeeker, size int64) (*pdfDoc, error) {
	start, err := findStartXRef(r, size)
	if err != nil {
		return nil, err
	}
	doc := &pdfDoc{
		r: r, size: size, sc: newScanner(r), startxref: start,
		xref: map[int]xrefEnt{}, cache: map[int]pdfValue{}, objstms: map[int]*objStm{},
	}
	if err := doc.loadChain(start); err != nil {
		return nil, err
	}
	return doc, nil
}

func findStartXRef(r io.ReadSeeker, size int64) (int64, error) {
	if size <= 0 {
		return 0, fmt.Errorf("empty pdf")
	}
	n := int64(64 * 1024)
	if n > size {
		n = size
	}
	buf := make([]byte, n)
	if _, err := r.Seek(size-n, io.SeekStart); err != nil {
		return 0, err
	}
	if _, err := io.ReadFull(r, buf); err != nil {
		return 0, err
	}
	rel := bytes.LastIndex(buf, []byte("startxref"))
	if rel < 0 {
		return 0, fmt.Errorf("startxref not found")
	}
	rest := buf[rel+len("startxref"):]
	i := 0
	for i < len(rest) && isWS(rest[i]) {
		i++
	}
	j := i
	for j < len(rest) && rest[j] >= '0' && rest[j] <= '9' {
		j++
	}
	if j == i {
		return 0, fmt.Errorf("startxref has no offset")
	}
	return strconv.ParseInt(string(rest[i:j]), 10, 64)
}

func (f *pdfDoc) loadChain(start int64) error {
	var secs []*xrefSec
	off := start
	seen := map[int64]bool{}
	for off > 0 {
		if seen[off] {
			return fmt.Errorf("cyclic xref at %d", off)
		}
		seen[off] = true
		sec, err := f.parseSection(off)
		if err != nil {
			return err
		}
		secs = append(secs, sec)
		off = sec.prev
	}
	merged := &pdfDict{}
	for i := len(secs) - 1; i >= 0; i-- {
		for n, e := range secs[i].entries {
			f.xref[n] = e
		}
		if tr := secs[i].trailer; tr != nil {
			for ki, k := range tr.keys {
				merged.set(k, tr.vals[ki])
			}
		}
		f.xrefStream = secs[i].isStream
	}
	if len(merged.keys) == 0 {
		return fmt.Errorf("pdf trailer is missing")
	}
	f.trailer = merged
	return nil
}

func (f *pdfDoc) parseSection(off int64) (*xrefSec, error) {
	if err := f.sc.seek(off); err != nil {
		return nil, err
	}
	if err := f.sc.skipWS(); err != nil {
		return nil, err
	}
	if f.sc.peekKeyword("xref") {
		return f.parseClassic()
	}
	entries, dict, err := f.readXRefStreamObject()
	if err != nil {
		return nil, err
	}
	prev, _ := int64Of(dict.get("Prev"))
	return &xrefSec{entries: entries, trailer: dict, isStream: true, prev: prev}, nil
}

func (f *pdfDoc) parseClassic() (*xrefSec, error) {
	if err := f.sc.expectKeyword("xref"); err != nil {
		return nil, err
	}
	entries := map[int]xrefEnt{}
	for {
		if f.sc.peekKeyword("trailer") {
			if err := f.sc.expectKeyword("trailer"); err != nil {
				return nil, err
			}
			break
		}
		start, err := f.sc.readInt()
		if err != nil {
			return nil, err
		}
		count, err := f.sc.readInt()
		if err != nil {
			return nil, err
		}
		for i := int64(0); i < count; i++ {
			off, err := f.sc.readInt()
			if err != nil {
				return nil, err
			}
			gen, err := f.sc.readInt()
			if err != nil {
				return nil, err
			}
			// The generation number and the n/f flag are separated by a space.
			if err := f.sc.skipWS(); err != nil {
				return nil, err
			}
			flag, err := f.sc.readToken()
			if err != nil {
				return nil, err
			}
			ent := xrefEnt{a: off, b: int(gen)}
			switch flag {
			case "n":
				ent.typ = 1
			case "f":
				ent.typ = 0
			default:
				return nil, fmt.Errorf("bad xref flag %q", flag)
			}
			entries[int(start+i)] = ent
		}
	}
	if err := f.sc.skipWS(); err != nil {
		return nil, err
	}
	tr, err := f.sc.parseDict()
	if err != nil {
		return nil, err
	}
	if v := tr.get("XRefStm"); v != nil {
		stmOff, ok := int64Of(v)
		if !ok {
			return nil, fmt.Errorf("bad /XRefStm")
		}
		stmEntries, _, err := f.xrefStreamAt(stmOff)
		if err != nil {
			return nil, fmt.Errorf("xref stream at %d: %w", stmOff, err)
		}
		merged := make(map[int]xrefEnt, len(entries)+len(stmEntries))
		for n, e := range entries {
			merged[n] = e
		}
		for n, e := range stmEntries {
			// ISO 32000-1 §7.5.8.4: an active /XRefStm entry wins over the
			// classic table's free placeholder for the same object.
			if e.typ != 0 || entries[n].typ == 0 {
				merged[n] = e
			}
		}
		entries = merged
	}
	prev, _ := int64Of(tr.get("Prev"))
	return &xrefSec{entries: entries, trailer: tr, prev: prev}, nil
}

func (f *pdfDoc) xrefStreamAt(off int64) (map[int]xrefEnt, *pdfDict, error) {
	if err := f.sc.seek(off); err != nil {
		return nil, nil, err
	}
	if err := f.sc.skipWS(); err != nil {
		return nil, nil, err
	}
	return f.readXRefStreamObject()
}

func (f *pdfDoc) readXRefStreamObject() (map[int]xrefEnt, *pdfDict, error) {
	if _, err := f.sc.readInt(); err != nil {
		return nil, nil, err
	}
	if _, err := f.sc.readInt(); err != nil {
		return nil, nil, err
	}
	if err := f.sc.expectKeyword("obj"); err != nil {
		return nil, nil, err
	}
	val, err := f.parseBody(true)
	if err != nil {
		return nil, nil, err
	}
	if err := f.sc.skipWS(); err != nil {
		return nil, nil, err
	}
	if err := f.sc.expectKeyword("endobj"); err != nil {
		return nil, nil, err
	}
	st, ok := val.(*pdfStream)
	if !ok {
		return nil, nil, fmt.Errorf("cross-reference is not a stream")
	}
	if t := st.dict.get("Type"); t != nil && !nameIs(t, "XRef") {
		return nil, nil, fmt.Errorf("object is %v, want XRef", t)
	}
	entries, err := decodeXRefStream(st)
	if err != nil {
		return nil, nil, err
	}
	return entries, st.dict, nil
}

func decodeXRefStream(st *pdfStream) (map[int]xrefEnt, error) {
	data, err := decodeStream(st)
	if err != nil {
		return nil, err
	}
	wa, ok := st.dict.get("W").(*pdfArray)
	if !ok || len(wa.items) != 3 {
		return nil, fmt.Errorf("xref stream missing /W")
	}
	w := [3]int{}
	for i := 0; i < 3; i++ {
		n, ok := intOf(wa.items[i])
		if !ok || n < 0 {
			return nil, fmt.Errorf("bad /W")
		}
		w[i] = n
	}
	row := w[0] + w[1] + w[2]
	if row <= 0 {
		return nil, fmt.Errorf("empty xref field width")
	}
	var index []int
	if arr, ok := st.dict.get("Index").(*pdfArray); ok && len(arr.items) > 0 {
		if len(arr.items)%2 != 0 {
			return nil, fmt.Errorf("bad /Index")
		}
		for i := 0; i < len(arr.items); i += 2 {
			a, ok1 := intOf(arr.items[i])
			b, ok2 := intOf(arr.items[i+1])
			if !ok1 || !ok2 || b < 0 {
				return nil, fmt.Errorf("bad /Index")
			}
			index = append(index, a, b)
		}
	} else {
		size, ok := intOf(st.dict.get("Size"))
		if !ok {
			return nil, fmt.Errorf("xref stream missing /Size")
		}
		index = []int{0, size}
	}
	entries := map[int]xrefEnt{}
	at := 0
	for i := 0; i < len(index); i += 2 {
		start, count := index[i], index[i+1]
		for n := 0; n < count; n++ {
			if at+row > len(data) {
				return nil, fmt.Errorf("xref stream truncated")
			}
			raw := data[at : at+row]
			at += row
			typ := 1
			if w[0] > 0 {
				typ = int(fieldUint(raw[:w[0]]))
			}
			f2 := fieldUint(raw[w[0] : w[0]+w[1]])
			f3 := fieldUint(raw[w[0]+w[1] : row])
			entries[start+n] = xrefEnt{typ: byte(typ), a: int64(f2), b: int(f3)}
		}
	}
	return entries, nil
}

func fieldUint(b []byte) uint64 {
	var n uint64
	for _, c := range b {
		n = n<<8 | uint64(c)
	}
	return n
}

func decodeStream(st *pdfStream) ([]byte, error) {
	filters := filterNames(st.dict.get("Filter"))
	data := st.data
	var err error
	if len(filters) == 0 {
		return undoPredictor(data, parmAt(st.dict.get("DecodeParms"), 0))
	}
	for i, name := range filters {
		switch name {
		case "FlateDecode":
			data, err = zlibDecode(data)
		case "ASCIIHexDecode":
			data, err = asciiHexDecode(data)
		case "ASCII85Decode":
			data, err = ascii85Decode(data)
		default:
			return nil, fmt.Errorf("unsupported filter %s", name)
		}
		if err != nil {
			return nil, err
		}
		data, err = undoPredictor(data, parmAt(st.dict.get("DecodeParms"), i))
		if err != nil {
			return nil, err
		}
	}
	return data, nil
}

func asciiHexDecode(b []byte) ([]byte, error) {
	out := make([]byte, 0, len(b)/2)
	hi := -1
	emit := func(v byte) error {
		if len(out) >= 32<<20 {
			return fmt.Errorf("ASCIIHex output too large")
		}
		out = append(out, v)
		return nil
	}
	for _, c := range b {
		if isWS(c) {
			continue
		}
		if c == '>' {
			if hi >= 0 {
				if err := emit(byte(hi << 4)); err != nil {
					return nil, err
				}
			}
			return out, nil
		}
		n, ok := hexNibble(c)
		if !ok {
			return nil, fmt.Errorf("bad ASCIIHex digit %#x", c)
		}
		if hi < 0 {
			hi = n
			continue
		}
		if err := emit(byte(hi<<4 | n)); err != nil {
			return nil, err
		}
		hi = -1
	}
	if hi >= 0 {
		if err := emit(byte(hi << 4)); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func hexNibble(c byte) (int, bool) {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0'), true
	case c >= 'A' && c <= 'F':
		return int(c-'A') + 10, true
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10, true
	default:
		return 0, false
	}
}

func ascii85Decode(b []byte) ([]byte, error) {
	out := make([]byte, 0, len(b))
	var group [5]byte
	n := 0
	write := func(count int) error {
		for i := count; i < 5; i++ {
			group[i] = 'u'
		}
		var val uint32
		for i := 0; i < 5; i++ {
			val = val*85 + uint32(group[i]-'!')
		}
		raw := [4]byte{byte(val >> 24), byte(val >> 16), byte(val >> 8), byte(val)}
		keep := 4
		if count < 5 {
			keep = count - 1
		}
		if len(out)+keep > 32<<20 {
			return fmt.Errorf("ASCII85 output too large")
		}
		out = append(out, raw[:keep]...)
		return nil
	}
	for i := 0; i < len(b); i++ {
		c := b[i]
		if isWS(c) {
			continue
		}
		if c == 'z' {
			if n != 0 {
				return nil, fmt.Errorf("ASCII85 z inside a group")
			}
			if len(out)+4 > 32<<20 {
				return nil, fmt.Errorf("ASCII85 output too large")
			}
			out = append(out, 0, 0, 0, 0)
			continue
		}
		if c == '~' {
			if i+1 >= len(b) || b[i+1] != '>' {
				return nil, fmt.Errorf("bad ASCII85 EOD")
			}
			if n == 1 {
				return nil, fmt.Errorf("truncated ASCII85 group")
			}
			if n > 1 {
				if err := write(n); err != nil {
					return nil, err
				}
			}
			return out, nil
		}
		if c < '!' || c > 'u' {
			return nil, fmt.Errorf("bad ASCII85 byte %#x", c)
		}
		group[n] = c
		n++
		if n == 5 {
			if err := write(5); err != nil {
				return nil, err
			}
			n = 0
		}
	}
	if n == 1 {
		return nil, fmt.Errorf("truncated ASCII85 group")
	}
	if n > 1 {
		if err := write(n); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func filterNames(v pdfValue) []string {
	switch t := v.(type) {
	case nil:
		return nil
	case pdfName:
		return []string{string(t)}
	case *pdfArray:
		out := make([]string, 0, len(t.items))
		for _, it := range t.items {
			if n, ok := it.(pdfName); ok {
				out = append(out, string(n))
			}
		}
		return out
	default:
		return nil
	}
}

func parmAt(v pdfValue, i int) *pdfDict {
	switch t := v.(type) {
	case *pdfDict:
		if i == 0 {
			return t
		}
	case *pdfArray:
		if i >= 0 && i < len(t.items) {
			d, _ := t.items[i].(*pdfDict)
			return d
		}
	}
	return nil
}

func zlibDecode(b []byte) ([]byte, error) {
	r, err := zlib.NewReader(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	defer r.Close()
	out, err := io.ReadAll(io.LimitReader(r, 32<<20+1))
	if err != nil {
		return nil, err
	}
	if len(out) > 32<<20 {
		return nil, fmt.Errorf("flate output too large")
	}
	return out, nil
}

func undoPredictor(data []byte, parm *pdfDict) ([]byte, error) {
	if parm == nil {
		return data, nil
	}
	pred, ok := intOf(parm.get("Predictor"))
	if !ok || pred <= 1 {
		return data, nil
	}
	colors, _ := intOf(parm.get("Colors"))
	if colors <= 0 {
		colors = 1
	}
	bpc, _ := intOf(parm.get("BitsPerComponent"))
	if bpc <= 0 {
		bpc = 8
	}
	cols, _ := intOf(parm.get("Columns"))
	if cols <= 0 {
		cols = 1
	}
	width := (cols*colors*bpc + 7) / 8
	bpp := (colors*bpc + 7) / 8
	if bpp < 1 {
		bpp = 1
	}
	if pred == 2 {
		if width <= 0 || len(data)%width != 0 {
			return nil, fmt.Errorf("tiff predictor size")
		}
		out := append([]byte(nil), data...)
		for row := 0; row < len(out); row += width {
			for i := bpp; i < width; i++ {
				out[row+i] += out[row+i-bpp]
			}
		}
		return out, nil
	}
	if pred < 10 || pred > 15 {
		return nil, fmt.Errorf("unsupported predictor %d", pred)
	}
	stride := width + 1
	if width <= 0 || len(data)%stride != 0 {
		return nil, fmt.Errorf("png predictor size")
	}
	rows := len(data) / stride
	out := make([]byte, rows*width)
	var prev []byte
	for r := 0; r < rows; r++ {
		tag := data[r*stride]
		dst := out[r*width : (r+1)*width]
		copy(dst, data[r*stride+1:(r+1)*stride])
		if err := pngUnfilter(tag, dst, prev, bpp); err != nil {
			return nil, err
		}
		prev = dst
	}
	return out, nil
}

func pngUnfilter(tag byte, row, prev []byte, bpp int) error {
	if prev == nil {
		prev = make([]byte, len(row))
	}
	switch tag {
	case 0:
		return nil
	case 1:
		for i := 0; i < len(row); i++ {
			left := byte(0)
			if i >= bpp {
				left = row[i-bpp]
			}
			row[i] += left
		}
	case 2:
		for i := 0; i < len(row); i++ {
			row[i] += prev[i]
		}
	case 3:
		for i := 0; i < len(row); i++ {
			left := byte(0)
			if i >= bpp {
				left = row[i-bpp]
			}
			row[i] += byte((int(left) + int(prev[i])) / 2)
		}
	case 4:
		for i := 0; i < len(row); i++ {
			left, upLeft := byte(0), byte(0)
			if i >= bpp {
				left = row[i-bpp]
				upLeft = prev[i-bpp]
			}
			row[i] += paeth(left, prev[i], upLeft)
		}
	default:
		return fmt.Errorf("bad png filter %d", tag)
	}
	return nil
}

func paeth(a, b, c byte) byte {
	p := int(a) + int(b) - int(c)
	pa, pb, pc := absInt(p-int(a)), absInt(p-int(b)), absInt(p-int(c))
	if pa <= pb && pa <= pc {
		return a
	}
	if pb <= pc {
		return b
	}
	return c
}

func absInt(x int) int {
	if x < 0 {
		return -x
	}
	return x
}

// derefContents resolves an indirect /Contents value without reading a stream
// body. A page's content stream can be many megabytes; only an array of
// references needs to be parsed so it can be spliced flat.
func (f *pdfDoc) derefContents(ref pdfRef) (pdfValue, error) {
	if v, ok := f.cache[ref.num]; ok {
		return v, nil
	}
	ent, ok := f.xref[ref.num]
	if !ok || ent.typ == 0 {
		return nil, fmt.Errorf("object %d is not in the xref", ref.num)
	}
	if ent.typ == 2 {
		return f.object(ref.num)
	}
	return f.readFileObject(ent.a, ref.num, false)
}

func (f *pdfDoc) object(num int) (pdfValue, error) {
	if v, ok := f.cache[num]; ok {
		return v, nil
	}
	ent, ok := f.xref[num]
	if !ok || ent.typ == 0 {
		return nil, fmt.Errorf("object %d is not in the xref", num)
	}
	var (
		v   pdfValue
		err error
	)
	if ent.typ == 2 {
		v, err = f.objStmValue(int(ent.a), ent.b)
	} else {
		v, err = f.readFileObject(ent.a, num, true)
	}
	if err != nil {
		return nil, err
	}
	f.cache[num] = v
	return v, nil
}

func (f *pdfDoc) readFileObject(off int64, want int, loadStream bool) (pdfValue, error) {
	if err := f.sc.seek(off); err != nil {
		return nil, err
	}
	if err := f.sc.skipWS(); err != nil {
		return nil, err
	}
	num, err := f.sc.readInt()
	if err != nil {
		return nil, err
	}
	if _, err := f.sc.readInt(); err != nil {
		return nil, err
	}
	if err := f.sc.expectKeyword("obj"); err != nil {
		return nil, err
	}
	if want != 0 && int(num) != want {
		return nil, fmt.Errorf("xref %d points at object %d", want, num)
	}
	val, err := f.parseBody(loadStream)
	if err != nil {
		return nil, err
	}
	if _, skip := val.(*pdfStream); skip && !loadStream {
		return val, nil
	}
	if err := f.sc.skipWS(); err != nil {
		return nil, err
	}
	if err := f.sc.expectKeyword("endobj"); err != nil {
		return nil, err
	}
	return val, nil
}

func (f *pdfDoc) parseBody(loadStream bool) (pdfValue, error) {
	v, err := f.sc.parseValue()
	if err != nil {
		return nil, err
	}
	d, ok := v.(*pdfDict)
	if !ok || !f.sc.peekKeyword("stream") {
		return v, nil
	}
	if !loadStream {
		return &pdfStream{dict: d}, nil
	}
	return f.finishStream(d)
}

func (f *pdfDoc) finishStream(d *pdfDict) (*pdfStream, error) {
	if err := f.sc.expectKeyword("stream"); err != nil {
		return nil, err
	}
	c, err := f.sc.readByte()
	if err != nil {
		return nil, err
	}
	if c == '\r' {
		if n, err := f.sc.peekByte(); err == nil && n == '\n' {
			f.sc.readByte()
		}
	} else if c != '\n' {
		return nil, fmt.Errorf("stream at %d is missing its line break", f.sc.pos())
	}
	n, err := f.streamLen(d)
	if err != nil {
		return nil, err
	}
	data, err := f.sc.readExact(f.sc.pos(), n)
	if err != nil {
		return nil, err
	}
	if err := f.sc.skipWS(); err != nil {
		return nil, err
	}
	if err := f.sc.expectKeyword("endstream"); err != nil {
		return nil, err
	}
	return &pdfStream{dict: d, data: data}, nil
}

func (f *pdfDoc) streamLen(d *pdfDict) (int, error) {
	v := d.get("Length")
	if n, ok := intOf(v); ok {
		if n < 0 {
			return 0, fmt.Errorf("negative stream length")
		}
		return n, nil
	}
	ref, ok := v.(pdfRef)
	if !ok {
		return 0, fmt.Errorf("stream is missing /Length")
	}
	mark := f.sc.pos()
	obj, err := f.object(ref.num)
	if seekErr := f.sc.seek(mark); seekErr != nil && err == nil {
		err = seekErr
	}
	if err != nil {
		return 0, err
	}
	n, ok := intOf(obj)
	if !ok || n < 0 {
		return 0, fmt.Errorf("bad stream length")
	}
	return n, nil
}

func (f *pdfDoc) objStmValue(stmNum, index int) (pdfValue, error) {
	c, err := f.loadObjStm(stmNum)
	if err != nil {
		return nil, err
	}
	if index < 0 || index >= len(c.nums) {
		return nil, fmt.Errorf("object stream %d has no index %d", stmNum, index)
	}
	num := c.nums[index]
	if v, ok := c.vals[num]; ok {
		return v, nil
	}
	sc := newScanner(bytes.NewReader(c.data))
	if err := sc.seek(int64(c.first + c.offs[index])); err != nil {
		return nil, err
	}
	v, err := sc.parseValue()
	if err != nil {
		return nil, err
	}
	c.vals[num] = v
	return v, nil
}

func (f *pdfDoc) loadObjStm(stmNum int) (*objStm, error) {
	if c, ok := f.objstms[stmNum]; ok {
		return c, nil
	}
	ent, ok := f.xref[stmNum]
	if !ok || ent.typ != 1 {
		return nil, fmt.Errorf("object stream %d is not stored in the file", stmNum)
	}
	v, err := f.readFileObject(ent.a, stmNum, true)
	if err != nil {
		return nil, err
	}
	st, ok := v.(*pdfStream)
	if !ok {
		return nil, fmt.Errorf("object %d is not a stream", stmNum)
	}
	if t := st.dict.get("Type"); t != nil && !nameIs(t, "ObjStm") {
		return nil, fmt.Errorf("object %d is not an ObjStm", stmNum)
	}
	data, err := decodeStream(st)
	if err != nil {
		return nil, err
	}
	n, ok := intOf(st.dict.get("N"))
	if !ok || n < 0 {
		return nil, fmt.Errorf("object stream %d has a bad /N", stmNum)
	}
	first, ok := intOf(st.dict.get("First"))
	if !ok || first < 0 {
		return nil, fmt.Errorf("object stream %d has a bad /First", stmNum)
	}
	sc := newScanner(bytes.NewReader(data))
	c := &objStm{first: first, data: data, vals: map[int]pdfValue{}}
	for i := 0; i < n; i++ {
		num, err := sc.readInt()
		if err != nil {
			return nil, err
		}
		off, err := sc.readInt()
		if err != nil {
			return nil, err
		}
		c.nums = append(c.nums, int(num))
		c.offs = append(c.offs, int(off))
	}
	f.objstms[stmNum] = c
	f.cache[stmNum] = v
	return c, nil
}

func (f *pdfDoc) resolveDict(v pdfValue) (*pdfDict, error) {
	switch t := v.(type) {
	case *pdfDict:
		return t, nil
	case pdfRef:
		obj, err := f.object(t.num)
		if err != nil {
			return nil, err
		}
		if d, ok := obj.(*pdfDict); ok {
			return d, nil
		}
		if st, ok := obj.(*pdfStream); ok {
			return st.dict, nil
		}
		return nil, fmt.Errorf("object %d is not a dictionary", t.num)
	default:
		return nil, fmt.Errorf("expected a dictionary, got %T", v)
	}
}

type pageHit struct {
	ref       pdfRef
	dict      *pdfDict
	resources pdfValue
	strokes   []AnnotatedStroke
}

type inherited struct {
	resources pdfValue
}

func (in inherited) with(d *pdfDict) inherited {
	if v := d.get("Resources"); v != nil {
		in.resources = v
	}
	return in
}

func (f *pdfDoc) collectPages(wanted map[int][]AnnotatedStroke) (map[int]pageHit, error) {
	root, err := f.resolveDict(f.trailer.get("Root"))
	if err != nil {
		return nil, err
	}
	pages, ok := root.get("Pages").(pdfRef)
	if !ok {
		return nil, fmt.Errorf("page tree is not an indirect object")
	}
	ids := map[int]struct{}{}
	for n := range wanted {
		ids[n] = struct{}{}
	}
	out := map[int]pageHit{}
	if _, err := f.walkPages(pages, 1, inherited{}, ids, wanted, out, map[int]bool{}); err != nil {
		return nil, err
	}
	return out, nil
}

func (f *pdfDoc) walkPages(ref pdfRef, pageNum int, inh inherited, ids map[int]struct{}, wanted map[int][]AnnotatedStroke, out map[int]pageHit, stack map[int]bool) (int, error) {
	if stack[ref.num] {
		return 0, fmt.Errorf("cyclic page tree at object %d", ref.num)
	}
	stack[ref.num] = true
	defer delete(stack, ref.num)
	d, err := f.resolveDict(ref)
	if err != nil {
		return 0, err
	}
	kidsVal := d.get("Kids")
	if kidsRef, ok := kidsVal.(pdfRef); ok {
		obj, err := f.object(kidsRef.num)
		if err != nil {
			return 0, err
		}
		kidsVal = obj
	}
	kids, hasKids := kidsVal.(*pdfArray)
	if nameIs(d.get("Type"), "Page") || !hasKids {
		if strokes, ok := wanted[pageNum]; ok {
			merged := inh.with(d)
			out[pageNum] = pageHit{ref: ref, dict: d, resources: merged.resources, strokes: strokes}
		}
		return pageNum + 1, nil
	}
	count, hasCount := intOf(d.get("Count"))
	next := inh.with(d)
	if hasCount && !pageOverlaps(ids, pageNum, count) {
		return pageNum + count, nil
	}
	n := pageNum
	for _, kid := range kids.items {
		kr, ok := kid.(pdfRef)
		if !ok {
			return 0, fmt.Errorf("page tree kid is not a reference")
		}
		n, err = f.walkPages(kr, n, next, ids, wanted, out, stack)
		if err != nil {
			return 0, err
		}
	}
	return n, nil
}

func pageOverlaps(ids map[int]struct{}, start, count int) bool {
	if count <= 0 {
		return false
	}
	for p := range ids {
		if p >= start && p < start+count {
			return true
		}
	}
	return false
}

func (f *pdfDoc) mergeResources(base pdfValue, extra map[string]pdfRef) (*pdfDict, error) {
	var src *pdfDict
	if base != nil {
		d, err := f.resolveDict(base)
		if err != nil {
			return nil, err
		}
		src = d
	}
	out := src.clone()
	var ext *pdfDict
	if ev := out.get("ExtGState"); ev != nil {
		ed, err := f.resolveDict(ev)
		if err != nil {
			return nil, err
		}
		ext = ed.clone()
	} else {
		ext = &pdfDict{}
	}
	names := make([]string, 0, len(extra))
	for name := range extra {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		ext.set(name, extra[name])
	}
	out.set("ExtGState", ext)
	return out, nil
}

// --- incremental writer ----------------------------------------------------

type xrefItem struct {
	num int
	gen int
	off int64
}

type objWriter struct {
	f     *os.File
	next  int
	items []xrefItem
}

func newObjWriter(f *os.File, doc *pdfDoc) (*objWriter, error) {
	size, ok := intOf(doc.trailer.get("Size"))
	if !ok || size < 1 {
		return nil, fmt.Errorf("trailer is missing /Size")
	}
	maxObj := 0
	for n := range doc.xref {
		if n > maxObj {
			maxObj = n
		}
	}
	if size <= maxObj {
		size = maxObj + 1
	}
	return &objWriter{f: f, next: size}, nil
}

func (w *objWriter) alloc() int {
	n := w.next
	w.next++
	return n
}

func (w *objWriter) writeObj(num, gen int, v pdfValue) error {
	off, err := w.f.Seek(0, io.SeekCurrent)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w.f, "%d %d obj\n", num, gen); err != nil {
		return err
	}
	if err := writePDF(w.f, v); err != nil {
		return err
	}
	if _, err := io.WriteString(w.f, "\nendobj\n"); err != nil {
		return err
	}
	w.items = append(w.items, xrefItem{num: num, gen: gen, off: off})
	return nil
}

func (w *objWriter) writeStream(num, gen int, dict *pdfDict, data []byte) error {
	d := dict.clone()
	d.set("Length", pdfInt(len(data)))
	return w.writeObj(num, gen, &pdfStream{dict: d, data: data})
}

func (w *objWriter) finish(doc *pdfDoc) error {
	if doc.xrefStream {
		return w.finishStream(doc)
	}
	return w.finishClassic(doc)
}

func (w *objWriter) sorted() []xrefItem {
	items := append([]xrefItem(nil), w.items...)
	sort.Slice(items, func(i, j int) bool { return items[i].num < items[j].num })
	return items
}

func (w *objWriter) trailerDict(doc *pdfDoc, size int, prev int64) *pdfDict {
	d := &pdfDict{}
	d.set("Size", pdfInt(int64(size)))
	d.set("Root", doc.trailer.get("Root"))
	if info := doc.trailer.get("Info"); info != nil {
		d.set("Info", info)
	}
	if id := doc.trailer.get("ID"); id != nil {
		d.set("ID", id)
	}
	d.set("Prev", pdfInt(prev))
	return d
}

func (w *objWriter) finishClassic(doc *pdfDoc) error {
	items := w.sorted()
	if len(items) == 0 {
		return fmt.Errorf("no objects to update")
	}
	off, err := w.f.Seek(0, io.SeekCurrent)
	if err != nil {
		return err
	}
	if _, err := io.WriteString(w.f, "xref\n"); err != nil {
		return err
	}
	for _, run := range itemRuns(items) {
		if _, err := fmt.Fprintf(w.f, "%d %d\n", run[0].num, len(run)); err != nil {
			return err
		}
		for _, it := range run {
			if _, err := fmt.Fprintf(w.f, "%010d %05d n \n", it.off, it.gen); err != nil {
				return err
			}
		}
	}
	size := items[len(items)-1].num + 1
	if _, err := io.WriteString(w.f, "trailer\n"); err != nil {
		return err
	}
	if err := writePDF(w.f, w.trailerDict(doc, size, doc.startxref)); err != nil {
		return err
	}
	_, err = fmt.Fprintf(w.f, "\nstartxref\n%d\n%%%%EOF\n", off)
	return err
}

func (w *objWriter) finishStream(doc *pdfDoc) error {
	num := w.alloc()
	off, err := w.f.Seek(0, io.SeekCurrent)
	if err != nil {
		return err
	}
	w.items = append(w.items, xrefItem{num: num, gen: 0, off: off})
	items := w.sorted()
	maxOff := off
	for _, it := range items {
		if it.off > maxOff {
			maxOff = it.off
		}
	}
	w1 := byteWidth(maxOff)
	raw := make([]byte, 0, len(items)*(1+w1+2))
	for _, it := range items {
		raw = appendUint(raw, 1, 1)
		raw = appendUint(raw, uint64(it.off), w1)
		raw = appendUint(raw, uint64(it.gen), 2)
	}
	size := items[len(items)-1].num + 1
	d := w.trailerDict(doc, size, doc.startxref)
	d.set("Type", pdfName("XRef"))
	d.set("W", &pdfArray{items: []pdfValue{pdfInt(1), pdfInt(int64(w1)), pdfInt(2)}})
	d.set("Index", indexPairs(items))
	d.set("Length", pdfInt(int64(len(raw))))
	if _, err := fmt.Fprintf(w.f, "%d 0 obj\n", num); err != nil {
		return err
	}
	if err := writePDF(w.f, &pdfStream{dict: d, data: raw}); err != nil {
		return err
	}
	if _, err := io.WriteString(w.f, "\nendobj\n"); err != nil {
		return err
	}
	_, err = fmt.Fprintf(w.f, "startxref\n%d\n%%%%EOF\n", off)
	return err
}

func itemRuns(items []xrefItem) [][]xrefItem {
	var runs [][]xrefItem
	for _, it := range items {
		if len(runs) == 0 || it.num != runs[len(runs)-1][len(runs[len(runs)-1])-1].num+1 {
			runs = append(runs, []xrefItem{it})
			continue
		}
		runs[len(runs)-1] = append(runs[len(runs)-1], it)
	}
	return runs
}

func indexPairs(items []xrefItem) *pdfArray {
	a := &pdfArray{}
	for _, run := range itemRuns(items) {
		a.items = append(a.items, pdfInt(int64(run[0].num)), pdfInt(int64(len(run))))
	}
	return a
}

func byteWidth(max int64) int {
	if max < 0 {
		max = 0
	}
	w := 1
	for w < 8 && max >= int64(1)<<(8*uint(w)) {
		w++
	}
	return w
}

func appendUint(b []byte, v uint64, n int) []byte {
	for i := n - 1; i >= 0; i-- {
		b = append(b, byte(v>>uint(8*i)))
	}
	return b
}

// --- scanner ---------------------------------------------------------------

type scanner struct {
	r    io.ReadSeeker
	buf  []byte
	i    int
	base int64
}

func newScanner(r io.ReadSeeker) *scanner { return &scanner{r: r} }

func (s *scanner) pos() int64 { return s.base + int64(s.i) }

func (s *scanner) seek(off int64) error {
	if off >= s.base && off <= s.base+int64(len(s.buf)) {
		s.i = int(off - s.base)
		return nil
	}
	if _, err := s.r.Seek(off, io.SeekStart); err != nil {
		return err
	}
	s.base = off
	s.buf = s.buf[:0]
	s.i = 0
	return nil
}

func (s *scanner) fill() error {
	if s.i < len(s.buf) {
		return nil
	}
	if len(s.buf) > 8<<20 {
		return fmt.Errorf("pdf object exceeds 8MB at %d", s.pos())
	}
	if s.i > 0 && s.i == len(s.buf) {
		s.base += int64(s.i)
		s.buf = s.buf[:0]
		s.i = 0
	}
	tmp := make([]byte, 32*1024)
	n, err := s.r.Read(tmp)
	if n > 0 {
		s.buf = append(s.buf, tmp[:n]...)
		return nil
	}
	if err != nil {
		return err
	}
	return io.EOF
}

func (s *scanner) peekByte() (byte, error) {
	if err := s.fill(); err != nil {
		return 0, err
	}
	return s.buf[s.i], nil
}

func (s *scanner) readByte() (byte, error) {
	c, err := s.peekByte()
	if err != nil {
		return 0, err
	}
	s.i++
	return c, nil
}

func (s *scanner) readExact(off int64, n int) ([]byte, error) {
	if n < 0 || n > 32<<20 {
		return nil, fmt.Errorf("stream length %d is out of range", n)
	}
	buf := make([]byte, n)
	if n == 0 {
		return buf, s.seek(off)
	}
	if _, err := s.r.Seek(off, io.SeekStart); err != nil {
		return nil, err
	}
	if _, err := io.ReadFull(s.r, buf); err != nil {
		return nil, err
	}
	end := off + int64(n)
	s.base = end
	s.buf = s.buf[:0]
	s.i = 0
	return buf, nil
}

func isWS(c byte) bool {
	return c == 0 || c == '\t' || c == '\n' || c == '\f' || c == '\r' || c == ' '
}

func isDelim(c byte) bool {
	switch c {
	case '(', ')', '<', '>', '[', ']', '{', '}', '/', '%':
		return true
	default:
		return false
	}
}

func (s *scanner) skipWS() error {
	for {
		c, err := s.peekByte()
		if err != nil {
			return err
		}
		if c == '%' {
			for {
				d, err := s.readByte()
				if err != nil {
					return err
				}
				if d == '\n' || d == '\r' {
					break
				}
			}
			continue
		}
		if !isWS(c) {
			return nil
		}
		s.readByte()
	}
}

func (s *scanner) peekKeyword(kw string) bool {
	mark := s.pos()
	ok := false
	if err := s.skipWS(); err == nil {
		tok, err := s.readToken()
		ok = err == nil && tok == kw
	}
	s.seek(mark)
	return ok
}

func (s *scanner) expectKeyword(kw string) error {
	if err := s.skipWS(); err != nil {
		return err
	}
	tok, err := s.readToken()
	if err != nil {
		return err
	}
	if tok != kw {
		return fmt.Errorf("expected %s, got %s at %d", kw, tok, s.pos())
	}
	return nil
}

func (s *scanner) readToken() (string, error) {
	var b []byte
	for {
		c, err := s.peekByte()
		if err != nil {
			break
		}
		if isWS(c) || isDelim(c) {
			break
		}
		s.readByte()
		b = append(b, c)
	}
	if len(b) == 0 {
		return "", fmt.Errorf("expected a token at %d", s.pos())
	}
	return string(b), nil
}

func (s *scanner) readInt() (int64, error) {
	v, err := s.readNumber()
	if err != nil {
		return 0, err
	}
	n, ok := v.(pdfInt)
	if !ok {
		return 0, fmt.Errorf("expected an integer at %d", s.pos())
	}
	return int64(n), nil
}

func (s *scanner) readNumber() (pdfValue, error) {
	if err := s.skipWS(); err != nil {
		return nil, err
	}
	var b []byte
	c, err := s.peekByte()
	if err != nil {
		return nil, err
	}
	if c == '+' || c == '-' {
		s.readByte()
		b = append(b, c)
	}
	sawDot, sawDigit := false, false
	for {
		c, err = s.peekByte()
		if err != nil {
			break
		}
		switch {
		case c >= '0' && c <= '9':
			sawDigit = true
			s.readByte()
			b = append(b, c)
		case c == '.' && !sawDot:
			sawDot = true
			s.readByte()
			b = append(b, c)
		default:
			goto exp
		}
	}
exp:
	c, err = s.peekByte()
	if err == nil && (c == 'e' || c == 'E') {
		sawDot = true
		s.readByte()
		b = append(b, c)
		c, err = s.peekByte()
		if err == nil && (c == '+' || c == '-') {
			s.readByte()
			b = append(b, c)
		}
		for {
			c, err = s.peekByte()
			if err != nil || c < '0' || c > '9' {
				break
			}
			sawDigit = true
			s.readByte()
			b = append(b, c)
		}
	}
	if !sawDigit {
		return nil, fmt.Errorf("bad number %q at %d", b, s.pos())
	}
	if sawDot {
		f, err := strconv.ParseFloat(string(b), 64)
		return pdfReal(f), err
	}
	n, err := strconv.ParseInt(string(b), 10, 64)
	return pdfInt(n), err
}

func (s *scanner) parseValue() (pdfValue, error) {
	if err := s.skipWS(); err != nil {
		return nil, err
	}
	c, err := s.peekByte()
	if err != nil {
		return nil, err
	}
	switch c {
	case '/':
		return s.parseName()
	case '(':
		return s.parseLiteral()
	case '<':
		n, err := s.secondByte()
		if err != nil {
			return nil, err
		}
		if n == '<' {
			return s.parseDict()
		}
		return s.parseHex()
	case '[':
		return s.parseArray()
	case 't', 'f', 'n':
		tok, err := s.readToken()
		if err != nil {
			return nil, err
		}
		switch tok {
		case "true":
			return pdfBool(true), nil
		case "false":
			return pdfBool(false), nil
		case "null":
			return pdfNull{}, nil
		default:
			return nil, fmt.Errorf("unexpected keyword %s at %d", tok, s.pos())
		}
	default:
		if c == '+' || c == '-' || c == '.' || (c >= '0' && c <= '9') {
			return s.parseNumberOrRef()
		}
		return nil, fmt.Errorf("unexpected byte %#x at %d", c, s.pos())
	}
}

func (s *scanner) secondByte() (byte, error) {
	if err := s.fill(); err != nil {
		return 0, err
	}
	if s.i+1 < len(s.buf) {
		return s.buf[s.i+1], nil
	}
	// One more byte may still be in the file.
	mark := s.pos()
	s.readByte()
	c, err := s.peekByte()
	s.seek(mark)
	return c, err
}

func (s *scanner) parseNumberOrRef() (pdfValue, error) {
	n, err := s.readNumber()
	if err != nil {
		return nil, err
	}
	iv, ok := n.(pdfInt)
	if !ok {
		return n, nil
	}
	mark := s.pos()
	if err := s.skipWS(); err != nil {
		s.seek(mark)
		return n, nil
	}
	c, err := s.peekByte()
	if err != nil || (c != '+' && c != '-' && (c < '0' || c > '9')) {
		s.seek(mark)
		return n, nil
	}
	gen, err := s.readNumber()
	gv, gok := gen.(pdfInt)
	if err != nil || !gok {
		s.seek(mark)
		return n, nil
	}
	if err := s.skipWS(); err != nil {
		s.seek(mark)
		return n, nil
	}
	tokMark := s.pos()
	tok, err := s.readToken()
	if err == nil && tok == "R" && iv > 0 && gv >= 0 {
		return pdfRef{num: int(iv), gen: int(gv)}, nil
	}
	s.seek(tokMark)
	s.seek(mark)
	return n, nil
}

func (s *scanner) parseName() (pdfName, error) {
	if c, err := s.readByte(); err != nil || c != '/' {
		return "", fmt.Errorf("expected a name at %d", s.pos())
	}
	var b []byte
	for {
		c, err := s.peekByte()
		if err != nil {
			break
		}
		if isWS(c) || isDelim(c) {
			break
		}
		s.readByte()
		if c == '#' {
			h1, err1 := s.readByte()
			h2, err2 := s.readByte()
			if err1 != nil || err2 != nil {
				return "", fmt.Errorf("truncated name escape")
			}
			n, err := strconv.ParseUint(string([]byte{h1, h2}), 16, 8)
			if err != nil {
				return "", fmt.Errorf("bad name escape")
			}
			b = append(b, byte(n))
			continue
		}
		b = append(b, c)
	}
	return pdfName(b), nil
}

func (s *scanner) parseArray() (*pdfArray, error) {
	if _, err := s.readByte(); err != nil {
		return nil, err
	}
	a := &pdfArray{}
	for {
		if err := s.skipWS(); err != nil {
			return nil, err
		}
		c, err := s.peekByte()
		if err != nil {
			return nil, err
		}
		if c == ']' {
			s.readByte()
			return a, nil
		}
		if len(a.items) > 100000 {
			return nil, fmt.Errorf("array too large")
		}
		at := s.pos()
		v, err := s.parseValue()
		if err != nil {
			return nil, err
		}
		if s.pos() == at {
			return nil, fmt.Errorf("parser stuck at %d", at)
		}
		a.items = append(a.items, v)
	}
}

func (s *scanner) parseDict() (*pdfDict, error) {
	c1, err1 := s.readByte()
	c2, err2 := s.readByte()
	if err1 != nil || err2 != nil || c1 != '<' || c2 != '<' {
		return nil, fmt.Errorf("expected a dictionary at %d", s.pos())
	}
	d := &pdfDict{}
	for {
		if err := s.skipWS(); err != nil {
			return nil, err
		}
		c, err := s.peekByte()
		if err != nil {
			return nil, err
		}
		if c == '>' {
			n, err := s.secondByte()
			if err != nil || n != '>' {
				return nil, fmt.Errorf("truncated dictionary at %d", s.pos())
			}
			s.readByte()
			s.readByte()
			return d, nil
		}
		if len(d.keys) > 100000 {
			return nil, fmt.Errorf("dictionary too large")
		}
		name, err := s.parseName()
		if err != nil {
			return nil, err
		}
		at := s.pos()
		val, err := s.parseValue()
		if err != nil {
			return nil, err
		}
		if s.pos() == at {
			return nil, fmt.Errorf("parser stuck at %d", at)
		}
		d.set(string(name), val)
	}
}

func (s *scanner) parseLiteral() (pdfString, error) {
	if _, err := s.readByte(); err != nil {
		return pdfString{}, err
	}
	var out []byte
	depth := 1
	for depth > 0 {
		c, err := s.readByte()
		if err != nil {
			return pdfString{}, err
		}
		if c == '\\' {
			e, err := s.readByte()
			if err != nil {
				return pdfString{}, err
			}
			switch e {
			case 'n':
				out = append(out, '\n')
			case 'r':
				out = append(out, '\r')
			case 't':
				out = append(out, '\t')
			case 'b':
				out = append(out, '\b')
			case 'f':
				out = append(out, '\f')
			case '(', ')', '\\':
				out = append(out, e)
			case '\n':
			case '\r':
				if n, err := s.peekByte(); err == nil && n == '\n' {
					s.readByte()
				}
			default:
				if e >= '0' && e <= '7' {
					oct := []byte{e}
					for len(oct) < 3 {
						n, err := s.peekByte()
						if err != nil || n < '0' || n > '7' {
							break
						}
						s.readByte()
						oct = append(oct, n)
					}
					n, _ := strconv.ParseUint(string(oct), 8, 8)
					out = append(out, byte(n))
				} else {
					out = append(out, e)
				}
			}
			continue
		}
		if c == '(' {
			depth++
			out = append(out, c)
			continue
		}
		if c == ')' {
			depth--
			if depth == 0 {
				break
			}
			out = append(out, c)
			continue
		}
		out = append(out, c)
	}
	return pdfString{b: out}, nil
}

func (s *scanner) parseHex() (pdfString, error) {
	if _, err := s.readByte(); err != nil {
		return pdfString{}, err
	}
	var digits []byte
	for {
		c, err := s.readByte()
		if err != nil {
			return pdfString{}, err
		}
		if c == '>' {
			break
		}
		if isWS(c) {
			continue
		}
		digits = append(digits, c)
	}
	if len(digits)%2 == 1 {
		digits = append(digits, '0')
	}
	out := make([]byte, len(digits)/2)
	for i := 0; i < len(out); i++ {
		n, err := strconv.ParseUint(string(digits[i*2:i*2+2]), 16, 8)
		if err != nil {
			return pdfString{}, fmt.Errorf("bad hex string")
		}
		out[i] = byte(n)
	}
	return pdfString{b: out}, nil
}
