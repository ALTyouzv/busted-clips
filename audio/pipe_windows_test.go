//go:build windows

package main

import (
	"crypto/rand"
	"encoding/hex"
	"os"
	"strings"
	"syscall"
	"testing"
	"unsafe"
)

var (
	procGetSecurityInfo = advapi32.NewProc("GetSecurityInfo")
	procSDToString      = advapi32.NewProc("ConvertSecurityDescriptorToStringSecurityDescriptorW")
)

func testPipeName(t *testing.T) string {
	b := make([]byte, 8)
	rand.Read(b)
	return `\\.\pipe\busted-test-` + hex.EncodeToString(b)
}

// The pipe's access list allows only the current user: no Everyone, no other accounts.
func TestPipeOnlyCurrentUser(t *testing.T) {
	h, err := createPipe(testPipeName(t))
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(h)
	var sd uintptr
	// SE_KERNEL_OBJECT = 6, DACL_SECURITY_INFORMATION = 4
	if r, _, e := procGetSecurityInfo.Call(uintptr(h), 6, 4, 0, 0, 0, 0, uintptr(unsafe.Pointer(&sd))); r != 0 {
		t.Fatalf("GetSecurityInfo: %v", e)
	}
	defer procLocalFree.Call(sd)
	var str *uint16
	if r, _, e := procSDToString.Call(sd, 1, 4, uintptr(unsafe.Pointer(&str)), 0); r == 0 {
		t.Fatalf("to string: %v", e)
	}
	defer procLocalFree.Call(uintptr(unsafe.Pointer(str)))
	sddl := syscall.UTF16ToString(unsafe.Slice(str, 512))
	tok, _ := syscall.OpenCurrentProcessToken()
	defer tok.Close()
	u, _ := tok.GetTokenUser()
	me, _ := u.User.Sid.String()
	t.Logf("pipe DACL: %s", sddl)
	if !strings.HasPrefix(sddl, "D:P") || strings.Count(sddl, "(A;") != 1 || !strings.Contains(sddl, me) {
		t.Fatalf("pipe is not limited to the current user: %s", sddl)
	}
	for _, bad := range []string{";WD)", ";BU)", ";AU)", ";AN)"} {
		if strings.Contains(sddl, bad) {
			t.Fatalf("pipe allows %s: %s", bad, sddl)
		}
	}
}

// FILE_FLAG_FIRST_PIPE_INSTANCE on its own: with the same settings and room
// for a second instance, joining works without the flag and fails with it.
func TestFirstInstanceFlag(t *testing.T) {
	name := testPipeName(t)
	h1, err := makePipe(name, 3, false) // "someone" made it first
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(h1)
	h2, err := makePipe(name, 3, false)
	if err != nil {
		t.Fatalf("without the flag a second instance should be allowed: %v", err)
	}
	defer syscall.CloseHandle(h2)
	if h3, err := makePipe(name, 3, true); err == nil {
		syscall.CloseHandle(h3)
		t.Fatal("with the flag, joining an existing pipe was allowed")
	}
}

// And the real createPipe refuses a name that already exists.
func TestPipeRefusesExistingName(t *testing.T) {
	name := testPipeName(t)
	h1, err := makePipe(name, 1, false)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(h1)
	if h, err := createPipe(name); err == nil {
		syscall.CloseHandle(h)
		t.Fatal("createPipe joined a pipe someone else made first")
	}
}

// The real reader (same user, like ffmpeg) can still connect and read.
func TestPipeOwnerCanRead(t *testing.T) {
	name := testPipeName(t)
	h, err := createPipe(name)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(h)
	got := make(chan string, 1)
	go func() {
		f, err := os.Open(name)
		if err != nil {
			got <- "open: " + err.Error()
			return
		}
		defer f.Close()
		b := make([]byte, 5)
		n, _ := f.Read(b)
		got <- string(b[:n])
	}()
	if err := connectPipe(h); err != nil {
		t.Fatal(err)
	}
	var n uint32
	if err := syscall.WriteFile(h, []byte("hello"), &n, nil); err != nil {
		t.Fatal(err)
	}
	if s := <-got; s != "hello" {
		t.Fatalf("reader got %q", s)
	}
}
