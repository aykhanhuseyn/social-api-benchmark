# syntax=docker/dockerfile:1
# Base images are pinned by digest (tag kept for humans) for reproducible builds.
FROM golang:1.25-alpine@sha256:1ae0735f00daffa3aaf1363a5184c0d2dc55c78e3db4ec70241cdac97bf84b59 AS build
WORKDIR /src
ENV CGO_ENABLED=0 GOOS=linux GOFLAGS=-trimpath
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download && go mod verify
COPY cmd ./cmd
COPY internal ./internal
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go build -ldflags="-s -w" -o /out/server ./cmd/server

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /out/server /server
# GOMAXPROCS: Go 1.25 reads the cgroup CPU limit (2). Memory: soft limit below
# the 1 GiB container limit, with a relaxed GOGC so GC runs less often.
ENV GOMEMLIMIT=850MiB GOGC=200
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/server"]
