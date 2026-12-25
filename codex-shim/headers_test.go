package main

import (
	"net/http"
	"testing"
)

func TestUpstreamHeadersStrictAllowlist(t *testing.T) {
	in := http.Header{}
	in.Set("Authorization", "Bearer upstream-at")
	in.Set("chatgpt-account-id", "acct-1")
	in.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0)")
	in.Set("Cookie", "session=abc")
	in.Set("Origin", "https://evil.example")
	in.Set("X-Forwarded-For", "1.2.3.4")
	in.Set("X-Pool-Client-Originator", "codex_cli_rs")
	in.Set("X-Pool-Client-User-Agent", "codex_cli_rs/0.177.0 (Mac OS; arm64)")

	meta := ClientMeta{Originator: "codex_cli_rs", UserAgent: "codex_cli_rs/0.177.0 (Mac OS; arm64)", TurnState: "turn-state-demo", SessionID: "demo-session"}
	res := &NormalizeResult{Body: []byte("{}"), IsNative: true, Stream: true, PromptCacheKey: DeriveUUID("test-salt", "pk")}

	out := BuildUpstreamHeaders(in, meta, res, PathResponses, "0.180.0")
	if out.Get("Authorization") != "Bearer upstream-at" || out.Get("chatgpt-account-id") != "acct-1" {
		t.Error("auth headers missing")
	}
	for _, bad := range []string{"Cookie", "Origin", "X-Forwarded-For", "X-Pool-Client-Originator", "X-Pool-Client-User-Agent", "Host"} {
		if out.Get(bad) != "" {
			t.Errorf("header %q must not be in outbound header map: %q", bad, out.Get(bad))
		}
	}
	if out.Get("User-Agent") != meta.UserAgent {
		t.Errorf("native UA should pass through original: got %q", out.Get("User-Agent"))
	}
	if out.Get("session_id") != res.PromptCacheKey || out.Get("x-codex-turn-state") != meta.TurnState {
		t.Errorf("session or turn-state header mismatch: session=%q turn=%q", out.Get("session_id"), out.Get("x-codex-turn-state"))
	}
	if out.Get("x-client-request-id") == "" || out.Get("Accept") != "text/event-stream" || out.Get("Content-Type") != "application/json" {
		t.Errorf("missing standard outbound headers: %v", out)
	}
	// key count strict: exactly the expected allowlist keys
	expected := map[string]bool{
		"Authorization": true, "Chatgpt-Account-Id": true, "Content-Type": true, "Accept": true,
		"Accept-Encoding": true, "Openai-Beta": true, "Originator": true, "User-Agent": true,
		"Session_id": true, "X-Client-Request-Id": true, "X-Codex-Turn-State": true,
	}
	for k := range out {
		if !expected[k] {
			t.Errorf("unexpected extra header key: %s", k)
		}
	}

	// non-native with meta TurnState must NOT include turn-state; native empty PromptCacheKey omits session_id
	resPlain := &NormalizeResult{Body: []byte("{}"), IsNative: false, Stream: false, PromptCacheKey: ""}
	outPlain := BuildUpstreamHeaders(in, meta, resPlain, PathResponses, "0.180.0")
	if outPlain.Get("x-codex-turn-state") != "" || outPlain.Get("session_id") != "" {
		t.Error("non-native must not send turn-state, and empty pk must omit session_id")
	}
	wantUA := "codex_cli_rs/0.180.0 (Ubuntu 24.4.0; x86_64) xterm-256color"
	if outPlain.Get("User-Agent") != wantUA || outPlain.Get("originator") != "codex_cli_rs" {
		t.Errorf("plain fingerprint mismatch: UA=%q originator=%q", outPlain.Get("User-Agent"), outPlain.Get("originator"))
	}
}

func TestBuildUpstreamHeadersAcceptAndCompact(t *testing.T) {
	in := http.Header{"Authorization": []string{"Bearer x"}, "Chatgpt-Account-Id": []string{"a"}}
	out := BuildUpstreamHeaders(in, ClientMeta{}, &NormalizeResult{Stream: true}, PathCompact, "0.180.0")
	if out.Get("Accept") != "application/json" {
		t.Errorf("compact Accept must be application/json, got %q", out.Get("Accept"))
	}
	outAlpha := BuildUpstreamHeaders(in, ClientMeta{}, &NormalizeResult{}, PathAlphaSearch, "0.180.0")
	if outAlpha.Get("Accept") != "application/json" {
		t.Errorf("alpha Accept must be application/json, got %q", outAlpha.Get("Accept"))
	}
}

func TestOriginatorSpoofNotAllowed(t *testing.T) {
	in := http.Header{"Authorization": []string{"Bearer x"}, "Chatgpt-Account-Id": []string{"a"}}
	// res.IsNative is true only because body had "You are Codex", meta.Originator is untrusted
	meta := ClientMeta{Originator: "evil-client", UserAgent: "evil-client/9.9"}
	res := &NormalizeResult{IsNative: true, Stream: true, PromptCacheKey: "abc"}
	out := BuildUpstreamHeaders(in, meta, res, PathResponses, "0.180.0")
	if out.Get("originator") != "codex_cli_rs" {
		t.Errorf("unofficial originator leaked upstream: %q", out.Get("originator"))
	}
	wantUA := "codex_cli_rs/0.180.0 (Ubuntu 24.4.0; x86_64) xterm-256color"
	if out.Get("User-Agent") != wantUA {
		t.Errorf("unexpected UA for spoofed originator: %q", out.Get("User-Agent"))
	}
}
