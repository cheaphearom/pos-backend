// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.

// LOK Print: links a store PC to the POS and prints the store's receipts and kitchen tickets on network printers
// (by IP, port 9100), with paper cut and cash drawer. Runs as a Windows service.
package main

import (
	"bufio"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// Version is set at build time (-ldflags "-X main.Version=1.0.0").
var Version = "0.1.0-dev"

const usage = `LOK Print %s - prints the POS's receipts and kitchen tickets on network printers.

  lokprint pair CODE [--server URL] [--name PC-NAME]
        Link this PC to a store. Make the 6-digit code on the POS admin: Printers -> Connect print app.
  lokprint install      Install and start the Windows service (run as administrator). Starts with Windows.
  lokprint uninstall    Stop and remove the Windows service.
  lokprint run          Run in this window (for a quick try; Ctrl+C stops).
  lokprint test         Print a test page on every switched-on printer of the store, straight from this PC.
  lokprint status       Show the status (also at http://127.0.0.1:17800).
  lokprint version

Files: %s
`

func main() {
	if isWindowsService() {
		runService()
		return
	}
	args := os.Args[1:]
	if len(args) == 0 {
		interactive()
		return
	}
	var err error
	switch args[0] {
	case "pair":
		err = cmdPair(args[1:])
	case "install":
		err = installService()
	case "uninstall":
		err = uninstallService()
	case "run":
		err = cmdRun()
	case "test":
		err = cmdTest()
	case "status":
		err = cmdStatus()
	case "version", "--version", "-v":
		fmt.Println("LOK Print", Version)
	default:
		fmt.Printf(usage, Version, dataDir())
		if args[0] != "help" && args[0] != "--help" && args[0] != "-h" {
			os.Exit(2)
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "Error:", err)
		os.Exit(1)
	}
}

// interactive: double-clicked. Asks for the code if not linked yet, then says what to do next.
func interactive() {
	fmt.Printf(usage, Version, dataDir())
	if _, err := loadConfig(); err != nil {
		fmt.Print("\nThis PC is not linked to a store yet.\nType the 6-digit code from the Printers page (or press Enter to stop): ")
		code, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		code = strings.TrimSpace(code)
		if code != "" {
			if err := cmdPair([]string{code}); err != nil {
				fmt.Println("Error:", err)
			}
		}
	} else {
		_ = cmdStatus()
	}
	fmt.Print("\nPress Enter to close.")
	_, _ = bufio.NewReader(os.Stdin).ReadString('\n')
}

func cmdPair(args []string) error {
	fs := flag.NewFlagSet("pair", flag.ContinueOnError)
	server := fs.String("server", "", "POS API address, e.g. https://pos.example.com/api/v1")
	host, _ := os.Hostname()
	name := fs.String("name", host, "name shown on the Printers page")
	var code string
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		code, args = args[0], args[1:]
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	if code == "" && fs.NArg() > 0 {
		code = fs.Arg(0)
	}
	code = strings.ReplaceAll(strings.TrimSpace(code), " ", "")
	if len(code) != 6 {
		return fmt.Errorf("the code is 6 digits")
	}
	srv := *server
	if srv == "" {
		if old, err := loadConfig(); err == nil {
			srv = old.Server
		} else {
			srv = DefaultServer
		}
	}
	if *name == "" {
		*name = "Store PC"
	}
	r, err := NewClient(srv, "").Pair(code, *name, osName)
	if err != nil {
		return err
	}
	cfg := &Config{Server: strings.TrimRight(srv, "/"), Key: r.Key, AgentID: r.AgentID, StoreCode: r.Store.Code, StoreName: r.Store.Name, Name: *name}
	if err := saveConfig(cfg); err != nil {
		return fmt.Errorf("linked, but could not save %s: %w", configPath(), err)
	}
	fmt.Printf("Linked to %s %s as \"%s\".\n", r.Store.Code, r.Store.Name, *name)
	fmt.Println("Next: run `lokprint install` as administrator (or restart the LOK Print service if it is installed).")
	return nil
}

func cmdRun() error {
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	lg := newLogger(true)
	a := NewAgent(cfg, lg)
	a.serveLocal()
	stop := make(chan struct{})
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	go func() { <-sig; close(stop) }()
	a.Run(stop)
	return nil
}

func cmdTest() error {
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	rc, err := NewClient(cfg.Server, cfg.Key).Config()
	if err != nil {
		return err
	}
	n := 0
	for _, pr := range rc.Printers {
		if !pr.IsActive {
			continue
		}
		n++
		data, _ := slipBytes(Job{Kind: "TEST", Copies: 1}, pr, rc.Store, time.Now())
		if err := send(pr, data); err != nil {
			fmt.Printf("  %-20s %-22s FAILED: %s\n", pr.Name, addr(pr), err)
		} else {
			fmt.Printf("  %-20s %-22s printed\n", pr.Name, addr(pr))
		}
	}
	if n == 0 {
		fmt.Println("This store has no switched-on printers. Add them on the Printers page.")
	}
	return nil
}

func cmdStatus() error {
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	fmt.Printf("\nLinked to %s %s as \"%s\" (server %s)\n", cfg.StoreCode, cfg.StoreName, cfg.Name, cfg.Server)
	c := &http.Client{Timeout: 2 * time.Second}
	res, err := c.Get("http://" + LocalAddr + "/status")
	if err != nil {
		fmt.Println("The LOK Print service is not running. Start it with `lokprint install` (or `lokprint run`).")
		return nil
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	fmt.Println(string(b))
	return nil
}

// newLogger writes to lokprint.log in the data folder (restarted when over 5 MB), and to the window when asked.
func newLogger(console bool) *log.Logger {
	_ = os.MkdirAll(dataDir(), 0o700)
	path := filepath.Join(dataDir(), "lokprint.log")
	if st, err := os.Stat(path); err == nil && st.Size() > 5<<20 {
		_ = os.Rename(path, path+".old")
	}
	var w io.Writer = io.Discard
	if f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
		w = f
	}
	if console {
		w = io.MultiWriter(w, os.Stdout)
	}
	return log.New(w, "", log.LstdFlags)
}
