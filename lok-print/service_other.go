// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.

//go:build !windows

package main

import "errors"

func isWindowsService() bool { return false }
func runService()            {}
func installService() error {
	return errors.New("the service is for Windows; here use `lokprint run`")
}
func uninstallService() error { return installService() }
