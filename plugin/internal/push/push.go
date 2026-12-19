// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

// Package push wraps the plugin's outbound HTTP calls to the companion
// Wrapped service (play events, batched replays from the outbox, the user list, artwork).
package push

import (
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"strings"

	ndhost "github.com/navidrome/navidrome/plugins/pdk/go/host"

	"navidrome-wrapped/plugin/internal/scrobble"
)

// Event POSTs one play record to {serviceURL}/api/event.
//
// The payload is FLAT: {"username":…,"trackId":…,"title":…,…} — the same shape
// the seed script (scripts/seed-test-data.js) posts and the service's handler
// expects (rec.username + rec.trackId at top level).
//
// Non-2xx responses (and transport errors) are returned as errors so the
// caller can surface them (capture maps them to scrobbler(retry_later)).
// token, when non-empty, is sent as "Authorization: Bearer <token>".
func Event(serviceURL, token, user string, rec scrobble.PlayRecord) error {
	payload, err := EventPayload(user, rec)
	if err != nil {
		return err
	}
	return post(serviceURL+"/api/event", token, payload)
}

// EventPayload is the single PlayRecord -> service event mapping, shared by the live
// push (Event) and the history batch push (Events) so the two can never drift.
func EventPayload(user string, rec scrobble.PlayRecord) (string, error) {
	body, err := scrobble.MarshalPlay(rec)
	if err != nil {
		return "", fmt.Errorf("marshal play: %w", err)
	}
	// Inject "username" as the first field of the record object.
	// body is guaranteed to start with '{' (MarshalPlay output); body[1:] is the
	// rest of the object, so we need a comma between the username field and it.
	return `{"username":` + quoteJSON(user) + `,` + body[1:], nil
}

// quoteJSON returns s as a properly escaped JSON string (encoding/json
// handles quotes, backslashes, \b, \f and all other control chars < 0x20).
func quoteJSON(s string) string {
	b, err := json.Marshal(s)
	if err != nil { // unreachable for strings
		return `""`
	}
	return string(b)
}

// UserInfo is one entry of the user list pushed to the service.
type UserInfo struct {
	Username string `json:"username"`
	Name     string `json:"name,omitempty"`
	IsAdmin  bool   `json:"isAdmin,omitempty"`
	Plays    int    `json:"plays"`
}

// UsersPayload marshals the {"users":[…]} body for /api/users-list.
func UsersPayload(users []UserInfo) ([]byte, error) {
	if users == nil {
		users = []UserInfo{}
	}
	return json.Marshal(struct {
		Users []UserInfo `json:"users"`
	}{users})
}

// Users POSTs the full Navidrome user list to {serviceURL}/api/users-list so
// users with no plays still appear in the dashboard overview.
func Users(serviceURL, token string, users []UserInfo) error {
	b, err := UsersPayload(users)
	if err != nil {
		return fmt.Errorf("marshal users: %w", err)
	}
	return post(serviceURL+"/api/users-list", token, string(b))
}

// AllowedHosts mirrors the hostname entries in manifest.json http.requiredHosts. Pushes to
// any other host are refused (defense in depth against a hostile serviceUrl; see
// docs/security-audit.md SSRF item).
//
// Navidrome resolves the host and checks the resolved IP against requiredHosts, so a
// hostname that resolves to a private Docker address also needs the covering CIDR in the
// manifest. The plugin-side check accepts the loopback names above and any literal IP
// inside the configured CIDR ranges.
var AllowedHosts = []string{"127.0.0.1", "localhost", "wrapped.local"}

// DefaultAllowedCIDRs is the default for the allowedCIDRs plugin setting: the RFC 1918
// private ranges. It matches the CIDR entries shipped in manifest.json, which are the
// upper bound; the setting can only narrow them.
const DefaultAllowedCIDRs = "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"

// allowedCIDRs is the active set of literal-IP ranges (see SetAllowedCIDRs).
var allowedCIDRs = mustParseCIDRs(DefaultAllowedCIDRs)

func mustParseCIDRs(csv string) []*net.IPNet {
	nets, err := ParseCIDRs(csv)
	if err != nil {
		panic(err)
	}
	return nets
}

// ParseCIDRs parses a comma-separated CIDR list. Blank entries are skipped; any invalid
// entry is an error.
func ParseCIDRs(csv string) ([]*net.IPNet, error) {
	var out []*net.IPNet
	for _, part := range strings.Split(csv, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		_, n, err := net.ParseCIDR(part)
		if err != nil {
			return nil, fmt.Errorf("invalid CIDR %q: %w", part, err)
		}
		out = append(out, n)
	}
	return out, nil
}

// SetAllowedCIDRs applies the allowedCIDRs plugin setting. An empty string selects
// DefaultAllowedCIDRs. On a parse error the previous set is kept and the error returned.
func SetAllowedCIDRs(csv string) error {
	if strings.TrimSpace(csv) == "" {
		csv = DefaultAllowedCIDRs
	}
	nets, err := ParseCIDRs(csv)
	if err != nil {
		return err
	}
	allowedCIDRs = nets
	return nil
}

// ValidateServiceURL checks that raw is an http(s) URL whose host is allowlisted.
// A host is allowed if it is an exact match in AllowedHosts, or if it parses as an
// IPv4 address inside one of the allowedCIDRs.
func ValidateServiceURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("invalid serviceUrl: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("serviceUrl scheme %q not allowed", u.Scheme)
	}
	h := strings.ToLower(u.Hostname())
	for _, a := range AllowedHosts {
		if h == a {
			return nil
		}
	}
	// CIDR check: only meaningful for literal IP hosts, not names.
	if ip := net.ParseIP(h); ip != nil {
		for _, network := range allowedCIDRs {
			if network.Contains(ip) {
				return nil
			}
		}
	}
	return fmt.Errorf("serviceUrl host %q is not allowlisted", h)
}

// buildRequest assembles the POST request (JSON content type, optional bearer token).
func buildRequest(url, token, body string) ndhost.HTTPRequest {
	h := map[string]string{"Content-Type": "application/json"}
	if token != "" {
		h["Authorization"] = "Bearer " + token
	}
	return ndhost.HTTPRequest{
		Method:    "POST",
		URL:       url,
		Headers:   h,
		Body:      []byte(body),
		TimeoutMs: 10000,
	}
}

var httpSend = ndhost.HTTPSend

// StatusError is returned for a non-2xx response (callers use errors.As to react to e.g. 404).
type StatusError struct {
	URL  string
	Code int
}

func (e *StatusError) Error() string {
	return fmt.Sprintf("POST %s: unexpected status %d", e.URL, e.Code)
}

func post(url, token, body string) error {
	_, err := postBody(url, token, body)
	return err
}

// postBody is post that also returns the response body.
func postBody(url, token, body string) ([]byte, error) {
	resp, err := httpSend(buildRequest(url, token, body))
	if err != nil {
		return nil, err
	}
	if resp == nil {
		return nil, fmt.Errorf("POST %s: nil response", url)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &StatusError{URL: url, Code: int(resp.StatusCode)}
	}
	return resp.Body, nil
}

// ArtWanted is one id the dashboard shows without art, with a track to resolve it from.
type ArtWanted struct {
	ArtID   string `json:"artId"`
	Kind    string `json:"kind"`
	TrackID string `json:"trackId"`
}

// ArtworkWanted asks the service which of the user's ids still lack art (most played first).
func ArtworkWanted(serviceURL, token, user string, limit int) ([]ArtWanted, error) {
	body, err := json.Marshal(map[string]any{"user": user, "limit": limit})
	if err != nil {
		return nil, err
	}
	resp, err := postBody(serviceURL+"/api/artwork/wanted", token, string(body))
	if err != nil {
		return nil, err
	}
	var out struct {
		Items []ArtWanted `json:"items"`
	}
	if err := json.Unmarshal(resp, &out); err != nil {
		return nil, fmt.Errorf("artwork wanted: %w", err)
	}
	return out.Items, nil
}

// ArtItem is one resolved cover: Thumb is base64 JPEG/PNG, or nil for "Navidrome has no art".
type ArtItem struct {
	IDs   []string `json:"ids"`
	Thumb *string  `json:"thumb"`
}

// Artwork posts resolved covers (≤ 20 items per call; keep batches small, covers are up to ~130 KB base64).
func Artwork(serviceURL, token string, items []ArtItem) error {
	body, err := json.Marshal(map[string]any{"items": items})
	if err != nil {
		return err
	}
	return post(serviceURL+"/api/artwork", token, string(body))
}

// MaxBatchEvents mirrors the service's MAX_BATCH_EVENTS default (500).
const MaxBatchEvents = 500

// BatchResult is the service's answer to one POST /api/events batch.
type BatchResult struct {
	Accepted   int `json:"accepted"`
	Duplicates int `json:"duplicates"`
	Rejected   int `json:"rejected"`
}

// Events POSTs payloads (each one EventPayload output, no artworkThumb) as one batch to
// {serviceURL}/api/events. The service dedupes per (user, track, minute), so re-sending is safe.
func Events(serviceURL, token string, payloads []string) (BatchResult, error) {
	body := make([]byte, 0, 64+len(payloads)*512)
	body = append(body, `{"events":[`...)
	for i, p := range payloads {
		if i > 0 {
			body = append(body, ',')
		}
		body = append(body, p...)
	}
	body = append(body, `]}`...)
	resp, err := postBody(serviceURL+"/api/events", token, string(body))
	if err != nil {
		return BatchResult{}, err
	}
	var r BatchResult
	_ = json.Unmarshal(resp, &r) // a 2xx with an unparsable body still counts as acknowledged
	return r, nil
}
