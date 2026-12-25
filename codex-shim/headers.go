package main

import (
	"fmt"
	"net/http"
	"strings"
)

// BuildUpstreamHeaders constructs a fresh header map containing only whitelisted keys.
func BuildUpstreamHeaders(in http.Header, meta ClientMeta, res *NormalizeResult, path string, clientVersion string) http.Header {
	out := make(http.Header)
	if v := in.Get("Authorization"); v != "" {
		out.Set("Authorization", v)
	}
	if v := in.Get("chatgpt-account-id"); v != "" {
		out.Set("chatgpt-account-id", v)
	}
	out.Set("Content-Type", "application/json")
	if path == PathResponses && res.Stream {
		out.Set("Accept", "text/event-stream")
	} else {
		out.Set("Accept", "application/json")
	}
	out.Set("Accept-Encoding", "identity")
	out.Set("OpenAI-Beta", "responses=experimental")

	originator := "codex_cli_rs"
	if res.IsNative && officialOriginators[meta.Originator] {
		originator = meta.Originator
	}
	out.Set("originator", originator)

	if res.IsNative && strings.HasPrefix(meta.UserAgent, originator+"/") {
		out.Set("User-Agent", meta.UserAgent)
	} else {
		ver := clientVersion
		if ver == "" {
			ver = "0.180.0"
		}
		out.Set("User-Agent", fmt.Sprintf("%s/%s (Ubuntu 24.4.0; x86_64) xterm-256color", originator, ver))
	}

	if res.PromptCacheKey != "" {
		out.Set("session_id", res.PromptCacheKey)
	}
	out.Set("x-client-request-id", NewRandomUUID())

	if res.IsNative {
		if meta.TurnState != "" {
			out.Set("x-codex-turn-state", meta.TurnState)
		}
		if meta.RoutingHint != "" {
			out.Set("x-codex-routing-hint", meta.RoutingHint)
		}
		if meta.ResponsesLite != "" {
			out.Set("x-openai-internal-codex-responses-lite", meta.ResponsesLite)
		}
	}
	return out
}
