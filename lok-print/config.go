// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.

package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
)

// DefaultServer is the POS API the app talks to; change it with `lokprint pair CODE --server URL`.
const DefaultServer = "https://pos.loklok.party/api/v1"

// Config is saved after pairing. The key is the app's own sign-in; keep the file private.
type Config struct {
	Server    string `json:"server"`
	Key       string `json:"key"`
	AgentID   string `json:"agentId"`
	StoreCode string `json:"storeCode"`
	StoreName string `json:"storeName"`
	Name      string `json:"name"`
}

// dataDir is C:\ProgramData\LOKPrint on Windows, ~/.lokprint elsewhere; LOKPRINT_DIR overrides it.
func dataDir() string {
	if d := os.Getenv("LOKPRINT_DIR"); d != "" {
		return d
	}
	if runtime.GOOS == "windows" {
		base := os.Getenv("ProgramData")
		if base == "" {
			base = `C:\ProgramData`
		}
		return filepath.Join(base, "LOKPrint")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".lokprint")
}

func configPath() string { return filepath.Join(dataDir(), "config.json") }

func loadConfig() (*Config, error) {
	b, err := os.ReadFile(configPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil, errors.New("not linked to a store yet: run `lokprint pair <6-digit code>` (make the code on the Printers page)")
	}
	if err != nil {
		return nil, err
	}
	var c Config
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, err
	}
	if c.Server == "" || c.Key == "" {
		return nil, errors.New("config is incomplete: pair again")
	}
	return &c, nil
}

func saveConfig(c *Config) error {
	if err := os.MkdirAll(dataDir(), 0o700); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(c, "", "  ")
	return os.WriteFile(configPath(), b, 0o600)
}
