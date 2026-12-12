# Multi-arch (linux/arm64 required). Built natively on ubuntu-24.04-arm in CI.
FROM golang:1.26.9-alpine@sha256:3082400e369fa24d5fc60bca20edab3f6d604e0c5a690ec66b295eff4dd87ade AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
# Third-party browser code, pinned by checksum (BuildKit refuses a mismatch) and embedded with web/ by go:embed:
# MediaPipe Tasks Vision 1.4.0 (Apache-2.0; the hand-tracking module and its WebAssembly runtime, npm
# @mediapipe/tasks-vision@1.4.0) and the MediaPipe hand landmarker model (float16, version 1).
ADD --checksum=sha256:90c7f13f997d961821da79409f9bfa4c943641e5786d2142da26970a74adfae1 \
    https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-1.4.0.tgz /dl/tasks-vision.tgz
ADD --checksum=sha256:fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1 \
    https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task /dl/hand_landmarker.task
COPY . .
RUN mkdir -p web/vendor/tasks-vision/wasm \
 && tar -xzf /dl/tasks-vision.tgz -O package/vision_bundle.mjs > web/vendor/tasks-vision/vision_bundle.mjs \
 && tar -xzf /dl/tasks-vision.tgz -O package/wasm/vision_wasm_internal.js > web/vendor/tasks-vision/wasm/vision_wasm_internal.js \
 && tar -xzf /dl/tasks-vision.tgz -O package/wasm/vision_wasm_internal.wasm > web/vendor/tasks-vision/wasm/vision_wasm_internal.wasm \
 && tar -xzf /dl/tasks-vision.tgz -O package/LICENSE > web/vendor/tasks-vision/LICENSE.txt \
 && tar -xzf /dl/tasks-vision.tgz -O package/NOTICE > web/vendor/tasks-vision/NOTICE.txt \
 && cp /dl/hand_landmarker.task web/vendor/hand_landmarker.task \
 && printf '%s  %s\n' \
      17897aaa970254b67480e15e574a07eefff881b837e64e686e0b09ccd1db80e6 web/vendor/tasks-vision/vision_bundle.mjs \
      6923fb81cd329cc178bf6431810b075a5318ed82d4727ed0c14b99b4657159bb web/vendor/tasks-vision/wasm/vision_wasm_internal.js \
      f576c8eb51efd419e700b13c5802cfb9df1d150e1ada442a73eb1194bb2683e3 web/vendor/tasks-vision/wasm/vision_wasm_internal.wasm \
      fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1 web/vendor/hand_landmarker.task \
    | sha256sum -c - \
 && test -s web/vendor/tasks-vision/LICENSE.txt -a -s web/vendor/tasks-vision/NOTICE.txt
ARG VERSION=dev
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/app .

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /out/app /app
# 65532 is the distroless nonroot UID/GID; numeric so the kubelet can verify runAsNonRoot
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/app"]
