package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testPromptStore(t *testing.T) *PromptStore {
	t.Helper()
	c := PromptCache{
		ClientVersion:       "0.180.0",
		FetchedAt:           1000,
		DefaultTemplateSlug: "gpt-5.6-sol",
		Templates: map[string]string{
			"gpt-5.6-sol": "You are Codex, an agent based on GPT-5. OFFICIAL_TPL_SOL",
			"gpt-6.1-sol": "You are Codex, an agent based on GPT-6. OFFICIAL_TPL_GPT6",
		},
	}
	p := filepath.Join(t.TempDir(), "prompts.json")
	b, _ := json.Marshal(c)
	if err := os.WriteFile(p, b, 0600); err != nil {
		t.Fatal(err)
	}
	s, err := LoadPromptStore(p, "gpt-5.6-sol")
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func normBody(t *testing.T, body string, meta ClientMeta, flags RuntimeFlags, store *PromptStore) (*NormalizeResult, map[string]any) {
	t.Helper()
	res, err := NormalizeBody("/backend-api/codex/responses", []byte(body), meta, flags, store, "0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatalf("NormalizeBody err: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(res.Body, &m); err != nil {
		t.Fatalf("output not valid JSON: %v (%s)", err, string(res.Body))
	}
	return res, m
}

func TestNonNativeCustomInstructionsMovedToDeveloper(t *testing.T) {
	flags := RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol"}
	body := `{"model":"gpt-5.6-sol","stream":true,"instructions":"你是一个有帮助的助手","input":[{"role":"user","content":[{"type":"input_text","text":"hi"}]}]}`
	res, m := normBody(t, body, ClientMeta{}, flags, testPromptStore(t))
	if !res.Injected || res.IsNative {
		t.Fatalf("expected Injected=true IsNative=false, got %+v", res)
	}
	if m["instructions"] != "You are Codex, an agent based on GPT-5. OFFICIAL_TPL_SOL" {
		t.Errorf("instructions not official template: %v", m["instructions"])
	}
	inp := m["input"].([]any)
	if len(inp) != 2 {
		t.Fatalf("expected 2 input items, got %d", len(inp))
	}
	i0 := inp[0].(map[string]any)
	if i0["role"] != "developer" {
		t.Errorf("expected developer role at input[0], got %v", i0["role"])
	}
	c0 := i0["content"].([]any)[0].(map[string]any)
	if c0["type"] != "input_text" || c0["text"] != "你是一个有帮助的助手" {
		t.Errorf("developer content mismatch: %v", c0)
	}
}

func TestNonNativeEmptyInstructionsInjectedWithoutDeveloperPrepend(t *testing.T) {
	flags := RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol"}
	res, m := normBody(t, `{"model":"gpt-5.6-sol","instructions":"","input":[{"role":"user","content":"hi"}]}`, ClientMeta{}, flags, testPromptStore(t))
	if !res.Injected {
		t.Error("expected Injected=true for empty instructions")
	}
	if len(m["input"].([]any)) != 1 {
		t.Errorf("expected no extra input items: %v", m["input"])
	}
	// missing instructions key entirely -> injected too
	res2, m2 := normBody(t, `{"model":"gpt-5.6-sol","input":[{"role":"user","content":"hi"}]}`, ClientMeta{}, flags, testPromptStore(t))
	if !res2.Injected || m2["instructions"] == nil {
		t.Errorf("expected injection for missing instructions: %v", m2["instructions"])
	}
}

func TestNativeInstructionsNotDuplicated(t *testing.T) {
	flags := RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol"}
	store := testPromptStore(t)
	// official instructions
	res, m := normBody(t, `{"model":"gpt-5.6-sol","instructions":"You are Codex official custom body","input":[{"role":"user","content":"hi"}]}`, ClientMeta{Originator: "codex_cli_rs"}, flags, store)
	if res.Injected || !res.IsNative || m["instructions"] != "You are Codex official custom body" {
		t.Errorf("native instructions modified: injected=%v ins=%v", res.Injected, m["instructions"])
	}
	// non-official custom instructions from official originator -> still preserved untouched
	res2, m2 := normBody(t, `{"model":"gpt-5.6-sol","instructions":"custom vs instructions","input":[]}`, ClientMeta{Originator: "codex_vscode"}, flags, store)
	if res2.Injected || m2["instructions"] != "custom vs instructions" || len(m2["input"].([]any)) != 0 {
		t.Errorf("vscode native custom instructions modified: %v", m2["instructions"])
	}
	// native with EMPTY instructions -> filled with official template
	res3, m3 := normBody(t, `{"model":"gpt-5.6-sol","instructions":"","input":[]}`, ClientMeta{Originator: "codex_cli_rs"}, flags, store)
	if !res3.Injected || !strings.Contains(m3["instructions"].(string), "OFFICIAL_TPL_SOL") {
		t.Errorf("native empty instructions should be filled: %v", m3["instructions"])
	}
}

func TestUnknownModelFallsBackToDefaultTemplate(t *testing.T) {
	flags := RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol"}
	res, m := normBody(t, `{"model":"brand-new-slug","input":[]}`, ClientMeta{}, flags, testPromptStore(t))
	if !res.Injected || m["instructions"] != "You are Codex, an agent based on GPT-5. OFFICIAL_TPL_SOL" {
		t.Errorf("fallback default template not applied: %v", m["instructions"])
	}
}

func TestEmptyPromptStoreSkipsInjection(t *testing.T) {
	empty := &PromptStore{cache: PromptCache{Templates: map[string]string{}}}
	flags := RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol"}
	res, m := normBody(t, `{"model":"gpt-5.6-sol","instructions":"my custom role","input":[]}`, ClientMeta{}, flags, empty)
	if res.Injected || m["instructions"] != "my custom role" {
		t.Errorf("empty cache should keep custom instructions untouched: %v", m["instructions"])
	}
	// missing instructions with empty cache -> must still ensure instructions key exists as string
	_, m2 := normBody(t, `{"model":"gpt-5.6-sol","input":[]}`, ClientMeta{}, flags, empty)
	s, ok := m2["instructions"].(string)
	if !ok || s != "" {
		t.Errorf("expected instructions key defaulting to empty string: %v", m2["instructions"])
	}
}

func TestPlainChatFalseWithToolsStillInjects(t *testing.T) {
	flags := RuntimeFlags{InjectForPlainChat: false, DefaultTemplateSlug: "gpt-5.6-sol"}
	store := testPromptStore(t)
	// custom instructions WITHOUT tools -> left untouched
res1, m1 := normBody(t, `{"model":"gpt-5.6-sol","instructions":"custom role","input":[]}`, ClientMeta{}, flags, store)
	if res1.Injected || m1["instructions"] != "custom role" {
		t.Errorf("plain chat with flag=false should not inject: %v", m1["instructions"])
	}
	// with tools non-empty -> still injects and moves custom instructions to developer
res2, m2 := normBody(t, `{"model":"gpt-5.6-sol","instructions":"custom role","tools":[{"type":"function","name":"f"}],"input":[]}`, ClientMeta{}, flags, store)
	if !res2.Injected || m2["instructions"] != "You are Codex, an agent based on GPT-5. OFFICIAL_TPL_SOL" || len(m2["input"].([]any)) != 1 {
		t.Errorf("tools request should still inject when flag=false: %v", m2["instructions"])
	}
}

func TestStreamValuePreserved(t *testing.T) {
	flags := RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol"}
	store := testPromptStore(t)
	resF, mF := normBody(t, `{"model":"gpt-5.6-sol","stream":false,"input":[]}`, ClientMeta{}, flags, store)
	if resF.Stream || mF["stream"] != false {
		t.Errorf("stream false changed: res=%v m=%v", resF.Stream, mF["stream"])
	}
	resM, mM := normBody(t, `{"model":"gpt-5.6-sol","input":[]}`, ClientMeta{}, flags, store)
	if resM.Stream {
		t.Error("Stream should be false when absent")
	}
	if _, exists := mM["stream"]; exists {
		t.Error("missing stream key should remain absent")
	}
}

func TestStrictBodyWhitelistAndForbiddenFields(t *testing.T) {
	flags := RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol", AllowServiceTier: false}
	store := testPromptStore(t)
	body := `{"model":"gpt-5.6-sol","stream":true,"store":true,"input":[],"user":"u1","metadata":{"a":1},"client_metadata":{"id":"x"},"safety_identifier":"s","service_tier":"priority","stream_options":{"include_obfuscation":false},"top_p":0.9,"temperature":0.5,"foo":"bar","include":["reasoning.encrypted_content"]}`
	_, m := normBody(t, body, ClientMeta{}, flags, store)
	for _, k := range []string{"user", "metadata", "client_metadata", "safety_identifier", "service_tier", "stream_options", "top_p", "temperature", "foo"} {
		if _, ok := m[k]; ok {
			t.Errorf("forbidden/non-whitelist key %q leaked in output", k)
		}
	}
	if m["store"] != false || m["stream"] != true {
		t.Errorf("store/stream hard constraints wrong: %v %v", m["store"], m["stream"])
	}
	if m["include"] == nil {
		t.Error("allowed include key dropped")
	}

	// native: keeps stream_options, drops service_tier when disallowed; allows service_tier when enabled
	nativeBody := `{"model":"gpt-5.6-sol","stream":true,"input":[],"stream_options":{"include_obfuscation":true},"service_tier":"default","client_metadata":{"thread_id":"t"}}`
	_, mn := normBody(t, nativeBody, ClientMeta{Originator: "codex_cli_rs"}, flags, store)
	if mn["stream_options"] == nil {
		t.Error("native stream_options should be kept")
	}
	if _, ok := mn["service_tier"]; ok {
		t.Error("service_tier should be dropped when AllowServiceTier=false")
	}
	if _, ok := mn["client_metadata"]; ok {
		t.Error("native client_metadata must be deleted")
	}
	flags.AllowServiceTier = true
	_, mn2 := normBody(t, nativeBody, ClientMeta{Originator: "codex_cli_rs"}, flags, store)
	if mn2["service_tier"] != "default" {
		t.Error("service_tier should be kept for native when AllowServiceTier=true")
	}
	// non-native with tools:[] and tool_choice removes tool_choice
	_, mtc := normBody(t, `{"model":"gpt-5.6-sol","input":[],"tools":[],"tool_choice":"auto"}`, ClientMeta{}, flags, store)
	if _, ok := mtc["tool_choice"]; ok {
		t.Error("tool_choice with empty tools should be deleted")
	}
}

func TestPromptCacheKeyUUIDAndStability(t *testing.T) {
	flags := RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol"}
	salt := "0123456789abcdef0123456789abcdef"
	store := testPromptStore(t)

	r1, _ := normBody(t, `{"model":"gpt-5.6-sol","prompt_cache_key":"sess-orig","input":[{"role":"user","content":"hi"}]}`, ClientMeta{}, flags, store)
	if r1.PromptCacheKey != DeriveUUID(salt, "pk:sess-orig") {
		t.Errorf("pk seed wrong: %s", r1.PromptCacheKey)
	}
	r2, _ := normBody(t, `{"model":"gpt-5.6-sol","input":[]}`, ClientMeta{SessionID: "my-sess"}, flags, store)
	if r2.PromptCacheKey != DeriveUUID(salt, "sess:my-sess") {
		t.Errorf("session header seed wrong: %s", r2.PromptCacheKey)
	}
	// same first user message across multi-turn requests -> same prompt_cache_key
	b1 := `{"model":"gpt-5.6-sol","input":[{"role":"user","content":[{"type":"input_text","text":"Build a calculator"}]},{"role":"assistant","content":[{"type":"output_text","text":"Sure"}]}]}`
	b2 := `{"model":"gpt-5.6-sol","input":[{"role":"user","content":[{"type":"input_text","text":"Build a calculator"}]},{"role":"assistant","content":[{"type":"output_text","text":"Sure"}]},{"role":"user","content":[{"type":"input_text","text":"Add sqrt"}]}]}`
	c1, _ := normBody(t, b1, ClientMeta{}, flags, store)
	c2, _ := normBody(t, b2, ClientMeta{}, flags, store)
	if c1.PromptCacheKey != c2.PromptCacheKey || c1.PromptCacheKey == "" {
		t.Errorf("multi-turn cache key not stable: %s vs %s", c1.PromptCacheKey, c2.PromptCacheKey)
	}
	// body key matches result field
	m, _ := NormalizeBody("/backend-api/codex/responses", []byte(b1), ClientMeta{}, flags, store, salt)
	var jm map[string]any
	_ = json.Unmarshal(m.Body, &jm)
	if jm["prompt_cache_key"] != m.PromptCacheKey {
		t.Errorf("body prompt_cache_key and result mismatch: %v vs %s", jm["prompt_cache_key"], m.PromptCacheKey)
	}
}

func TestCompactAndAlphaBranches(t *testing.T) {
	flags := RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol"}
	salt := "0123456789abcdef0123456789abcdef"
	store := testPromptStore(t)

	compactBody := `{"model":"gpt-5.6-sol","store":true,"input":[{"role":"user","content":"x"}],"foo":"keepme","user":"u","client_metadata":{"a":1},"prompt_cache_key":"pk-compact"}`
	rc, err := NormalizeBody("/backend-api/codex/responses/compact", []byte(compactBody), ClientMeta{}, flags, store, salt)
	if err != nil {
		t.Fatal(err)
	}
	var cm map[string]any
	_ = json.Unmarshal(rc.Body, &cm)
	if cm["store"] != true || cm["foo"] != "keepme" {
		t.Errorf("compact business fields modified: %v", cm)
	}
	if _, ok := cm["stream"]; ok {
		t.Error("compact must not add stream")
	}
	if _, ok := cm["user"]; ok || rc.PromptCacheKey == "" || cm["prompt_cache_key"] != rc.PromptCacheKey {
		t.Errorf("compact identity cleaning failed: %v", cm)
	}

	alphaBody := []byte(`{"id":"search-1","commands":["a", 123]}`)
	ra, err := NormalizeBody("/backend-api/codex/alpha/search", alphaBody, ClientMeta{}, flags, store, salt)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(ra.Body, alphaBody) {
		t.Errorf("alpha body modified: %s", string(ra.Body))
	}
}

func TestStringInputWrappedIntoList(t *testing.T) {
	flags := RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol"}
	_, m := normBody(t, `{"model":"gpt-5.6-sol","input":"hello"}`, ClientMeta{}, flags, testPromptStore(t))
	inp := m["input"].([]any)
	item := inp[0].(map[string]any)
	content := item["content"].([]any)[0].(map[string]any)
	if content["text"] != "hello" || content["type"] != "input_text" {
		t.Errorf("string input wrap wrong: %v", m["input"])
	}
}

func TestNormalizeBodyRejectsInvalidJSON(t *testing.T) {
	flags := RuntimeFlags{InjectForPlainChat: true, DefaultTemplateSlug: "gpt-5.6-sol"}
	_, err := NormalizeBody("/backend-api/codex/responses", []byte(`{not json`), ClientMeta{}, flags, testPromptStore(t), "0123456789abcdef0123456789abcdef")
	if err == nil {
		t.Error("expected error on invalid JSON")
	}
}
