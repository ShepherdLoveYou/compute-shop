package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

type PromptCache struct {
	ClientVersion       string            `json:"client_version"`
	FetchedAt           int64             `json:"fetched_at"`
	DefaultTemplateSlug string            `json:"default_template_slug"`
	Templates           map[string]string `json:"templates"`
}

type PromptStore struct {
	mu    sync.RWMutex
	path  string
	cache PromptCache
}

func LoadPromptStore(path, defaultSlug string) (*PromptStore, error) {
	ps := &PromptStore{
		path: path,
		cache: PromptCache{
			DefaultTemplateSlug: defaultSlug,
			Templates:           map[string]string{},
		},
	}
	b, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return ps, nil
		}
		return nil, err
	}
	var c PromptCache
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("unmarshal prompt cache: %w", err)
	}
	if c.Templates == nil {
		c.Templates = map[string]string{}
	}
	if c.DefaultTemplateSlug == "" {
		c.DefaultTemplateSlug = defaultSlug
	}
	ps.cache = c
	return ps, nil
}

func (p *PromptStore) TemplateFor(model, defaultSlug string) (string, bool) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	if t := p.cache.Templates[model]; t != "" {
		return t, true
	}
	slug := defaultSlug
	if slug == "" {
		slug = p.cache.DefaultTemplateSlug
	}
	if t := p.cache.Templates[slug]; t != "" {
		return t, true
	}
	return "", false
}

func (p *PromptStore) Info() (string, int, int64) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.cache.ClientVersion, len(p.cache.Templates), p.cache.FetchedAt
}

func (p *PromptStore) currentDefaultSlug() string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.cache.DefaultTemplateSlug
}

var versionRe = regexp.MustCompile(`\d+\.\d+\.\d+`)

func (p *PromptStore) RefreshFromUpstream(ctx context.Context, upstreamBase string, authHeader string, accountID string, defaultSlug string, githubLatestURL string) (int, string, error) {
	client := &http.Client{Timeout: 20 * time.Second}
	ver, verErr := lookupLatestCodexVersion(ctx, client, githubLatestURL)
	if verErr != nil {
		p.mu.RLock()
		cachedVer := p.cache.ClientVersion
		p.mu.RUnlock()
		if cachedVer == "" {
			return 0, "", fmt.Errorf("github release lookup failed and no cached client_version available: %w", verErr)
		}
		ver = cachedVer
	}

	mu, err := url.Parse(strings.TrimRight(upstreamBase, "/") + "/backend-api/codex/models")
	if err != nil {
		return 0, "", err
	}
	q := mu.Query()
	q.Set("client_version", ver)
	mu.RawQuery = q.Encode()
	mreq, err := http.NewRequestWithContext(ctx, http.MethodGet, mu.String(), nil)
	if err != nil {
		return 0, "", err
	}
	mreq.Header.Set("Authorization", authHeader)
	mreq.Header.Set("ChatGPT-Account-Id", accountID)
	mreq.Header.Set("User-Agent", "codex-cli/"+ver)
	mreq.Header.Set("Accept", "application/json")

	mresp, err := client.Do(mreq)
	if err != nil {
		return 0, "", err
	}
	mbody, _ := io.ReadAll(io.LimitReader(mresp.Body, 32<<20))
	mresp.Body.Close()
	if mresp.StatusCode < 200 || mresp.StatusCode >= 300 {
		return 0, "", fmt.Errorf("models catalog status %d", mresp.StatusCode)
	}
	var catalog struct {
		Models []struct {
			Slug          string `json:"slug"`
			ModelMessages *struct {
				InstructionsTemplate string `json:"instructions_template"`
			} `json:"model_messages"`
		} `json:"models"`
	}
	if err := json.Unmarshal(mbody, &catalog); err != nil {
		return 0, "", fmt.Errorf("unmarshal models catalog: %w", err)
	}
	templates := make(map[string]string)
	for _, m := range catalog.Models {
		if m.Slug == "" || m.ModelMessages == nil {
			continue
		}
		t := m.ModelMessages.InstructionsTemplate
		if strings.TrimSpace(t) == "" {
			continue
		}
		templates[m.Slug] = t
	}
	if len(templates) < 8 {
		return 0, "", errors.New("fewer than 8 valid templates in catalog, keeping old cache")
	}
	if defaultSlug == "" {
		defaultSlug = p.currentDefaultSlug()
	}
	newCache := PromptCache{
		ClientVersion:       ver,
		FetchedAt:           time.Now().Unix(),
		DefaultTemplateSlug: defaultSlug,
		Templates:           templates,
	}
	data, err := json.MarshalIndent(newCache, "", "  ")
	if err != nil {
		return 0, "", err
	}
	if err := os.MkdirAll(filepath.Dir(p.path), 0700); err != nil {
		return 0, "", err
	}
	tmp := p.path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
	if err != nil {
		return 0, "", err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		os.Remove(tmp)
		return 0, "", err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		os.Remove(tmp)
		return 0, "", err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return 0, "", err
	}
	_ = os.Chmod(tmp, 0600)
	if err := os.Rename(tmp, p.path); err != nil {
		os.Remove(tmp)
		return 0, "", err
	}
	p.mu.Lock()
	p.cache = newCache
	p.mu.Unlock()
	return len(templates), ver, nil
}

func lookupLatestCodexVersion(ctx context.Context, client *http.Client, githubLatestURL string) (string, error) {
	gctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(gctx, http.MethodGet, githubLatestURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "codex-shim")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	ghBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("github release status %d", resp.StatusCode)
	}
	var rel struct {
		TagName string `json:"tag_name"`
	}
	if err := json.Unmarshal(ghBody, &rel); err != nil {
		return "", err
	}
	ver := versionRe.FindString(rel.TagName)
	if ver == "" {
		return "", fmt.Errorf("cannot parse version from tag %q", rel.TagName)
	}
	return ver, nil
}
