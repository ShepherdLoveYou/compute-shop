package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	cfgFile := flag.String("config", "/opt/codex-egress-shim/config.json", "path to config JSON")
	promptsFile := flag.String("prompts", "/opt/codex-egress-shim/prompts-cache.json", "path to prompt cache JSON")
	flag.Parse()

	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))

	cfg, err := LoadConfig(*cfgFile)
	if err != nil {
		logger.Error("load config failed", "error", err.Error())
		os.Exit(1)
	}
	prompts, err := LoadPromptStore(*promptsFile, cfg.Runtime.DefaultTemplateSlug)
	if err != nil {
		logger.Error("load prompt cache failed", "error", err.Error())
		os.Exit(1)
	}
	srv := NewServer(cfg, prompts)
	srv.cfgPath = *cfgFile

	lnDocker, err := net.Listen("tcp", cfg.ListenDocker)
	if err != nil {
		logger.Error("listen docker failed", "error", err.Error())
		os.Exit(1)
	}
	lnLoopback, err := net.Listen("tcp", cfg.ListenLoopback)
	if err != nil {
		logger.Error("listen loopback failed", "error", err.Error())
		_ = lnDocker.Close()
		os.Exit(1)
	}

	httpServer1 := &http.Server{Handler: srv.Handler(), ReadHeaderTimeout: 15 * time.Second}
	httpServer2 := &http.Server{Handler: srv.Handler(), ReadHeaderTimeout: 15 * time.Second}

	errCh := make(chan error, 2)
	go func() { errCh <- httpServer1.Serve(lnDocker) }()
	go func() { errCh <- httpServer2.Serve(lnLoopback) }()

	_, modelCount, _ := prompts.Info()
	logger.Info("codex-egress-shim listening", "docker_addr", cfg.ListenDocker, "loopback_addr", cfg.ListenLoopback, "prompt_models", modelCount)

	sigCh := make(chan os.Signal, 4)
	signal.Notify(sigCh, syscall.SIGHUP, syscall.SIGINT, syscall.SIGTERM)

	refreshTicker := time.NewTicker(6 * time.Hour)
	defer refreshTicker.Stop()

	go func() {
		for range refreshTicker.C {
			srv.RefreshPromptsAsync()
		}
	}()

	shutdown := false
	for !shutdown {
		select {
		case sig := <-sigCh:
			if sig == syscall.SIGHUP {
				if err := srv.ReloadFlags(); err != nil {
					logger.Warn("SIGHUP reload flags failed", "error", err.Error())
				}
				continue
			}
			shutdown = true
		case err := <-errCh:
			if err != nil && !errors.Is(err, http.ErrServerClosed) {
				logger.Error("http server failed", "error", err.Error())
			}
			shutdown = true
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_ = httpServer1.Shutdown(ctx)
	_ = httpServer2.Shutdown(ctx)
	srv.Close()
	logger.Info("codex-egress-shim stopped")
}
