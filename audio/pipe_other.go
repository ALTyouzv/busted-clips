//go:build !windows

package main

// pipeHandle is only real on Windows; elsewhere this lets the sink be tested.
type pipeHandle = uintptr
