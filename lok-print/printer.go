// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.

package main

import (
	"fmt"
	"net"
	"strconv"
	"time"
)

func addr(pr Printer) string {
	port := pr.Port
	if port == 0 {
		port = 9100
	}
	return net.JoinHostPort(pr.Host, strconv.Itoa(port))
}

// send writes the bytes to the printer's raw port (9100) and closes the connection.
func send(pr Printer, data []byte) error {
	conn, err := net.DialTimeout("tcp", addr(pr), 5*time.Second)
	if err != nil {
		return fmt.Errorf("cannot reach %s: %s", addr(pr), short(err))
	}
	defer conn.Close()
	_ = conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
	if _, err := conn.Write(data); err != nil {
		return fmt.Errorf("sending to %s failed: %s", addr(pr), short(err))
	}
	return nil
}

// reachable opens and closes a connection to the printer's port.
func reachable(pr Printer) error {
	conn, err := net.DialTimeout("tcp", addr(pr), 2*time.Second)
	if err != nil {
		return fmt.Errorf("cannot reach %s: %s", addr(pr), short(err))
	}
	return conn.Close()
}

// short keeps the useful end of a network error ("connection refused", "i/o timeout").
func short(err error) string {
	if op, ok := err.(*net.OpError); ok && op.Err != nil {
		return op.Err.Error()
	}
	return err.Error()
}
