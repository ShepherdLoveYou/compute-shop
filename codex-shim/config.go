package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
)

type RuntimeFlags struct {
	InjectForPlainChat bool
	AllowServiceTier   bool
	DefaultTemplateSlug string
	MaxBodyBytes       int64
}

type Config struct {
	ListenDocker   string
	ListenLoopback string
	UpstreamBase   string
	HMACSalt       string
	Runtime        RuntimeFlags
}

type rawConfig struct {
	ListenDocker        string `json:"listen_docker"`
	ListenLoopback      string `json:"listen_loopback"`
	UpstreamBase        string `json:"upstream_base"`
	HMACSalt            string `json:"hmac_salt"`
	InjectForPlainChat  *bool  `json:"inject_for_plain_chat"`
	AllowServiceTier    bool   `json:"allow_service_tier"`
	DefaultTemplateSlug string `json:"default_template_slug"`
	MaxBodyBytes        int64  `json:"max_body_bytes"`
}

func parseRawConfig(path string) (*rawConfig, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var r rawConfig
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, fmt.Errorf("parse config json: %w", err)
	}
	return &r, nil
}

func (r *rawConfig) runtimeFlags() RuntimeFlags {
	inject := true
	if r.InjectForPlainChat != nil {
		inject = *r.InjectForPlainChat
	}
	defaultSlug := strings.TrimSpace(r.DefaultTemplateSlug)
	if defaultSlug == "" {
		defaultSlug = "gpt-5.6-sol"
	}
	maxBody := r.MaxBodyBytes
	if maxBody <= 0 {
		maxBody = 33554432
	}
	return RuntimeFlags{
		InjectForPlainChat:  inject,
		AllowServiceTier:    r.AllowServiceTier,
		DefaultTemplateSlug: defaultSlug,
		MaxBodyBytes:        maxBody,
	}
}

func LoadConfig(path string) (*Config, error) {
	r, err := parseRawConfig(path)
	if err != nil {
		return nil, err
	}
	if len(strings.TrimSpace(r.HMACSalt)) < 32 {
		return nil, errors.New("hmac_salt must be at least 32 characters")
	}
	if strings.TrimSpace(r.ListenDocker) == "" || strings.TrimSpace(r.ListenLoopback) == "" {
		return nil, errors.New("listen_docker and listen_loopback are required")
	}
	upstream := strings.TrimRight(strings.TrimSpace(r.UpstreamBase), "/")
	if upstream == "" {
		upstream = "https://chatgpt.com"
	}
	return &Config{
		ListenDocker:   r.ListenDocker,
		ListenLoopback: r.ListenLoopback,
		UpstreamBase:   upstream,
		HMACSalt:       r.HMACSalt,
		Runtime:        r.runtimeFlags(),
	}, nil
}

func LoadRuntimeFlags(path string) (RuntimeFlags, error) {
	r, err := parseRawConfig(path)
	if err != nil {
		return RuntimeFlags{}, err
	}
	return r.runtimeFlags(), nil
}
