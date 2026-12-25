package main

import (
	"os"
	"path/filepath"
	"testing"
)

func writeTempFile(t *testing.T, content string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(p, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestLoadConfigDefaultsAndExplicitFalse(t *testing.T) {
	salt := "0123456789abcdef0123456789abcdef"
	p1 := writeTempFile(t, `{"hmac_salt":"`+salt+`","listen_docker":"172.18.0.1:18083","listen_loopback":"127.0.0.1:18083"}`)
	c1, err := LoadConfig(p1)
	if err != nil {
		t.Fatalf("LoadConfig defaults err: %v", err)
	}
	if !c1.Runtime.InjectForPlainChat || c1.Runtime.AllowServiceTier {
		t.Errorf("unexpected flags: %+v", c1.Runtime)
	}
	if c1.Runtime.MaxBodyBytes != 33554432 || c1.UpstreamBase != "https://chatgpt.com" || c1.Runtime.DefaultTemplateSlug != "gpt-5.6-sol" {
		t.Errorf("defaults mismatch: %+v", c1)
	}

	p2 := writeTempFile(t, `{"hmac_salt":"`+salt+`","listen_docker":"172.18.0.1:18083","listen_loopback":"127.0.0.1:18083","inject_for_plain_chat":false,"max_body_bytes":1024,"default_template_slug":"x"}`)
	c2, err := LoadConfig(p2)
	if err != nil {
		t.Fatal(err)
	}
	if c2.Runtime.InjectForPlainChat {
		t.Error("explicit false not preserved")
	}
	if c2.Runtime.MaxBodyBytes != 1024 || c2.Runtime.DefaultTemplateSlug != "x" {
		t.Errorf("explicit values not preserved: %+v", c2.Runtime)
	}

	p3 := writeTempFile(t, `{"hmac_salt":"short","listen_docker":"a","listen_loopback":"b"}`)
	if _, err := LoadConfig(p3); err == nil {
		t.Error("expected error for short salt")
	}
	p4 := writeTempFile(t, `{"hmac_salt":"`+salt+`","listen_loopback":"b"}`)
	if _, err := LoadConfig(p4); err == nil {
		t.Error("expected error for missing listen_docker")
	}
}

func TestLoadRuntimeFlags(t *testing.T) {
	salt := "0123456789abcdef0123456789abcdef"
	p := writeTempFile(t, `{"hmac_salt":"`+salt+`","inject_for_plain_chat":false,"allow_service_tier":true}`)
	f, err := LoadRuntimeFlags(p)
	if err != nil {
		t.Fatal(err)
	}
	if f.InjectForPlainChat || !f.AllowServiceTier || f.MaxBodyBytes != 33554432 || f.DefaultTemplateSlug != "gpt-5.6-sol" {
		t.Errorf("unexpected flags: %+v", f)
	}
}
