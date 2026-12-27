// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.

package main

import (
	"encoding/json"
	"fmt"
	"html"
	"net"
	"net/http"
	"strings"
	"time"
)

// LocalAddr is the status page on the PC itself (not reachable from other PCs).
const LocalAddr = "127.0.0.1:17800"

type statusView struct {
	Version   string          `json:"version"`
	Store     string          `json:"store"`
	Name      string          `json:"name"`
	Server    string          `json:"server"`
	Connected bool            `json:"connected"`
	LastSeen  string          `json:"lastSeen"`
	Problem   string          `json:"problem"`
	Printed   int             `json:"printed"`
	Failed    int             `json:"failed"`
	LastJob   string          `json:"lastJob"`
	Printers  []printerStatus `json:"printers"`
}
type printerStatus struct {
	Name      string `json:"name"`
	Address   string `json:"address"`
	Paper     int    `json:"paper"`
	Active    bool   `json:"active"`
	Reachable *bool  `json:"reachable"`
	Error     string `json:"error,omitempty"`
}

func (a *Agent) view() statusView {
	a.mu.Lock()
	defer a.mu.Unlock()
	v := statusView{Version: Version, Store: a.cfg.StoreCode + " " + a.cfg.StoreName, Name: a.cfg.Name, Server: a.cfg.Server,
		Connected: !a.lastSeen.IsZero() && time.Since(a.lastSeen) < 90*time.Second && !a.unlinked, Problem: a.lastErr,
		Printed: a.printed, Failed: a.failed, LastJob: a.lastJob}
	if !a.lastSeen.IsZero() {
		v.LastSeen = a.lastSeen.Format("2006-01-02 15:04:05")
	}
	if a.remote != nil {
		for _, p := range a.remote.Printers {
			ps := printerStatus{Name: p.Name, Address: addr(p), Paper: p.PaperWidth, Active: p.IsActive}
			if s, ok := a.statuses[p.ID]; ok && p.IsActive {
				r := s.Reachable
				ps.Reachable, ps.Error = &r, s.Error
			}
			v.Printers = append(v.Printers, ps)
		}
	}
	return v
}

type whoamiView struct {
	AgentID   string `json:"agentId"`
	StoreCode string `json:"storeCode"`
	Name      string `json:"name"`
	Version   string `json:"version"`
}

func (a *Agent) whoami() whoamiView {
	a.mu.Lock()
	defer a.mu.Unlock()
	return whoamiView{AgentID: a.cfg.AgentID, StoreCode: a.cfg.StoreCode, Name: a.cfg.Name, Version: Version}
}

// serveLocal runs the status page; if the port is busy (another copy running) it just logs.
func (a *Agent) serveLocal() {
	mux := a.localMux()
	ln, err := net.Listen("tcp", LocalAddr)
	if err != nil {
		a.log.Printf("status page not started (%s): %s", LocalAddr, err)
		return
	}
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(ln) }()
}

// localMux serves the status page, its JSON and /whoami.
func (a *Agent) localMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/status", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(a.view())
	})
	// /whoami tells the POS till on this PC which print app it runs next to, so the till prints receipts on this PC's
	// cashier printer (set on the Printers page). Only ids and names: no key. Browsers ask first (CORS and
	// Private Network Access preflight), so answer those too.
	mux.HandleFunc("/whoami", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
		w.Header().Set("Access-Control-Allow-Private-Network", "true")
		w.Header().Set("Cache-Control", "no-store")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(a.whoami())
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprint(w, statusHTML(a.view()))
	})
	return mux
}

func statusHTML(v statusView) string {
	e := html.EscapeString
	state, colour := "Connected", "#16a34a"
	if !v.Connected {
		state, colour = "Not connected", "#dc2626"
	}
	var rows strings.Builder
	for _, p := range v.Printers {
		st := `<span style="color:#64748b">checking…</span>`
		switch {
		case !p.Active:
			st = `<span style="color:#64748b">switched off</span>`
		case p.Reachable != nil && *p.Reachable:
			st = `<span style="color:#16a34a">● reachable</span>`
		case p.Reachable != nil:
			st = `<span style="color:#dc2626">● ` + e(p.Error) + `</span>`
		}
		fmt.Fprintf(&rows, "<tr><td>%s</td><td><code>%s</code></td><td>%d mm</td><td>%s</td></tr>", e(p.Name), e(p.Address), p.Paper, st)
	}
	problem := ""
	if v.Problem != "" {
		problem = `<p class="bad">` + e(v.Problem) + `</p>`
	}
	return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="10"><title>LOK Print</title>
<style>body{font:15px system-ui,sans-serif;margin:32px;color:#0f172a;background:#f4f6fb}main{max-width:760px;background:#fff;border-radius:14px;padding:24px 28px;box-shadow:0 2px 10px #0001}
h1{margin:0 0 4px}table{border-collapse:collapse;width:100%;margin-top:12px}td,th{text-align:left;padding:8px;border-bottom:1px solid #e2e8f0}.muted{color:#64748b}.bad{color:#dc2626;font-weight:600}</style></head>
<body><main><h1>LOK Print</h1><div class="muted">Version ` + e(v.Version) + ` · ` + e(v.Name) + `</div>
<p><b>Store:</b> ` + e(v.Store) + `<br><b>Server:</b> <span style="color:` + colour + `;font-weight:700">` + state + `</span> <span class="muted">(last contact ` + e(v.LastSeen) + `)</span></p>` + problem + `
<p><b>Printed:</b> ` + fmt.Sprint(v.Printed) + ` · <b>Failed:</b> ` + fmt.Sprint(v.Failed) + `<br><span class="muted">` + e(v.LastJob) + `</span></p>
<table><tr><th>Printer</th><th>Address</th><th>Paper</th><th>Status</th></tr>` + rows.String() + `</table>
<p class="muted">Printers are set on the Printers page of the POS admin. This page refreshes every 10 seconds.</p></main></body></html>`
}
