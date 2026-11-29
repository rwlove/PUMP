package web

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"regexp"
	"strings"
	"sync"

	"github.com/gin-gonic/gin"
	"github.com/rwlove/PUMP/internal/gzipmw"
)

// Static assets (/fs/...) are served from the embedded public/ tree. The
// embedded FS carries no modification times, so a plain http.FileServer sends
// no validators and every page view re-downloaded ~900 KB of CSS/JS/fonts.
//
// assetHandler adds the two things that matter:
//   - a content-hash ETag with Cache-Control: no-cache, so the browser always
//     revalidates (a deploy is picked up on the next load) but an unchanged
//     file costs a 304 with no body;
//   - gzip for text types when the client accepts it.
//
// Files are hashed and compressed once, on first request, and kept in memory;
// the embedded tree is a few MB and immutable for the life of the process.

type assetEntry struct {
	body  []byte
	gz    []byte // nil when not worth compressing
	etag  string
	ctype string
}

var (
	assetMu    sync.Mutex
	assetCache = map[string]*assetEntry{}
)

// compressible reports whether a content type is text that gzip shrinks.
func compressible(ctype string) bool {
	return strings.HasPrefix(ctype, "text/") ||
		strings.Contains(ctype, "javascript") ||
		strings.Contains(ctype, "json") ||
		strings.Contains(ctype, "svg")
}

func loadAsset(name string) (*assetEntry, error) {
	assetMu.Lock()
	defer assetMu.Unlock()
	if e, ok := assetCache[name]; ok {
		return e, nil
	}
	body, err := fs.ReadFile(pubFS, name)
	if err != nil {
		return nil, err
	}
	if path.Ext(name) == ".css" {
		body = hashCSSURLs(name, body)
	}
	sum := sha256.Sum256(body)
	e := &assetEntry{
		body:  body,
		etag:  `"` + hex.EncodeToString(sum[:8]) + `"`,
		ctype: mime.TypeByExtension(path.Ext(name)),
	}
	if e.ctype == "" {
		e.ctype = http.DetectContentType(body)
	}
	if compressible(e.ctype) && len(body) > 1024 {
		var buf bytes.Buffer
		zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
		_, _ = zw.Write(body)
		_ = zw.Close()
		if buf.Len() < len(body) {
			e.gz = buf.Bytes()
		}
	}
	assetCache[name] = e
	return e, nil
}

// assetHandler serves GET/HEAD /fs/*path from the embedded public tree.
func assetHandler(c *gin.Context) {
	name := strings.TrimPrefix(path.Clean("/"+c.Param("path")), "/")
	if name == "" || !fs.ValidPath(name) {
		c.Status(http.StatusNotFound)
		return
	}
	e, err := loadAsset(name)
	if err != nil {
		c.Status(http.StatusNotFound)
		return
	}
	h := c.Writer.Header()
	h.Set("ETag", e.etag)
	// A URL carrying the file's own hash (?v=, from the asset template func)
	// can never change content, so the browser may keep it for a year without
	// asking. Any other URL revalidates on every use.
	if v := c.Query("v"); v != "" && `"`+v+`"` == e.etag {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	h.Set("Content-Type", e.ctype)
	if e.gz != nil {
		h.Add("Vary", "Accept-Encoding")
	}
	if match := c.GetHeader("If-None-Match"); match != "" && strings.Contains(match, e.etag) {
		c.Status(http.StatusNotModified)
		return
	}
	body := e.body
	if e.gz != nil && strings.Contains(c.GetHeader("Accept-Encoding"), "gzip") {
		h.Set("Content-Encoding", "gzip")
		body = e.gz
	}
	c.Data(http.StatusOK, e.ctype, body)
}

// gzipPage compresses a rendered HTML page when the client accepts gzip. The
// pages inline their data (the workout and stats pages carry 200-400 KB of
// JSON), which gzip shrinks roughly tenfold. Mounted per page route only.
var gzipPage = gzipmw.Handler

// assetURL returns the /fs/ URL for an embedded public file with its content
// hash as ?v=, so pages reference a URL that changes whenever the file does
// and assetHandler can serve it as immutable. An unknown file falls back to
// the bare URL (it will 404 the same way it always did).
func assetURL(name string) string {
	name = strings.TrimPrefix(name, "/")
	e, err := loadAsset("public/" + name)
	if err != nil {
		return "/fs/public/" + name
	}
	return "/fs/public/" + name + "?v=" + strings.Trim(e.etag, `"`)
}

// cssURL matches url(...) references in a stylesheet, quoted or not.
var cssURL = regexp.MustCompile(`url\(\s*(['"]?)([^'")]+?)(['"]?)\s*\)`)

// hashCSSURLs rewrites a stylesheet's relative url() references (fonts,
// images) to carry the referenced file's content hash as ?v=, replacing any
// query already there. Pages link stylesheets by hashed URL, but the fonts
// those stylesheets pull in were plain URLs and revalidated on every
// navigation; hashed, they are served immutable like everything else.
// Absolute, external and data: URLs are left alone, as is any reference
// that doesn't resolve to an embedded file.
func hashCSSURLs(name string, body []byte) []byte {
	dir := path.Dir(name)
	return cssURL.ReplaceAllFunc(body, func(m []byte) []byte {
		g := cssURL.FindSubmatch(m)
		quote, ref := string(g[1]), string(g[2])
		if strings.HasPrefix(ref, "data:") || strings.HasPrefix(ref, "/") ||
			strings.Contains(ref, "://") || strings.HasPrefix(ref, "#") {
			return m
		}
		file, frag := ref, ""
		if i := strings.IndexByte(file, '#'); i >= 0 {
			file, frag = file[:i], file[i:]
		}
		if i := strings.IndexByte(file, '?'); i >= 0 {
			file = file[:i]
		}
		target := path.Clean(path.Join(dir, file))
		if !fs.ValidPath(target) {
			return m
		}
		data, err := fs.ReadFile(pubFS, target)
		if err != nil {
			return m
		}
		sum := sha256.Sum256(data)
		return []byte("url(" + quote + file + "?v=" + hex.EncodeToString(sum[:8]) + frag + quote + ")")
	})
}
