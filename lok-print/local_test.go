// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.

package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestWhoamiTellsTheTillWhichPrintAppItIsNextTo(t *testing.T) {
	a := &Agent{cfg: &Config{Key: "secret-key", AgentID: "a1", StoreCode: "B008", Name: "COUNTER-1"}}
	mux := a.localMux()

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/whoami", nil))
	if rec.Code != 200 || rec.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("status %d, CORS %q", rec.Code, rec.Header().Get("Access-Control-Allow-Origin"))
	}
	var got map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got["agentId"] != "a1" || got["storeCode"] != "B008" || got["name"] != "COUNTER-1" {
		t.Fatalf("whoami = %v", got)
	}
	if _, leaked := got["key"]; leaked || rec.Body.String() == "" || contains(rec.Body.String(), "secret-key") {
		t.Fatal("whoami must not show the app's key")
	}

	pre := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodOptions, "/whoami", nil)
	req.Header.Set("Access-Control-Request-Private-Network", "true")
	mux.ServeHTTP(pre, req)
	if pre.Code != http.StatusNoContent || pre.Header().Get("Access-Control-Allow-Private-Network") != "true" {
		t.Fatalf("preflight: %d %q", pre.Code, pre.Header().Get("Access-Control-Allow-Private-Network"))
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
