# hand-playground

Webcam hand tracking in the browser: your hands move, stretch and throw away glass panes that float over the camera
image. It is a static web app (one page, Chrome on a laptop or an Android phone, portrait and landscape) served by
the homie-pipeline `app-template` Go service. Tracking runs in the browser tab with MediaPipe: the camera picture
never leaves the device, nothing is loaded from another site at run time, and the server stores nothing.

Tailnet only: `https://hand-playground.<tailnet>.ts.net` (previews: `https://pr-<n>-hand-playground.<tailnet>.ts.net`).
Browsers hand out the camera only on `https://` or `localhost`; the tailnet address is HTTPS, so the camera works on
a phone. Add `?sim=1` to run without a camera: scripted hands replay the three gestures.

## Gestures

| Gesture | What it does |
|---|---|
| Pinch (thumb and index together) on a pane | grab it; move your hand to drag; open the fingers to drop |
| Pinch the same pane with both hands, pull apart or push together | resize it |
| Carry a pane onto the trash (bottom right) and open the fingers | delete it |

A finger on a touch screen, or the mouse with the button held, counts as a pinch at that point, so the same three
actions work without the camera (two fingers to resize).

| Button | Key | |
|---|---|---|
| Pane | `N` | add a pane |
| Overlay | `H` | show or hide the hand points and the debug read-outs |
| Tune | `T` | open the tuning panel (pinch threshold, release gap, smoothing; saved in the browser) |
| Reset | `R` | put the three starting panes back |

The read-out at the top shows `track N fps · M ms`. Under about 15 fps the pinch feels laggy: hide the overlay, close
other tabs, or add `?delegate=cpu` to compare the CPU path with the default GPU one.

## Files

| Path | What |
|---|---|
| `web/index.html`, `web/style.css`, `web/app.js` | the page: camera, drawing, panes, buttons, tuning. Every colour is a custom property in the first block of `style.css` |
| `web/gestures.js` | hand identity, smoothing, pinch with hysteresis, pane drag / resize / delete (no DOM) |
| `web/sim.js`, `web/layout.js` | scripted hands for `?sim=1`; starting pane positions per screen shape |
| `web/vendor/` | **not committed.** The `Dockerfile` downloads MediaPipe Tasks Vision 1.4.0 (Apache-2.0: the module, its WebAssembly runtime, licence and notice) from npm and the MediaPipe hand landmarker model (float16, version 1), each pinned by SHA-256, and they are embedded with the rest of `web/` |
| `web.go`, `web_test.go` | serves `/`, `/<file>` and `/vendor/<path>` from the embedded files: `.wasm` as `application/wasm`, a fixed list of file types, every file revalidated by a content hash (a release that does not change the 15 MB runtime or the 8 MB model does not download them again) |
| `main.go` | `GET /healthz`, `GET /version` (**keep `/version`**: the pipeline reads it to announce "deployed") |
| `telemetry.go`, `browser.go` | OpenTelemetry server spans + metrics to the in-cluster collector; browser monitoring stays off unless a `newrelic-browser` ConfigMap is added |
| `test/gestures.test.mjs` | gesture logic with synthetic hands: `node --test test/` (not run by CI) |
| `Dockerfile`, `deploy/` | arm64 image (distroless, non-root); kustomize base, Argo CD sets namespace, image tag and hostname |
| `CLAUDE.md`, `.github/` | pipeline rules and workflows, unchanged from `app-template` apart from the "This app" section |

## Run locally

    mkdir -p web/vendor/tasks-vision && cd web/vendor
    curl -sL https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-1.4.0.tgz | tar -xz -C tasks-vision \
      --strip-components=1 package/vision_bundle.mjs package/wasm/vision_wasm_internal.js package/wasm/vision_wasm_internal.wasm
    curl -sLO https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task
    cd ../.. && go run .        # http://localhost:8080

## Checks

`gofmt -l .`, `go vet ./...`, `go test ./...` (CI runs them, then builds the image). `go test` checks the page, the
files it loads, the served content types and that the Dockerfile provides every vendor file the scripts name.
`node --test test/` checks the gesture logic. Behaviour with a real camera and real hands can only be checked by a
person in front of one.
