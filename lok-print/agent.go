// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.

package main

import (
	"errors"
	"fmt"
	"log"
	"runtime"
	"sync"
	"time"
)

const osName = runtime.GOOS + "/" + runtime.GOARCH

// Agent collects the store's print jobs and prints them. It keeps running through network and printer problems.
type Agent struct {
	cfg    *Config
	client *Client
	log    *log.Logger

	mu       sync.Mutex
	remote   *RemoteConfig
	statuses map[string]PrinterStatus
	lastJob  string
	lastErr  string
	lastSeen time.Time
	printed  int
	failed   int
	unlinked bool
}

func NewAgent(cfg *Config, lg *log.Logger) *Agent {
	return &Agent{cfg: cfg, client: NewClient(cfg.Server, cfg.Key), log: lg, statuses: map[string]PrinterStatus{}}
}

// Run blocks until stop is closed.
func (a *Agent) Run(stop <-chan struct{}) {
	a.log.Printf("LOK Print %s started for %s (%s), server %s", Version, a.cfg.StoreCode, a.cfg.Name, a.cfg.Server)
	a.refreshConfig() // the printer list first, so the first check has something to check
	go a.loop(stop, 5*time.Minute, a.refreshConfig)
	go a.loop(stop, 30*time.Second, a.checkPrinters)
	backoff := time.Second
	for {
		select {
		case <-stop:
			a.log.Printf("stopped")
			return
		default:
		}
		if a.isUnlinked() {
			if !sleep(stop, time.Minute) {
				return
			}
			continue
		}
		jobs, err := a.client.Jobs(25)
		if err != nil {
			a.problem(err)
			if !sleep(stop, backoff) {
				return
			}
			if backoff < 30*time.Second {
				backoff *= 2
			}
			continue
		}
		backoff = time.Second
		a.seen()
		for _, j := range jobs {
			a.print(j)
		}
	}
}

func (a *Agent) loop(stop <-chan struct{}, every time.Duration, fn func()) {
	fn()
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			fn()
		}
	}
}

func (a *Agent) refreshConfig() {
	rc, err := a.client.Config()
	if err != nil {
		a.problem(err)
		return
	}
	a.mu.Lock()
	a.remote = rc
	a.mu.Unlock()
	a.seen()
}

// checkPrinters tries each switched-on printer's IP and tells the server.
func (a *Agent) checkPrinters() {
	rc := a.config()
	if rc == nil {
		return
	}
	var out []PrinterStatus
	for _, pr := range rc.Printers {
		if !pr.IsActive {
			continue
		}
		st := PrinterStatus{ID: pr.ID, Reachable: true}
		if err := reachable(pr); err != nil {
			st.Reachable, st.Error = false, err.Error()
		}
		out = append(out, st)
	}
	a.mu.Lock()
	for _, s := range out {
		a.statuses[s.ID] = s
	}
	a.mu.Unlock()
	if err := a.client.Status(osName, out); err != nil {
		a.problem(err)
	}
}

func (a *Agent) print(j Job) {
	pr, store, ok := a.printer(j.PrinterID)
	if !ok {
		a.refreshConfig() // a printer added a moment ago
		pr, store, ok = a.printer(j.PrinterID)
	}
	var err error
	if !ok {
		err = errors.New("printer not in this store's list")
	} else {
		var data []byte
		if data, err = slipBytes(j, pr, store, time.Now()); err == nil {
			err = send(pr, data)
		}
	}
	title := j.Kind
	if j.Title != nil {
		title = *j.Title
	}
	a.mu.Lock()
	if err == nil {
		a.printed++
		a.lastJob = fmt.Sprintf("%s: %s on %s", time.Now().Format("15:04:05"), title, pr.Name)
	} else {
		a.failed++
		a.lastJob = fmt.Sprintf("%s: %s failed: %s", time.Now().Format("15:04:05"), title, err)
	}
	a.mu.Unlock()
	if err == nil {
		a.log.Printf("printed %s (%s) on %s %s", j.ID, title, pr.Name, addr(pr))
	} else {
		a.log.Printf("FAILED %s (%s): %s", j.ID, title, err)
	}
	msg := ""
	if err != nil {
		msg = err.Error()
	}
	if rerr := a.client.Result(j.ID, err == nil, msg); rerr != nil {
		a.problem(rerr)
	}
}

func (a *Agent) printer(id string) (Printer, Store, bool) {
	rc := a.config()
	if rc == nil {
		return Printer{}, Store{}, false
	}
	for _, p := range rc.Printers {
		if p.ID == id {
			return p, rc.Store, true
		}
	}
	return Printer{}, rc.Store, false
}

func (a *Agent) config() *RemoteConfig {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.remote
}

func (a *Agent) seen() {
	a.mu.Lock()
	a.lastSeen, a.lastErr = time.Now(), ""
	a.mu.Unlock()
}

func (a *Agent) problem(err error) {
	var api *APIError
	a.mu.Lock()
	defer a.mu.Unlock()
	if errors.As(err, &api) && api.Status == 401 {
		if !a.unlinked {
			a.log.Printf("this app is no longer linked to the store: %s", api.Message)
		}
		a.unlinked = true
		a.lastErr = "Not linked any more: make a new code on the Printers page and run `lokprint pair CODE`"
		return
	}
	if a.lastErr != err.Error() {
		a.log.Printf("problem: %s", err)
	}
	a.lastErr = err.Error()
}

func (a *Agent) isUnlinked() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.unlinked
}

// sleep waits, returning false if stop came first.
func sleep(stop <-chan struct{}, d time.Duration) bool {
	select {
	case <-stop:
		return false
	case <-time.After(d):
		return true
	}
}
