// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Kriicky

package push

import (
	"encoding/json"
	"testing"

	ndhost "github.com/navidrome/navidrome/plugins/pdk/go/host"

	"navidrome-wrapped/plugin/internal/scrobble"
)

func TestQuoteJSONControlChars(t *testing.T) {
	in := "a\"b\\c\n\r\t\b\f\x01\x1f é</script>"
	q := quoteJSON(in)
	var out string
	if err := json.Unmarshal([]byte(q), &out); err != nil {
		t.Fatalf("invalid JSON %q: %v", q, err)
	}
	if out != in {
		t.Errorf("roundtrip = %q, want %q", out, in)
	}
	for i := 0; i < len(q); i++ {
		if q[i] < 0x20 {
			t.Errorf("raw control byte 0x%02x in output", q[i])
		}
	}
}

func TestUsersPayload(t *testing.T) {
	b, err := UsersPayload([]UserInfo{{Username: "alice", Name: "Alice", IsAdmin: true}, {Username: "bob"}})
	if err != nil {
		t.Fatal(err)
	}
	want := `{"users":[{"username":"alice","name":"Alice","isAdmin":true,"plays":0},{"username":"bob","plays":0}]}`
	if string(b) != want {
		t.Errorf("got %s\nwant %s", b, want)
	}
	b, _ = UsersPayload(nil)
	if string(b) != `{"users":[]}` {
		t.Errorf("nil list = %s", b)
	}
}

func TestBuildRequestHeaders(t *testing.T) {
	r := buildRequest("http://127.0.0.1:8787/api/event", "s3cret", "{}")
	if r.Headers["Authorization"] != "Bearer s3cret" {
		t.Errorf("auth header = %q", r.Headers["Authorization"])
	}
	if r.Headers["Content-Type"] != "application/json" {
		t.Errorf("content-type = %q", r.Headers["Content-Type"])
	}
	r = buildRequest("http://127.0.0.1:8787/api/event", "", "{}")
	if _, ok := r.Headers["Authorization"]; ok {
		t.Error("Authorization must be absent when no token is set")
	}
}

func TestSetAllowedCIDRs(t *testing.T) {
	defer SetAllowedCIDRs("")
	if err := SetAllowedCIDRs("172.20.0.0/16, 10.1.0.0/24"); err != nil {
		t.Fatal(err)
	}
	for _, u := range []string{"http://172.20.0.6:8787", "http://10.1.0.9", "http://localhost:1", "http://wrapped.local"} {
		if err := ValidateServiceURL(u); err != nil {
			t.Errorf("%s rejected: %v", u, err)
		}
	}
	for _, u := range []string{"http://192.168.1.2", "http://172.21.0.1", "http://10.2.0.1"} {
		if err := ValidateServiceURL(u); err == nil {
			t.Errorf("%s accepted after narrowing", u)
		}
	}
	// invalid input keeps the previous setting
	if err := SetAllowedCIDRs("not-a-cidr"); err == nil {
		t.Error("invalid CIDR accepted")
	}
	if err := ValidateServiceURL("http://172.20.0.6"); err != nil {
		t.Errorf("previous setting lost after bad config: %v", err)
	}
	// empty = default RFC1918
	if err := SetAllowedCIDRs(""); err != nil {
		t.Fatal(err)
	}
	if err := ValidateServiceURL("http://192.168.1.2"); err != nil {
		t.Errorf("default should allow RFC1918: %v", err)
	}
	if nets, _ := ParseCIDRs(" , "); len(nets) != 0 {
		t.Error("blank entries must be skipped")
	}
}

func TestValidateServiceURL(t *testing.T) {
	for _, u := range []string{"http://127.0.0.1:8787", "http://localhost:1", "https://wrapped.local/x", "http://LOCALHOST", "http://172.20.0.6:8787", "http://172.31.255.254/x", "http://10.0.0.1:8787", "http://192.168.1.20:8787"} {
		if err := ValidateServiceURL(u); err != nil {
			t.Errorf("%s rejected: %v", u, err)
		}
	}
	for _, u := range []string{"http://evil.example", "http://127.0.0.1.evil.example", "http://user@evil.example:80", "file:///etc/passwd", "ftp://localhost", "://bad", "http://[::1]:80", "http://172.32.0.1:8787", "http://100.64.0.1:8787", "http://8.8.8.8", "http://11.0.0.1:8787"} {
		if err := ValidateServiceURL(u); err == nil {
			t.Errorf("%s accepted", u)
		}
	}
}

// All three POST endpoints (event, events batch, users-list) must carry the bearer
// token when set and omit it when empty.
func TestAllPostsSendBearerToken(t *testing.T) {
	orig := httpSend
	defer func() { httpSend = orig }()
	var got []ndhost.HTTPRequest
	httpSend = func(r ndhost.HTTPRequest) (*ndhost.HTTPResponse, error) {
		got = append(got, r)
		return &ndhost.HTTPResponse{StatusCode: 200}, nil
	}
	calls := map[string]func(token string) error{
		"/api/event": func(tok string) error {
			return Event("http://wrapped.local:8787", tok, "alice", scrobble.PlayRecord{TrackID: "t1"})
		},
		"/api/events": func(tok string) error {
			_, err := Events("http://wrapped.local:8787", tok, []string{`{"username":"alice","trackId":"t1"}`})
			return err
		},
		"/api/users-list": func(tok string) error {
			return Users("http://wrapped.local:8787", tok, []UserInfo{{Username: "alice"}})
		},
	}
	for path, call := range calls {
		for _, tc := range []struct{ token, want string }{{"s3cret", "Bearer s3cret"}, {"", ""}} {
			got = nil
			if err := call(tc.token); err != nil {
				t.Fatalf("%s: %v", path, err)
			}
			if len(got) != 1 || got[0].URL != "http://wrapped.local:8787"+path {
				t.Fatalf("%s: unexpected requests %+v", path, got)
			}
			v, ok := got[0].Headers["Authorization"]
			if tc.want == "" && ok {
				t.Errorf("%s: Authorization present with empty token: %q", path, v)
			}
			if tc.want != "" && v != tc.want {
				t.Errorf("%s: Authorization = %q, want %q", path, v, tc.want)
			}
		}
	}
}
