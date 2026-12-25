package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
)

const (
	PathResponses  = "/backend-api/codex/responses"
	PathCompact    = "/backend-api/codex/responses/compact"
	PathAlphaSearch = "/backend-api/codex/alpha/search"
)

type ClientMeta struct {
	Originator   string
	UserAgent    string
	SessionID    string
	RequestID    string
	TurnState    string
	RoutingHint  string
	ResponsesLite string
}

type NormalizeResult struct {
	Body          []byte
	IsNative      bool
	Injected      bool
	Stream        bool
	Model         string
	PromptCacheKey string
}

var officialOriginators = map[string]bool{
	"codex_cli_rs":           true,
	"codex_vscode":           true,
	"codex_chatgpt_desktop":  true,
	"codex_atlas":            true,
}

var generalForbiddenKeys = []string{"user", "metadata", "safety_identifier", "inference_geo", "client_metadata"}

var commonAllowedKeys = []string{
	"model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls",
	"reasoning", "text", "include", "store", "stream", "prompt_cache_key", "truncation",
}

func rawString(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return ""
	}
	return s
}

func hasNonEmptyTools(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var arr []json.RawMessage
	if err := json.Unmarshal(raw, &arr); err != nil {
		return false
	}
	return len(arr) > 0
}

func extractFirstUserText(rawInput json.RawMessage) string {
	if len(rawInput) == 0 {
		return ""
	}
	var items []map[string]json.RawMessage
	if err := json.Unmarshal(rawInput, &items); err != nil {
		return ""
	}
	for _, it := range items {
		if rawString(it["role"]) != "user" {
			continue
		}
		c := it["content"]
		if s := rawString(c); s != "" {
			return truncateBytes(s, 2000)
		}
		var parts []map[string]json.RawMessage
		if err := json.Unmarshal(c, &parts); err == nil {
			var b strings.Builder
			for _, p := range parts {
				if t := rawString(p["text"]); t != "" {
					b.WriteString(t)
				}
			}
			if b.Len() > 0 {
				return truncateBytes(b.String(), 2000)
			}
		}
	}
	return ""
}

func truncateBytes(s string, max int) string {
	if len(s) <= max {
		return s
	}
	b := []byte(s)
	b = b[:max]
	for len(b) > 0 && !utf8Valid(b) {
		b = b[:len(b)-1]
	}
	return string(b)
}

func utf8Valid(b []byte) bool {
	return strings.ToValidUTF8(string(b), "") == string(b)
}

func wrapStringInput(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return raw
	}
	if raw[0] != '"' {
		return raw
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return raw
	}
	arr := []map[string]any{{
		"role":    "user",
		"content": []map[string]any{{"type": "input_text", "text": s}},
	}}
	b, _ := json.Marshal(arr)
	return b
}

func prependDeveloperMessage(rawInput json.RawMessage, text string) json.RawMessage {
	var items []map[string]json.RawMessage
	if len(rawInput) > 0 {
		_ = json.Unmarshal(rawInput, &items)
	}
	devItem := map[string]any{
		"role":    "developer",
		"content": []map[string]any{{"type": "input_text", "text": text}},
	}
	devRaw, _ := json.Marshal(devItem)
	out := make([]json.RawMessage, 0, len(items)+1)
	out = append(out, devRaw)
	for _, it := range items {
		b, _ := json.Marshal(it)
		out = append(out, json.RawMessage(b))
	}
	res, _ := json.Marshal(out)
	return res
}

func NormalizeBody(path string, rawBody []byte, meta ClientMeta, flags RuntimeFlags, prompts *PromptStore, salt string) (*NormalizeResult, error) {
	if path == PathAlphaSearch {
		return &NormalizeResult{Body: rawBody}, nil
	}
	trimmed := bytes.TrimSpace(rawBody)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, errors.New("request body must be a JSON object")
	}
	var in map[string]json.RawMessage
	if err := json.Unmarshal(rawBody, &in); err != nil {
		return nil, err
	}

	model := rawString(in["model"])
	ins := rawString(in["instructions"])
	isNative := officialOriginators[meta.Originator] || strings.Contains(ins, "You are Codex")

	var streamBool bool
	_ = json.Unmarshal(in["stream"], &streamBool)
	res := &NormalizeResult{IsNative: isNative, Model: model, Stream: streamBool}

	if path == PathCompact {
		out := make(map[string]json.RawMessage, len(in))
		for k, v := range in {
			out[k] = v
		}
		for _, k := range generalForbiddenKeys {
			delete(out, k)
		}
		if pkOrig := rawString(in["prompt_cache_key"]); pkOrig != "" {
			pk := DeriveUUID(salt, "pk:"+pkOrig)
			b, _ := json.Marshal(pk)
			out["prompt_cache_key"] = b
			res.PromptCacheKey = pk
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, err
		}
		res.Body = b
		return res, nil
	}

	// PathResponses
	allowed := make(map[string]bool, len(commonAllowedKeys)+2)
	for _, k := range commonAllowedKeys {
		allowed[k] = true
	}
	if isNative {
		allowed["stream_options"] = true
		if flags.AllowServiceTier {
			allowed["service_tier"] = true
		}
	}
	out := make(map[string]json.RawMessage, len(in))
	for k, v := range in {
		if allowed[k] {
			out[k] = v
		}
	}
	for _, k := range generalForbiddenKeys {
		delete(out, k)
	}

	out["store"] = json.RawMessage("false")
	out["input"] = wrapStringInput(out["input"])
	if !hasNonEmptyTools(out["tools"]) {
		delete(out, "tool_choice")
	}

	insTrim := strings.TrimSpace(ins)
	isOfficial := strings.Contains(ins, "You are Codex")
	ensureEmptyInstructions := func() {
		if _, exists := out["instructions"]; !exists || rawString(out["instructions"]) == "" {
			out["instructions"] = json.RawMessage(`""`)
		}
	}

	if isNative {
		if insTrim == "" {
			if prompts != nil {
				if tpl, ok := prompts.TemplateFor(model, flags.DefaultTemplateSlug); ok {
					b, _ := json.Marshal(tpl)
					out["instructions"] = b
					res.Injected = true
				}
			}
			ensureEmptyInstructions()
		}
	} else {
		shouldInject := flags.InjectForPlainChat || hasNonEmptyTools(out["tools"])
		if shouldInject {
			if insTrim == "" {
				if prompts != nil {
					if tpl, ok := prompts.TemplateFor(model, flags.DefaultTemplateSlug); ok {
						b, _ := json.Marshal(tpl)
						out["instructions"] = b
						res.Injected = true
					}
				}
				ensureEmptyInstructions()
			} else if !isOfficial {
				if prompts != nil {
					if tpl, ok := prompts.TemplateFor(model, flags.DefaultTemplateSlug); ok {
						b, _ := json.Marshal(tpl)
						out["instructions"] = b
						out["input"] = prependDeveloperMessage(out["input"], ins)
						res.Injected = true
					}
				}
			}
		} else {
			ensureEmptyInstructions()
		}
	}

	origPK := rawString(in["prompt_cache_key"])
	var pk string
	if origPK != "" {
		pk = DeriveUUID(salt, "pk:"+origPK)
	} else if meta.SessionID != "" {
		pk = DeriveUUID(salt, "sess:"+meta.SessionID)
	} else if firstUser := extractFirstUserText(out["input"]); firstUser != "" {
		pk = DeriveUUID(salt, "chat:"+model+":"+firstUser)
	} else {
		pk = NewRandomUUID()
	}
	pkRaw, _ := json.Marshal(pk)
	out["prompt_cache_key"] = pkRaw
	res.PromptCacheKey = pk

	b, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	res.Body = b
	return res, nil
}
