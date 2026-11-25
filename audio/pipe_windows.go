//go:build windows

package main

import "syscall"

type pipeHandle = syscall.Handle
