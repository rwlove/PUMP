// Package gzipmw compresses gin responses for clients that accept gzip.
//
// Mount it per route, on responses that are written in full (rendered pages,
// JSON lists). Never on a streaming endpoint (SSE): buffering through a
// compressor holds events back.
package gzipmw

import (
	"compress/gzip"
	"strings"

	"github.com/gin-gonic/gin"
)

// Handler gzips the response body when the request's Accept-Encoding allows it.
func Handler(c *gin.Context) {
	if !strings.Contains(c.GetHeader("Accept-Encoding"), "gzip") {
		c.Next()
		return
	}
	h := c.Writer.Header()
	h.Set("Content-Encoding", "gzip")
	h.Add("Vary", "Accept-Encoding")
	zw := gzip.NewWriter(c.Writer)
	c.Writer = &writer{ResponseWriter: c.Writer, zw: zw}
	defer func() { _ = zw.Close() }()
	c.Next()
}

// writer routes a gin response body through a gzip.Writer.
type writer struct {
	gin.ResponseWriter
	zw *gzip.Writer
}

func (g *writer) Write(b []byte) (int, error) {
	g.Header().Del("Content-Length")
	return g.zw.Write(b)
}

func (g *writer) WriteString(s string) (int, error) { return g.Write([]byte(s)) }

func (g *writer) WriteHeader(code int) {
	g.Header().Del("Content-Length")
	g.ResponseWriter.WriteHeader(code)
}
