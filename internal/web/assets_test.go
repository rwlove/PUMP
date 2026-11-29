package web

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func assetRouter() *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET("/fs/*path", assetHandler)
	r.HEAD("/fs/*path", assetHandler)
	return r
}

func TestAssetHandlerETagRevalidates(t *testing.T) {
	r := assetRouter()
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/fs/public/css/style.css", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	etag := w.Header().Get("ETag")
	if etag == "" {
		t.Fatal("no ETag")
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("Cache-Control = %q, want no-cache", cc)
	}
	if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/css") {
		t.Errorf("Content-Type = %q, want text/css*", ct)
	}

	w = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/fs/public/css/style.css", nil)
	req.Header.Set("If-None-Match", etag)
	r.ServeHTTP(w, req)
	if w.Code != http.StatusNotModified {
		t.Fatalf("revalidation status = %d, want 304", w.Code)
	}
	if w.Body.Len() != 0 {
		t.Errorf("304 carried a %d-byte body", w.Body.Len())
	}
}

func TestAssetHandlerGzip(t *testing.T) {
	r := assetRouter()
	plain := httptest.NewRecorder()
	r.ServeHTTP(plain, httptest.NewRequest(http.MethodGet, "/fs/public/js/index.js", nil))

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/fs/public/js/index.js", nil)
	req.Header.Set("Accept-Encoding", "gzip, deflate, br")
	r.ServeHTTP(w, req)
	if w.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", w.Header().Get("Content-Encoding"))
	}
	zr, err := gzip.NewReader(bytes.NewReader(w.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(zr)
	if !bytes.Equal(got, plain.Body.Bytes()) {
		t.Error("gzip body does not decompress to the plain body")
	}
	if w.Body.Len() >= plain.Body.Len() {
		t.Errorf("gzip %d bytes not smaller than plain %d", w.Body.Len(), plain.Body.Len())
	}
}

func TestAssetHandlerRejectsMissingAndTraversal(t *testing.T) {
	r := assetRouter()
	for _, p := range []string{"/fs/public/nope.css", "/fs/../const-var.go", "/fs/"} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, p, nil))
		if w.Code != http.StatusNotFound {
			t.Errorf("%s: status = %d, want 404", p, w.Code)
		}
	}
}

func TestGzipPageCompressesWhenAccepted(t *testing.T) {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	page := strings.Repeat("<p>workout</p>", 500)
	r.GET("/p", gzipPage, func(c *gin.Context) { c.String(http.StatusOK, page) })

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/p", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	r.ServeHTTP(w, req)
	if w.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", w.Header().Get("Content-Encoding"))
	}
	zr, err := gzip.NewReader(bytes.NewReader(w.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(zr)
	if string(got) != page {
		t.Error("decompressed page differs from the original")
	}

	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/p", nil))
	if w.Header().Get("Content-Encoding") != "" || w.Body.String() != page {
		t.Error("client without gzip got a compressed or altered body")
	}
}

func TestAssetURLIsImmutable(t *testing.T) {
	u := assetURL("css/style.css")
	if !strings.HasPrefix(u, "/fs/public/css/style.css?v=") {
		t.Fatalf("assetURL = %q", u)
	}
	r := assetRouter()
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, u, nil))
	if cc := w.Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") {
		t.Errorf("hashed URL Cache-Control = %q, want immutable", cc)
	}
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/fs/public/css/style.css?v=stale", nil))
	if cc := w.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("stale hash Cache-Control = %q, want no-cache", cc)
	}
}

func TestCSSFontURLsAreHashed(t *testing.T) {
	r := assetRouter()
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/fs/public/vendor/bootstrap-icons/bootstrap-icons.css", nil))
	css := w.Body.String()
	m := regexp.MustCompile(`url\("\./fonts/bootstrap-icons\.woff2\?v=([0-9a-f]{16})"\)`).FindStringSubmatch(css)
	if m == nil {
		t.Fatalf("font url not rewritten with a hash:\n%.400s", css)
	}
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/fs/public/vendor/bootstrap-icons/fonts/bootstrap-icons.woff2?v="+m[1], nil))
	if cc := w.Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") {
		t.Errorf("hashed font Cache-Control = %q, want immutable", cc)
	}
}
