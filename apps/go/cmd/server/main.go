// Command server runs the Go implementation of the social benchmark API.
package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"runtime/debug"
	"syscall"
	"time"

	"socialapi/internal/auth"
	"socialapi/internal/cache"
	"socialapi/internal/config"
	"socialapi/internal/db"
	"socialapi/internal/handlers"
	"socialapi/internal/storage"
)

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC)
	log.SetOutput(os.Stderr)
	if err := run(); err != nil {
		log.Fatalf("fatal: %v", err)
	}
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	startCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()

	pool, err := db.Connect(startCtx, cfg.DatabaseURL, cfg.DBPoolMax)
	if err != nil {
		return err
	}
	defer pool.Close()

	rc, err := cache.New(startCtx, cfg.RedisURL)
	if err != nil {
		return err
	}
	defer rc.Close()

	store, err := storage.New(startCtx, storage.Config{
		Endpoint: cfg.S3Endpoint, AccessKey: cfg.S3AccessKey, SecretKey: cfg.S3SecretKey,
		Bucket: cfg.S3Bucket, Region: cfg.S3Region,
	})
	if err != nil {
		return err
	}

	api := handlers.New(pool, rc, store, auth.New(cfg.JWTSecret))
	srv := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           api.Routes(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}

	ln, err := net.Listen("tcp", srv.Addr)
	if err != nil {
		return err
	}
	errCh := make(chan error, 1)
	go func() { errCh <- srv.Serve(ln) }()
	log.Printf("listening on :%s (GOMAXPROCS=%d, GOMEMLIMIT=%d, pool=%d)",
		cfg.Port, runtime.GOMAXPROCS(0), debug.SetMemoryLimit(-1), cfg.DBPoolMax)

	select {
	case err := <-errCh:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	case <-ctx.Done():
	}

	log.Printf("shutting down")
	shutCtx, cancelShut := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancelShut()
	if err := srv.Shutdown(shutCtx); err != nil {
		log.Printf("shutdown: %v", err)
	}
	return nil
}
