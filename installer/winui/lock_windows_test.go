//go:build windows

package winui

import (
	"path/filepath"
	"syscall"
	"testing"
)

func TestLockInstallOnlyOnce(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "Programs", "Busted")
	if err := LockInstall(dir); err != nil {
		t.Fatalf("first lock: %v", err)
	}
	t.Cleanup(func() { syscall.CloseHandle(lockHandle) })
	if err := LockInstall(dir); err == nil || err.Error() != "Busted setup (or its uninstaller) is already running" {
		t.Fatalf("second lock should say setup is running, got %v", err)
	}
}
