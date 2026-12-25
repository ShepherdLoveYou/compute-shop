package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func newTestServer(t *testing.T, upstreamHandler http.HandlerFunc) (*httptest.Server, *httptest.Server, *Server) {
	t.Helper()
	up := httptest.NewServer(upstreamHandler)
	t.Cleanup(up.Close)
	salt := "0123456789abcdef0123456789abcdef"
	cfg := &Config{
		UpstreamBase:   up.URL,
		HMACSalt:       salt,
		Runtime:        RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol", MaxBodyBytes: 33554432},
	}
	srv := NewServer(cfg, testPromptStore(t))
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	t.Cleanup(func() { srv.Close() })
	return ts, up, srv
}

func TestServerProxiesAndStripsInternalHeaders(t *testing.T) {
	var gotBody []byte
	var gotHeaders http.Header
	ts, _, _ := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		gotHeaders = r.Header.Clone()
		gotBody, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.WriteHeader(200)
		_, _ = w.Write([]byte("data: {\"ok\":true}\n\n"))
	})
	req, _ := http.NewRequest(http.MethodPost, ts.URL+PathResponses, strings.NewReader(`{"model":"gpt-5.6-sol","instructions":"custom","input":[{"role":"user","content":"hi"}],"user":"internal-id"}`))
	req.Header.Set("Authorization", "Bearer upstream-tok")
	req.Header.Set("chatgpt-account-id", "acc-1")
	req.Header.Set("X-Pool-Client-Originator", "evil-origin")
	req.Header.Set("X-Pool-Client-User-Agent", "evil-ua")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(string(body), "ok") {
		t.Fatalf("proxy response mismatch: status=%d body=%s", resp.StatusCode, string(body))
	}
	for k := range gotHeaders {
		if strings.HasPrefix(strings.ToLower(k), "x-pool-") {
			t.Errorf("internal header leaked upstream: %s", k)
		}
	}
	if strings.Contains(string(gotBody), "internal-id") {
		t.Errorf("user field leaked upstream: %s", string(gotBody))
	}
	if gotHeaders.Get("User-Agent") == "evil-ua" {
		t.Errorf("untrusted spoofed client UA passed for non-native: %s", gotHeaders.Get("User-Agent"))
	}
	if gotHeaders.Get("Authorization") != "Bearer upstream-tok" {
		t.Errorf("Authorization header not preserved")
	}
}

func TestNonStreamAndErrorKeepJSONContentType(t *testing.T) {
	mode := "nonstream"
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode {
		case "nonstream":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"error":{"message":"Stream must be set to true"}}`))
		case "streamerr":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"error":{"message":"bad request"}}`))
		case "compact":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(200)
			_, _ = w.Write([]byte(`{"output":"summary"}`))
		}
	}))
	defer up.Close()
	srv := NewServer(&Config{UpstreamBase: up.URL, HMACSalt: "0123456789abcdef0123456789abcdef", Runtime: RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol", MaxBodyBytes: 1024}}, testPromptStore(t))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	doReq := func(path, body string) (*http.Response, []byte) {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer tok")
		req.Header.Set("chatgpt-account-id", "acc")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp, b
	}

	resp, b := doReq(PathResponses, `{"model":"gpt-5.6-sol","stream":false,"input":[]}`)
	if resp.StatusCode != 400 || !strings.Contains(resp.Header.Get("Content-Type"), "application/json") || !strings.Contains(string(b), "Stream must be set to true") {
		t.Errorf("nonstream error case mismatch: status=%d ct=%q body=%s", resp.StatusCode, resp.Header.Get("Content-Type"), string(b))
	}

	mode = "streamerr"
	resp2, b2 := doReq(PathResponses, `{"model":"gpt-5.6-sol","stream":true,"input":[]}`)
	if resp2.StatusCode != 400 || !strings.Contains(resp2.Header.Get("Content-Type"), "application/json") || !strings.Contains(string(b2), "bad request") {
		t.Errorf("stream error must not be forced to SSE: status=%d ct=%q body=%s", resp2.StatusCode, resp2.Header.Get("Content-Type"), string(b2))
	}

	mode = "compact"
	resp3, b3 := doReq(PathCompact, `{"model":"gpt-5.6-sol","input":[]}`)
	if resp3.StatusCode != 200 || !strings.Contains(resp3.Header.Get("Content-Type"), "application/json") || !strings.Contains(string(b3), "summary") {
		t.Errorf("compact response must stay JSON: status=%d ct=%q body=%s", resp3.StatusCode, resp3.Header.Get("Content-Type"), string(b3))
	}
}

func TestStreamFlushesChunksImmediately(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fl := w.(http.Flusher)
		_, _ = w.Write([]byte("data: first\n\n"))
		fl.Flush()
		time.Sleep(300 * time.Millisecond)
		_, _ = w.Write([]byte("data: second\n\n"))
		fl.Flush()
	}))
	defer up.Close()
	srv := NewServer(&Config{UpstreamBase: up.URL, HMACSalt: "0123456789abcdef0123456789abcdef", Runtime: RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol", MaxBodyBytes: 4096}}, testPromptStore(t))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	req, _ := http.NewRequest(http.MethodPost, ts.URL+PathResponses, strings.NewReader(`{"model":"gpt-5.6-sol","stream":true,"input":[]}`))
	req.Header.Set("Authorization", "Bearer t")
	req.Header.Set("chatgpt-account-id", "a")
	start := time.Now()
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	br := bufio.NewReader(resp.Body)
	first, err := br.ReadBytes('\n')
	elapsedFirst := time.Since(start)
	if err != nil || !strings.Contains(string(first), "first") {
		t.Fatalf("first read failed: %q %v", first, err)
	}
	if elapsedFirst > 200*time.Millisecond {
		t.Errorf("first chunk took %v (>200ms), server likely buffered stream", elapsedFirst)
	}
	rest, _ := io.ReadAll(br)
	if !strings.Contains(string(rest), "second") || time.Since(start) < 280*time.Millisecond {
		t.Errorf("second chunk timing wrong: rest=%q total=%v", string(rest), time.Since(start))
	}
}

func TestPathMethodAuthSizeAndHealthzGuards(t *testing.T) {
	var hitCount atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitCount.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: ok\n\n"))
	}))
	defer up.Close()
	srv := NewServer(&Config{UpstreamBase: up.URL, HMACSalt: "0123456789abcdef0123456789abcdef", Runtime: RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol", MaxBodyBytes: 100}}, testPromptStore(t))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// non-whitelisted GET
	r1, _ := http.Get(ts.URL + "/admin")
	if r1.StatusCode != 404 {
		t.Errorf("expected 404 for /admin, got %d", r1.StatusCode)
	}
	r1.Body.Close()
	// GET on responses -> 404
	r2, _ := http.Get(ts.URL + PathResponses)
	if r2.StatusCode != 404 {
		t.Errorf("expected 404 for GET /responses, got %d", r2.StatusCode)
	}
	r2.Body.Close()
	// missing auth -> 401 without upstream call
	r3, err := http.Post(ts.URL+PathResponses, "application/json", strings.NewReader(`{"model":"a"}`))
	if err != nil {
		t.Fatal(err)
	}
	if r3.StatusCode != 401 {
		t.Errorf("expected 401 for missing auth, got %d", r3.StatusCode)
	}
	r3.Body.Close()
	// oversized body -> 413
	reqBig, _ := http.NewRequest(http.MethodPost, ts.URL+PathResponses, bytes.NewReader([]byte(`{"model":"gpt-5.6-sol","input":"`+strings.Repeat("a", 300)+`"}`)))
	reqBig.Header.Set("Authorization", "Bearer t")
	reqBig.Header.Set("chatgpt-account-id", "a")
	rBig, err := http.DefaultClient.Do(reqBig)
	if err != nil {
		t.Fatal(err)
	}
	if rBig.StatusCode != 413 {
		t.Errorf("expected 413 for oversized body, got %d", rBig.StatusCode)
	}
	rBig.Body.Close()
	if hitCount.Load() != 0 {
		t.Errorf("upstream contacted on rejected requests: %d times", hitCount.Load())
	}

	// healthz non-loopback direct handler -> 404; loopback real HTTP -> 200
	rec := httptest.NewRecorder()
	reqHz := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	reqHz.RemoteAddr = "10.1.2.3:5555"
	srv.Handler().ServeHTTP(rec, reqHz)
	if rec.Code != 404 {
		t.Errorf("non-loopback healthz should be 404, got %d", rec.Code)
	}
	rHz, err := http.Get(ts.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	hb, _ := io.ReadAll(rHz.Body)
	rHz.Body.Close()
	if rHz.StatusCode != 200 {
		t.Fatalf("loopback healthz status %d body %s", rHz.StatusCode, string(hb))
	}
	var hz map[string]any
	if err := json.Unmarshal(hb, &hz); err != nil || hz["status"] != "ok" {
		t.Errorf("bad healthz json: %s", string(hb))
	}
}

func TestReloadFlagsKeepsSaltImmutable(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: ok\n\n"))
	}))
	defer up.Close()
	p := filepath.Join(t.TempDir(), "cfg.json")
	salt := "0123456789abcdef0123456789abcdef"
	if err := os.WriteFile(p, []byte(`{"hmac_salt":"`+salt+`","listen_docker":"127.0.0.1:0","listen_loopback":"127.0.0.1:0","upstream_base":"`+up.URL+`","inject_for_plain_chat":true,"max_body_bytes":1024}`), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(p)
	if err != nil {
		t.Fatalf("LoadConfig failed: %v", err)
	}
	srv := NewServer(cfg, testPromptStore(t))
	srv.cfgPath = p

	// overwrite file with new salt and inject=false
	_ = os.WriteFile(p, []byte(`{"hmac_salt":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","upstream_base":"`+up.URL+`","inject_for_plain_chat":false,"max_body_bytes":2048}`), 0600)
	if err := srv.ReloadFlags(); err != nil {
		t.Fatal(err)
	}
	if srv.flags.Load().InjectForPlainChat {
		t.Error("expected InjectForPlainChat false after reload")
	}
	if srv.flags.Load().MaxBodyBytes != 2048 {
		t.Error("expected MaxBodyBytes 2048 after reload")
	}
	if srv.cfg.HMACSalt != salt {
		t.Error("hmac salt must not change on runtime reload")
	}
}

func TestAlphaSearchPassesBodyUntouchedThroughServer(t *testing.T) {
	var gotBody []byte
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotBody, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer up.Close()
	srv := NewServer(&Config{UpstreamBase: up.URL, HMACSalt: "0123456789abcdef0123456789abcdef", Runtime: RuntimeFlags{MaxBodyBytes: 4096}}, testPromptStore(t))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	alphaPayload := `{"id":"abc","commands":["ls","-la"],"stream":true}`
	req, _ := http.NewRequest(http.MethodPost, ts.URL+PathAlphaSearch, strings.NewReader(alphaPayload))
	req.Header.Set("Authorization", "Bearer t")
	req.Header.Set("chatgpt-account-id", "a")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if string(gotBody) != alphaPayload {
		t.Errorf("alpha body modified by server: %s", string(gotBody))
	}
}

func TestServerDoesNotFollowRedirects(t *testing.T) {
	var targetHits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
		w.WriteHeader(200)
	}))
	defer target.Close()
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Location", target.URL+"/leak")
		w.WriteHeader(307)
	}))
	defer up.Close()
	srv := NewServer(&Config{UpstreamBase: up.URL, HMACSalt: "0123456789abcdef0123456789abcdef", Runtime: RuntimeFlags{MaxBodyBytes: 4096}}, testPromptStore(t))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	req, _ := http.NewRequest(http.MethodPost, ts.URL+PathResponses, strings.NewReader(`{"model":"gpt-5.6-sol","stream":true,"input":[]}`))
	req.Header.Set("Authorization", "Bearer t")
	req.Header.Set("chatgpt-account-id", "a")
	// use client that does not auto-follow on OUR side so we can inspect what sidecar returned to us
	noFollow := &http.Client{CheckRedirect: func(req *http.Request, via []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := noFollow.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 307 || targetHits.Load() != 0 {
		t.Errorf("redirect followed or status swallowed: status=%d targetHits=%d", resp.StatusCode, targetHits.Load())
	}
}
