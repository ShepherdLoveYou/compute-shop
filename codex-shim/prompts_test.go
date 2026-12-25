package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func mockUpstreamServers(t *testing.T, tag string, modelItems []map[string]any, status int) (*httptest.Server, *httptest.Server) {
	t.Helper()
	gh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"tag_name": tag})
	}))
	t.Cleanup(gh.Close)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/backend-api/codex/models" {
			w.WriteHeader(404)
			return
		}
		if r.URL.Query().Get("client_version") != "0.180.0" && r.Header.Get("User-Agent") == "codex-cli/0.180.0" {
			w.WriteHeader(400)
			return
		}
		if status != 200 {
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"detail":"bad"}`))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"models": modelItems})
	}))
	t.Cleanup(up.Close)
	return gh, up
}

func buildModels(nValid int, includeTemplateLiteral bool) []map[string]any {
	items := make([]map[string]any, 0, nValid+2)
	for i := 0; i < nValid; i++ {
		it := "You are Codex, an agent based on GPT-X. Template " + fmt.Sprint(i)
		if i == 0 && includeTemplateLiteral {
			it = "You are Codex template with prose URL example plugin://{{plugin_id}}"
		}
		items = append(items, map[string]any{
			"slug": fmt.Sprintf("model-%d", i),
			"model_messages": map[string]any{
				"instructions_template": it,
			},
		})
	}
	return items
}

func TestLoadMissingFileThenSaveAndReload(t *testing.T) {
	p := filepath.Join(t.TempDir(), "cache", "prompts-cache.json")
	store, err := LoadPromptStore(p, "model-0")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := store.TemplateFor("model-0", "model-0"); ok {
		t.Error("expected empty initial store")
	}
	items := buildModels(10, true)
	gh, up := mockUpstreamServers(t, "rust-v0.180.0", items, 200)
	n, ver, err := store.RefreshFromUpstream(context.Background(), up.URL, "Bearer test-token", "acc-1", "model-0", gh.URL)
	if err != nil || n != 10 || ver != "0.180.0" {
		t.Fatalf("Refresh got n=%d ver=%s err=%v (want n=10, ver=0.180.0)", n, ver, err)
	}
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatalf("expected cache file written: %v", err)
	}
	if fi.Mode().Perm() != 0600 {
		t.Errorf("expected file mode 0600, got %o", fi.Mode().Perm())
	}
	reloaded, err := LoadPromptStore(p, "model-0")
	if err != nil {
		t.Fatal(err)
	}
	if tpl, ok := reloaded.TemplateFor("model-1", "model-0"); !ok || !strings.Contains(tpl, "Template 1") {
		t.Errorf("reloaded missing model-1 template: %q %v", tpl, ok)
	}
	if tpl, ok := reloaded.TemplateFor("model-0", "model-0"); !ok || !strings.Contains(tpl, "{{plugin_id}}") {
		t.Errorf("prose example {{plugin_id}} must be kept: %q %v", tpl, ok)
	}
}

func TestTemplateForFallbackAndInfo(t *testing.T) {
	p := filepath.Join(t.TempDir(), "c.json")
	store, err := LoadPromptStore(p, "m-default")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := store.TemplateFor("x", "m-default"); ok {
		t.Error("empty store should return false")
	}
	items := buildModels(9, false)
	gh, up := mockUpstreamServers(t, "rust-v0.180.0", items, 200)
	if _, _, err := store.RefreshFromUpstream(context.Background(), up.URL, "Bearer t", "a", "model-0", gh.URL); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.TemplateFor("model-0", "model-0"); !ok {
		t.Error("exact lookup failed")
	}
	if _, ok := store.TemplateFor("unknown", "model-0"); !ok {
		t.Error("fallback to defaultSlug failed")
	}
	ver, count, fetched := store.Info()
	if ver != "0.180.0" || count != 9 || fetched <= 0 {
		t.Errorf("Info mismatch: %s %d %d", ver, count, fetched)
	}
}

func TestRefreshVerifiesHeadersAndQuery(t *testing.T) {
	gotUA := ""
	gotAuth := ""
	gotAcct := ""
	gotVer := ""
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotUA = r.Header.Get("User-Agent")
		gotAuth = r.Header.Get("Authorization")
		gotAcct = r.Header.Get("ChatGPT-Account-Id")
		gotVer = r.URL.Query().Get("client_version")
		_ = json.NewEncoder(w).Encode(map[string]any{"models": buildModels(10, false)})
	}))
	defer up.Close()
	gh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"tag_name": "v0.180.0"})
	}))
	defer gh.Close()

	store, _ := LoadPromptStore(filepath.Join(t.TempDir(), "c.json"), "model-0")
	if _, _, err := store.RefreshFromUpstream(context.Background(), up.URL, "Bearer my-secret", "acc-xyz", "model-0", gh.URL); err != nil {
		t.Fatal(err)
	}
	if gotUA != "codex-cli/0.180.0" || gotAuth != "Bearer my-secret" || gotAcct != "acc-xyz" || gotVer != "0.180.0" {
		t.Errorf("upstream headers/query mismatch: UA=%q auth=%q acct=%q ver=%q", gotUA, gotAuth, gotAcct, gotVer)
	}
}

func TestRefreshTooFewTemplatesOrHTTPErrorKeepsOldCache(t *testing.T) {
	p := filepath.Join(t.TempDir(), "c.json")
	gh1, up1 := mockUpstreamServers(t, "rust-v0.180.0", buildModels(10, false), 200)
	store, _ := LoadPromptStore(p, "model-0")
	if _, _, err := store.RefreshFromUpstream(context.Background(), up1.URL, "Bearer t", "a", "model-0", gh1.URL); err != nil {
		t.Fatal(err)
	}
	before, _ := os.ReadFile(p)

	// Case 1: too few templates (5 < 8)
	gh2, up2 := mockUpstreamServers(t, "rust-v0.180.0", buildModels(5, false), 200)
	if _, _, err := store.RefreshFromUpstream(context.Background(), up2.URL, "Bearer t", "a", "model-0", gh2.URL); err == nil {
		t.Error("expected error for fewer than 8 templates")
	}
	// Case 2: upstream HTTP 500
	gh3, up3 := mockUpstreamServers(t, "rust-v0.180.0", buildModels(12, false), 500)
	if _, _, err := store.RefreshFromUpstream(context.Background(), up3.URL, "Bearer t", "a", "model-0", gh3.URL); err == nil {
		t.Error("expected error for HTTP 500")
	}
	after, _ := os.ReadFile(p)
	if string(before) != string(after) {
		t.Error("cache file modified on failed refresh")
	}
	if _, ok := store.TemplateFor("model-0", "model-0"); !ok {
		t.Error("in-memory cache lost old templates")
	}
}

func TestGitHubFailureFallsBackToCachedVersion(t *testing.T) {
	p := filepath.Join(t.TempDir(), "c.json")
	seed := PromptCache{ClientVersion: "0.179.0", FetchedAt: time.Now().Add(-7 * time.Hour).Unix(), DefaultTemplateSlug: "model-0", Templates: map[string]string{"model-0": "old tpl"}}
	sb, _ := json.Marshal(seed)
	if err := os.WriteFile(p, sb, 0600); err != nil {
		t.Fatal(err)
	}
	store, err := LoadPromptStore(p, "model-0")
	if err != nil {
		t.Fatal(err)
	}
	gotVer := ""
	gotUA := ""
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotVer = r.URL.Query().Get("client_version")
		gotUA = r.Header.Get("User-Agent")
		_ = json.NewEncoder(w).Encode(map[string]any{"models": buildModels(10, false)})
	}))
	defer up.Close()
	gh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(403)
		_, _ = w.Write([]byte(`{"message":"rate limit"}`))
	}))
	defer gh.Close()

	n, ver, err := store.RefreshFromUpstream(context.Background(), up.URL, "Bearer t", "a", "model-0", gh.URL)
	if err != nil {
		t.Fatalf("expected fallback to cached version on GitHub failure, got err=%v", err)
	}
	if n != 10 || ver != "0.179.0" || gotVer != "0.179.0" || gotUA != "codex-cli/0.179.0" {
		t.Errorf("fallback version mismatch: n=%d ver=%s gotVer=%s gotUA=%s", n, ver, gotVer, gotUA)
	}
}
