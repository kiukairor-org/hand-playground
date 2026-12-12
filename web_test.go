package main

import (
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"
)

func fakeSite() fs.FS {
	return fstest.MapFS{
		"index.html":                            {Data: []byte("<!doctype html>\n<html>\n<head>\n<meta charset=\"utf-8\">\n</head></html>")},
		"app.js":                                {Data: []byte("var a = 1;")},
		"style.css":                             {Data: []byte("body{}")},
		"notes.md":                              {Data: []byte("not served")},
		".hidden.js":                            {Data: []byte("var h;")},
		"vendor/hand_landmarker.task":           {Data: []byte("PK\x03\x04model")},
		"vendor/.hidden.js":                     {Data: []byte("var h;")},
		"vendor/tasks-vision/vision_bundle.mjs": {Data: []byte("export {};")},
		"vendor/tasks-vision/LICENSE.txt":       {Data: []byte("Apache License")},
		"vendor/tasks-vision/wasm/vision_wasm_internal.js":   {Data: []byte("var m;")},
		"vendor/tasks-vision/wasm/vision_wasm_internal.wasm": {Data: []byte("\x00asm\x01\x00\x00\x00")},
	}
}

func do(t *testing.T, site fs.FS, method, path string, hdr ...string) *httptest.ResponseRecorder {
	t.Helper()
	mux := http.NewServeMux()
	registerStatic(mux, site)
	req := httptest.NewRequest(method, path, nil)
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func TestStaticContentTypes(t *testing.T) {
	for _, tc := range []struct{ path, ctype string }{
		{"/app.js", "text/javascript; charset=utf-8"},
		{"/app.js?v=abc", "text/javascript; charset=utf-8"}, // the page stamps its own files with ?v=
		{"/style.css", "text/css; charset=utf-8"},
		{"/vendor/tasks-vision/vision_bundle.mjs", "text/javascript; charset=utf-8"},
		{"/vendor/tasks-vision/wasm/vision_wasm_internal.js", "text/javascript; charset=utf-8"},
		{"/vendor/tasks-vision/wasm/vision_wasm_internal.wasm", "application/wasm"},
		{"/vendor/tasks-vision/LICENSE.txt", "text/plain; charset=utf-8"},
		{"/vendor/hand_landmarker.task", "application/octet-stream"}, // a zip inside: must not be sniffed
	} {
		rec := do(t, fakeSite(), http.MethodGet, tc.path)
		if rec.Code != http.StatusOK || rec.Body.Len() == 0 {
			t.Fatalf("%s: got %d, %d bytes", tc.path, rec.Code, rec.Body.Len())
		}
		if got := rec.Header().Get("Content-Type"); got != tc.ctype {
			t.Errorf("%s: content-type %q, want %q", tc.path, got, tc.ctype)
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
			t.Errorf("%s: cache-control %q, want no-cache", tc.path, got)
		}
	}
}

// Files are revalidated on every load and answered with 304 while their bytes are the same, whatever the release.
func TestStaticRevalidation(t *testing.T) {
	const wasm = "/vendor/tasks-vision/wasm/vision_wasm_internal.wasm"
	etag := do(t, fakeSite(), http.MethodGet, wasm).Header().Get("ETag")
	if !regexp.MustCompile(`^"[0-9a-f]{32}"$`).MatchString(etag) {
		t.Fatalf("etag %q", etag)
	}
	old := version
	version = "another-release"
	defer func() { version = old }()
	if rec := do(t, fakeSite(), http.MethodGet, wasm, "If-None-Match", etag); rec.Code != http.StatusNotModified || rec.Body.Len() != 0 {
		t.Fatalf("same bytes: got %d, %d bytes, want 304", rec.Code, rec.Body.Len())
	}
	if rec := do(t, fakeSite(), http.MethodGet, wasm, "If-None-Match", `"older"`); rec.Code != http.StatusOK {
		t.Fatalf("other bytes: got %d, want 200", rec.Code)
	}
	changed := fakeSite().(fstest.MapFS)
	changed[wasm[1:]] = &fstest.MapFile{Data: []byte("\x00asm\x02\x00\x00\x00")}
	if got := do(t, changed, http.MethodGet, wasm).Header().Get("ETag"); got == etag || got == "" {
		t.Fatalf("changed bytes kept the etag %q", got)
	}
	if other := do(t, fakeSite(), http.MethodGet, "/app.js").Header().Get("ETag"); other == etag || other == "" {
		t.Fatalf("two different files share the etag %q", other)
	}
}

func TestStaticRefusals(t *testing.T) {
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/missing.js"},
		{http.MethodGet, "/vendor/missing.wasm"},
		{http.MethodGet, "/index.html"},               // the page lives at /
		{http.MethodGet, "/notes.md"},                 // a file type the app does not serve
		{http.MethodGet, "/.hidden.js"},               // no dot files
		{http.MethodGet, "/vendor/.hidden.js"},        // no dot files
		{http.MethodGet, "/vendor/"},                  // no directory listing
		{http.MethodGet, "/vendor/tasks-vision"},      // no directory listing
		{http.MethodGet, "/vendor/tasks-vision/"},     // no directory listing
		{http.MethodGet, "/vendor/..%2fapp.js"},       // no way out of vendor/
		{http.MethodGet, "/vendor/%2e%2e/app.js"},     // no way out of vendor/
		{http.MethodGet, "/web/app.js"},               // only / and /vendor/ exist
		{http.MethodPost, "/app.js"},                  // read only
		{http.MethodPost, "/"},                        // read only
		{http.MethodPut, "/vendor/tasks-vision/x.js"}, // read only
	} {
		rec := do(t, fakeSite(), tc.method, tc.path)
		if rec.Code < 300 || rec.Code == http.StatusNotModified {
			t.Errorf("%s %s: got %d, want a refusal", tc.method, tc.path, rec.Code)
		}
		if strings.Contains(rec.Body.String(), "var a = 1;") || strings.Contains(rec.Body.String(), "not served") {
			t.Errorf("%s %s: leaked file content with status %d", tc.method, tc.path, rec.Code)
		}
		if loc := rec.Header().Get("Location"); rec.Code/100 == 3 && !strings.HasPrefix(loc, "/") {
			t.Errorf("%s %s: redirect leaves the site: %q", tc.method, tc.path, loc)
		}
	}
}

func TestHeadHasNoBody(t *testing.T) {
	rec := do(t, fakeSite(), http.MethodHead, "/vendor/tasks-vision/wasm/vision_wasm_internal.wasm")
	if rec.Code != http.StatusOK || rec.Body.Len() != 0 || rec.Header().Get("Content-Type") != "application/wasm" {
		t.Fatalf("got %d, %d bytes, %q", rec.Code, rec.Body.Len(), rec.Header().Get("Content-Type"))
	}
}

func TestPageGetsBrowserAgent(t *testing.T) {
	old := browserAgent
	browserAgent = []byte("<script>/*rum*/</script>\n")
	defer func() { browserAgent = old }()
	rec := do(t, fakeSite(), http.MethodGet, "/")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "<meta charset=\"utf-8\">\n<script>/*rum*/</script>") {
		t.Fatalf("got %d %q", rec.Code, rec.Body.String())
	}
}

// The real embedded page: a full HTML document, and every local file it or its scripts load is served.
func TestEmbeddedPage(t *testing.T) {
	rec := httptest.NewRecorder()
	newMux().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	page := rec.Body.String()
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "text/html; charset=utf-8" || rec.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("got %d %q %q", rec.Code, rec.Header().Get("Content-Type"), rec.Header().Get("Cache-Control"))
	}
	if !strings.HasPrefix(page, "<!doctype html>\n") || !strings.Contains(page, "<title>Hand Playground</title>") ||
		!strings.Contains(page, `<meta name="viewport"`) || !strings.Contains(page, `id="cam" playsinline muted`) {
		t.Fatalf("not the Hand Playground document: %.120q", page)
	}
	// The page names its stylesheet and entry script; app.js imports the other modules. All must be served.
	if !strings.Contains(page, `href="style.css?v=`) || !strings.Contains(page, `import('./app.js?v=`) {
		t.Fatal("the page no longer loads style.css and app.js the way this test expects")
	}
	app, err := fs.ReadFile(siteFS(), "app.js")
	if err != nil {
		t.Fatal(err)
	}
	files := []string{"style.css", "app.js"}
	for _, m := range regexp.MustCompile(`import\('\./([a-z]+\.js)'`).FindAllSubmatch(app, -1) {
		files = append(files, string(m[1]))
	}
	if len(files) < 5 {
		t.Fatalf("expected app.js to import its modules, found %v", files)
	}
	for _, f := range files {
		rec := httptest.NewRecorder()
		newMux().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/"+f+"?v=test", nil))
		if rec.Code != http.StatusOK || rec.Body.Len() == 0 {
			t.Errorf("/%s: got %d, %d bytes", f, rec.Code, rec.Body.Len())
		}
	}
}

// web/vendor is filled by the Dockerfile, not committed: every vendor path the page's scripts name must be put
// there by the Dockerfile, or the deployed app would 404 on it.
func TestDockerfileProvidesEveryVendorFile(t *testing.T) {
	dockerfile, err := os.ReadFile("Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	ref := regexp.MustCompile(`\./(vendor/[A-Za-z0-9._/-]+)'`)
	seen := map[string]bool{}
	err = fs.WalkDir(siteFS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || strings.HasPrefix(p, "vendor/") {
			return err
		}
		b, err := fs.ReadFile(siteFS(), p)
		for _, m := range ref.FindAllSubmatch(b, -1) {
			seen[string(m[1])] = true
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	// The scripts name the wasm folder; MediaPipe's FilesetResolver adds these two file names itself.
	if !seen["vendor/tasks-vision/wasm"] {
		t.Fatalf("expected app.js to name the wasm folder, found %v", seen)
	}
	delete(seen, "vendor/tasks-vision/wasm")
	seen["vendor/tasks-vision/wasm/vision_wasm_internal.js"] = true
	seen["vendor/tasks-vision/wasm/vision_wasm_internal.wasm"] = true
	if len(seen) != 4 {
		t.Fatalf("expected the module, the two wasm runtime files and the model, found %v", seen)
	}
	for name := range seen {
		if !strings.Contains(string(dockerfile), "web/"+name) {
			t.Errorf("web/ refers to %s but the Dockerfile does not provide web/%s", name, name)
		}
		if _, known := contentTypes[name[strings.LastIndex(name, "."):]]; !known {
			t.Errorf("%s has a file type the server refuses", name)
		}
	}
}
