package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type upstreamCred struct {
	Auth      string
	AccountID string
}

type Server struct {
	cfg            *Config
	prompts        *PromptStore
	flags          atomic.Pointer[RuntimeFlags]
	client         *http.Client
	logger         *slog.Logger
	cfgPath        string
	githubLatestURL string
	cred           atomic.Pointer[upstreamCred]
	refreshMu      sync.Mutex
}

func NewServer(cfg *Config, prompts *PromptStore) *Server {
	flags := cfg.Runtime
	s := &Server{
		cfg:     cfg,
		prompts: prompts,
		logger:  slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo})),
		client: &http.Client{
			Transport: &http.Transport{
				Proxy:                 nil,
				DialContext:           (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
				DisableCompression:    true,
				MaxIdleConns:          128,
				MaxIdleConnsPerHost:   64,
				IdleConnTimeout:       90 * time.Second,
				TLSHandshakeTimeout:   10 * time.Second,
				ResponseHeaderTimeout: 300 * time.Second,
				ForceAttemptHTTP2:     true,
			},
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		githubLatestURL: "https://api.github.com/repos/openai/codex/releases/latest",
	}
	s.flags.Store(&flags)
	return s
}

func (s *Server) Close() {
	if tr, ok := s.client.Transport.(*http.Transport); ok {
		tr.CloseIdleConnections()
	}
}

func (s *Server) ReloadFlags() error {
	if s.cfgPath == "" {
		return errors.New("config path not set")
	}
	f, err := LoadRuntimeFlags(s.cfgPath)
	if err != nil {
		return err
	}
	s.flags.Store(&f)
	s.logger.Info("runtime flags reloaded", "inject_for_plain_chat", f.InjectForPlainChat, "max_body_bytes", f.MaxBodyBytes)
	return nil
}

func (s *Server) RefreshPromptsAsync() {
	cred := s.cred.Load()
	if cred == nil {
		return
	}
	if !s.refreshMu.TryLock() {
		return
	}
	go func() {
		defer s.refreshMu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		flags := s.flags.Load()
		n, ver, err := s.prompts.RefreshFromUpstream(ctx, s.cfg.UpstreamBase, cred.Auth, cred.AccountID, flags.DefaultTemplateSlug, s.githubLatestURL)
		if err != nil {
			s.logger.Warn("prompt catalog refresh failed", "error", err.Error())
			return
		}
		s.logger.Info("prompt catalog refreshed", "models", n, "client_version", ver)
	}()
}

func isLoopbackRemote(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Server) Handler() http.Handler {
	allowed := map[string]bool{
		PathResponses:   true,
		PathCompact:     true,
		PathAlphaSearch: true,
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/healthz":
			if r.Method != http.MethodGet || !isLoopbackRemote(r.RemoteAddr) {
				http.NotFound(w, r)
				return
			}
			ver, count, fetchedAt := s.prompts.Info()
			age := int64(0)
			if fetchedAt > 0 {
				age = time.Now().Unix() - fetchedAt
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"status": "ok", "client_version": ver, "prompt_models": count, "cache_age_seconds": age,
			})
		case r.URL.Path == "/admin/refresh-prompts":
			if r.Method != http.MethodPost || !isLoopbackRemote(r.RemoteAddr) {
				http.NotFound(w, r)
				return
			}
			s.RefreshPromptsAsync()
			writeJSON(w, http.StatusAccepted, map[string]any{"success": true})
		case allowed[r.URL.Path]:
			if r.Method != http.MethodPost {
				http.NotFound(w, r)
				return
			}
			s.handleProxy(w, r)
		default:
			http.NotFound(w, r)
		}
	})
}

func (s *Server) handleProxy(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	path := r.URL.Path
	inHeader := r.Header
	auth := inHeader.Get("Authorization")
	acct := inHeader.Get("chatgpt-account-id")
	if auth == "" || acct == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": map[string]string{"message": "missing upstream credentials"}})
		return
	}

	flags := s.flags.Load()
	bodyReader := http.MaxBytesReader(w, r.Body, flags.MaxBodyBytes)
	rawBody, err := io.ReadAll(bodyReader)
	if err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": map[string]string{"message": "request body too large"}})
		} else {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]string{"message": "failed to read body"}})
		}
		return
	}

	meta := ClientMeta{
		Originator:    inHeader.Get("X-Pool-Client-Originator"),
		UserAgent:     inHeader.Get("X-Pool-Client-User-Agent"),
		SessionID:     inHeader.Get("X-Pool-Client-Session-Id"),
		RequestID:     inHeader.Get("X-Pool-Client-Request-Id"),
		TurnState:     inHeader.Get("X-Pool-Client-Turn-State"),
		RoutingHint:   inHeader.Get("X-Pool-Client-Routing-Hint"),
		ResponsesLite: inHeader.Get("X-Pool-Client-Responses-Lite"),
	}

	res, err := NormalizeBody(path, rawBody, meta, *flags, s.prompts, s.cfg.HMACSalt)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]string{"message": "invalid JSON request body"}})
		return
	}

	s.cred.Store(&upstreamCred{Auth: auth, AccountID: acct})

	upstreamURL := strings.TrimRight(s.cfg.UpstreamBase, "/") + path
	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, upstreamURL, bytes.NewReader(res.Body))
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": map[string]string{"message": "failed to build upstream request"}})
		return
	}
	ver, _, _ := s.prompts.Info()
	req.Header = BuildUpstreamHeaders(inHeader, meta, res, path, ver)
	req.ContentLength = int64(len(res.Body))

	resp, err := s.client.Do(req)
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		s.logger.Error("upstream request error", "path", path, "error", err.Error())
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": map[string]string{"message": "upstream connection failed"}})
		return
	}
	defer resp.Body.Close()

	for k, vals := range resp.Header {
		lk := strings.ToLower(k)
		if lk == "content-length" || lk == "connection" || lk == "transfer-encoding" || lk == "keep-alive" || lk == "set-cookie" {
			continue
		}
		if lk == "content-type" {
			continue // handled below
		}
		if lk == "cache-control" || lk == "x-request-id" || lk == "openai-request-id" || lk == "openai-processing-ms" || lk == "retry-after" || lk == "x-codex-turn-state" || strings.HasPrefix(lk, "x-ratelimit-") || lk == "content-encoding" || lk == "location" {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
	}
	ct := resp.Header.Get("Content-Type")
	if path == PathResponses && res.Stream && resp.StatusCode >= 200 && resp.StatusCode < 300 {
		ct = "text/event-stream"
	}
	if ct == "" {
		ct = "application/json"
	}
	w.Header().Set("Content-Type", ct)
	w.WriteHeader(resp.StatusCode)

	flusher, _ := w.(http.Flusher)
	buf := make([]byte, 16*1024)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				break
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if rerr != nil {
			break
		}
	}

	s.logger.Info("proxied", "path", path, "status", resp.StatusCode, "ms", time.Since(start).Milliseconds(), "model", res.Model, "injected", res.Injected, "native", res.IsNative, "req_bytes", len(rawBody))
}
