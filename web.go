// Hand Playground is a static web app: the page, its scripts and the third-party browser code under web/vendor
// (put there by the Dockerfile) are embedded in the binary and served from the same origin, so the MediaPipe module,
// its WebAssembly runtime and the hand model load without any cross-origin setup. Nothing is stored on the server
// and the camera image never reaches it: tracking runs in the browser tab.
package main

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"io"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"sync"
)

//go:embed web
var embedded embed.FS

func siteFS() fs.FS {
	site, err := fs.Sub(embedded, "web")
	if err != nil {
		panic(err)
	}
	return site
}

// contentTypes lists every kind of file the app serves. Anything else is refused, and nothing is left to sniffing:
// WebAssembly streaming compilation needs application/wasm, and module scripts need a JavaScript type.
var contentTypes = map[string]string{
	".js":   "text/javascript; charset=utf-8",
	".mjs":  "text/javascript; charset=utf-8",
	".css":  "text/css; charset=utf-8",
	".wasm": "application/wasm",
	".task": "application/octet-stream", // the MediaPipe hand model
	".txt":  "text/plain; charset=utf-8",
}

// etags remembers one content hash per served file. Files are revalidated on every load (no-cache) and answered
// with 304 while their bytes are unchanged, so a release that does not touch the 15 MB runtime or the 8 MB model
// does not make a phone download them again.
type etags struct {
	site fs.FS
	mu   sync.Mutex
	tags map[string]string
}

func (e *etags) of(name string) (string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if tag, ok := e.tags[name]; ok {
		return tag, nil
	}
	f, err := e.site.Open(name)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	tag := `"` + hex.EncodeToString(h.Sum(nil))[:32] + `"`
	e.tags[name] = tag
	return tag, nil
}

// registerStatic serves the page at /, the files directly next to it (/app.js, /style.css, ...) and the files under
// /vendor/. GET and HEAD only; no directory listings, no dot files, no file type outside contentTypes.
func registerStatic(mux *http.ServeMux, site fs.FS) {
	tags := &etags{site: site, tags: map[string]string{}}
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		page, err := fs.ReadFile(site, "index.html")
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		servePage(w, page)
	})
	serve := func(w http.ResponseWriter, r *http.Request, name string) {
		ctype, known := contentTypes[path.Ext(name)]
		if !known || !fs.ValidPath(name) || hasDotSegment(name) {
			http.NotFound(w, r)
			return
		}
		if info, err := fs.Stat(site, name); err != nil || info.IsDir() {
			http.NotFound(w, r)
			return
		}
		tag, err := tags.of(name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", ctype)
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("ETag", tag)
		http.ServeFileFS(w, r, site, name)
	}
	mux.HandleFunc("GET /{file}", func(w http.ResponseWriter, r *http.Request) {
		serve(w, r, r.PathValue("file"))
	})
	mux.HandleFunc("GET /vendor/{rest...}", func(w http.ResponseWriter, r *http.Request) {
		serve(w, r, "vendor/"+r.PathValue("rest"))
	})
}

func hasDotSegment(name string) bool {
	for _, seg := range strings.Split(name, "/") {
		if strings.HasPrefix(seg, ".") {
			return true
		}
	}
	return false
}
