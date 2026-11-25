//go:build windows

package main

import (
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

var (
	user32                         = syscall.NewLazyDLL("user32.dll")
	procGetForegroundWindow        = user32.NewProc("GetForegroundWindow")
	procGetWindowThreadProcessId   = user32.NewProc("GetWindowThreadProcessId")
	procGetWindowTextW             = user32.NewProc("GetWindowTextW")
	kernel32fg                     = syscall.NewLazyDLL("kernel32.dll")
	procQueryFullProcessImageNameW = kernel32fg.NewProc("QueryFullProcessImageNameW")
)

// foregroundApp tells which program is in front right now (the game, usually),
// so Busted can name the clip after it. Empty fields when it can't tell.
func foregroundApp() map[string]string {
	out := map[string]string{"exe": "", "title": ""}
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return out
	}
	buf := make([]uint16, 512)
	n, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n > 0 {
		out["title"] = syscall.UTF16ToString(buf[:n])
	}
	var pid uint32
	procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid == 0 {
		return out
	}
	const processQueryLimitedInformation = 0x1000
	h, err := syscall.OpenProcess(processQueryLimitedInformation, false, pid)
	if err != nil {
		return out
	}
	defer syscall.CloseHandle(h)
	name := make([]uint16, 1024)
	size := uint32(len(name))
	if r, _, _ := procQueryFullProcessImageNameW.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&name[0])), uintptr(unsafe.Pointer(&size))); r != 0 {
		out["exe"] = strings.ToLower(filepath.Base(syscall.UTF16ToString(name[:size])))
	}
	return out
}
