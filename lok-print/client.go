// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.

package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// Printer as set on the Printers page.
type Printer struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Host       string `json:"host"`
	Port       int    `json:"port"`
	PaperWidth int    `json:"paperWidth"`
	Receipts   bool   `json:"receipts"`
	Kitchen    bool   `json:"kitchen"`
	OpenDrawer bool   `json:"openDrawer"`
	Copies     int    `json:"copies"`
	IsActive   bool   `json:"isActive"`
}

type Store struct {
	ID   string `json:"id"`
	Code string `json:"code"`
	Name string `json:"name"`
}

type RemoteConfig struct {
	AgentID  string    `json:"agentId"`
	Name     string    `json:"name"`
	Store    Store     `json:"store"`
	Printers []Printer `json:"printers"`
}

// Job is one slip for one printer. Image is a base64 PNG; a test page has none.
type Job struct {
	ID         string  `json:"id"`
	PrinterID  string  `json:"printerId"`
	Kind       string  `json:"kind"`
	Title      *string `json:"title"`
	Copies     int     `json:"copies"`
	OpenDrawer bool    `json:"openDrawer"`
	Image      *string `json:"image"`
}

type PrinterStatus struct {
	ID        string `json:"id"`
	Reachable bool   `json:"reachable"`
	Error     string `json:"error,omitempty"`
}

// APIError carries the server's status, so a 401 (unlinked) can stop the app.
type APIError struct {
	Status  int
	Message string
}

func (e *APIError) Error() string { return fmt.Sprintf("server %d: %s", e.Status, e.Message) }

type Client struct {
	Server string
	Key    string
	http   *http.Client
}

func NewClient(server, key string) *Client {
	return &Client{Server: strings.TrimRight(server, "/"), Key: key, http: &http.Client{Timeout: 40 * time.Second}}
}

func (c *Client) do(method, path string, body, out any) error {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, c.Server+path, rd)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "LOKPrint/"+Version)
	if c.Key != "" {
		req.Header.Set("Authorization", "Bearer "+c.Key)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	if res.StatusCode >= 300 {
		var e struct {
			Message any `json:"message"`
		}
		_ = json.Unmarshal(data, &e)
		msg := fmt.Sprint(e.Message)
		if e.Message == nil {
			msg = strings.TrimSpace(string(data))
		}
		return &APIError{Status: res.StatusCode, Message: msg}
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}

type PairResult struct {
	AgentID string `json:"agentId"`
	Key     string `json:"key"`
	Store   Store  `json:"store"`
}

func (c *Client) Pair(code, name, os string) (*PairResult, error) {
	var r PairResult
	err := c.do("POST", "/print-agent/pair", map[string]string{"code": code, "name": name, "version": Version, "os": os}, &r)
	return &r, err
}

func (c *Client) Config() (*RemoteConfig, error) {
	var r RemoteConfig
	return &r, c.do("GET", "/print-agent/config", nil, &r)
}

func (c *Client) Jobs(wait int) ([]Job, error) {
	var r []Job
	return r, c.do("GET", fmt.Sprintf("/print-agent/jobs?wait=%d", wait), nil, &r)
}

func (c *Client) Result(id string, ok bool, errMsg string) error {
	body := map[string]any{"ok": ok}
	if errMsg != "" {
		if len(errMsg) > 200 {
			errMsg = errMsg[:200]
		}
		body["error"] = errMsg
	}
	return c.do("POST", "/print-agent/jobs/"+id+"/result", body, nil)
}

func (c *Client) Status(os string, printers []PrinterStatus) error {
	return c.do("POST", "/print-agent/status", map[string]any{"version": Version, "os": os, "printers": printers}, nil)
}
