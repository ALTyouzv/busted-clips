//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func write(t *testing.T, f string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestRemoveInstallDeletesBustedFolder(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "Busted")
	write(t, filepath.Join(dir, "resources", "app", "package.json"))
	write(t, filepath.Join(dir, "Busted.exe"))
	if err := removeInstall(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("folder still there: %v", err)
	}
}

func TestRemoveInstallMissingIsFine(t *testing.T) {
	if err := removeInstall(filepath.Join(t.TempDir(), "nope")); err != nil {
		t.Fatal(err)
	}
}

func TestRemoveInstallRefusesOtherFolder(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "Busted")
	write(t, filepath.Join(dir, "important.txt"))
	if err := removeInstall(dir); err == nil {
		t.Fatal("deleted a folder that is not Busted's")
	}
	if _, err := os.Stat(filepath.Join(dir, "important.txt")); err != nil {
		t.Fatal("file was deleted")
	}
}

func TestRemoveInstallRefusesJunction(t *testing.T) {
	base := t.TempDir()
	target := filepath.Join(base, "real")
	write(t, filepath.Join(target, "Busted.exe"))
	write(t, filepath.Join(target, "keep.txt"))
	link := filepath.Join(base, "Busted")
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
		t.Skipf("can't make a junction here: %v %s", err, out)
	}
	if err := removeInstall(link); err == nil {
		t.Fatal("followed a junction")
	}
	if _, err := os.Stat(filepath.Join(target, "keep.txt")); err != nil {
		t.Fatal("file behind the junction was deleted")
	}
}

// Running from inside the folder: it moves itself out, then the folder is gone.
func TestRemoveInstallMovesItselfOut(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "Busted")
	self := filepath.Join(dir, "uninstall.exe")
	write(t, filepath.Join(dir, "Busted.exe"))
	write(t, self)
	out := filepath.Join(base, "tmp")
	os.MkdirAll(out, 0o755)
	if err := removeInstallFrom(dir, self, []string{out}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("folder still there")
	}
	if m, _ := os.ReadDir(out); len(m) != 1 {
		t.Fatal("the uninstaller was not moved out")
	}
}

// It can't move itself out: nothing is deleted and it says so.
func TestRemoveInstallCantMove(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "Busted")
	self := filepath.Join(dir, "uninstall.exe")
	write(t, filepath.Join(dir, "Busted.exe"))
	write(t, self)
	if err := removeInstallFrom(dir, self, []string{filepath.Join(dir, "no", "such", "place")}); err == nil {
		t.Fatal("reported success")
	}
	if _, err := os.Stat(filepath.Join(dir, "Busted.exe")); err != nil {
		t.Fatal("deleted files although it could not finish")
	}
}

// Deleting fails (a file is in use): the uninstaller is put back for a retry.
func TestRemoveInstallFailsAndPutsItselfBack(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "Busted")
	self := filepath.Join(dir, "uninstall.exe")
	busy := filepath.Join(dir, "resources", "busy.dll")
	write(t, filepath.Join(dir, "other.dll"))
	write(t, filepath.Join(dir, "Busted.exe"))
	write(t, self)
	write(t, busy)
	p, _ := syscall.UTF16PtrFromString(busy)
	h, err := syscall.CreateFile(p, syscall.GENERIC_READ, 0 /* no sharing: can't be deleted */, nil, syscall.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(base, "tmp")
	os.MkdirAll(out, 0o755)
	if err := removeInstallFrom(dir, self, []string{out}); err == nil {
		syscall.CloseHandle(h)
		t.Fatal("reported success although a file could not be deleted")
	}
	// Deleting really ran (so the move out had worked): other files are gone, Busted.exe stays as the marker...
	if _, err := os.Stat(filepath.Join(dir, "other.dll")); !os.IsNotExist(err) {
		t.Fatal("deleting never started")
	}
	if _, err := os.Stat(filepath.Join(dir, "Busted.exe")); err != nil {
		t.Fatal("the marker was deleted before the rest")
	}
	// ...and the uninstaller is back where Apps & features expects it.
	if _, err := os.Stat(self); err != nil {
		t.Fatal("the uninstaller was not put back, so it can't be run again")
	}
	if m, _ := os.ReadDir(out); len(m) != 0 {
		t.Fatal("a moved copy was left behind")
	}
	// The file is free again: running it again finishes the job.
	syscall.CloseHandle(h)
	if err := removeInstallFrom(dir, self, []string{out}); err != nil {
		t.Fatalf("retry failed: %v", err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("folder still there after the retry")
	}
}

// Putting the uninstaller back fails too: the moved copy it names can finish the job later.
func TestRemoveInstallRestoreFailsRetryFromMovedCopy(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "Busted")
	self := filepath.Join(dir, "uninstall.exe")
	busy := filepath.Join(dir, "busy.dll")
	write(t, filepath.Join(dir, "resources", "app", "package.json"))
	write(t, filepath.Join(dir, "Busted.exe"))
	write(t, self)
	write(t, busy)
	p, _ := syscall.UTF16PtrFromString(busy)
	h, err := syscall.CreateFile(p, syscall.GENERIC_READ, 0, nil, syscall.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(base, "tmp")
	os.MkdirAll(out, 0o755)
	restore = func(string, string) error { return os.ErrPermission }
	defer func() { restore = os.Rename }()
	err = removeInstallFrom(dir, self, []string{out})
	syscall.CloseHandle(h)
	if err == nil || !strings.Contains(err.Error(), out) {
		t.Fatalf("the error should name the moved copy: %v", err)
	}
	m, _ := os.ReadDir(out)
	if len(m) != 1 {
		t.Fatal("no moved copy")
	}
	moved := filepath.Join(out, m[0].Name())
	// package.json is gone now; Busted.exe still marks the folder, so the retry is accepted.
	if err := removeInstallFrom(dir, moved, []string{out}); err != nil {
		t.Fatalf("retry from the moved copy failed: %v", err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("folder still there after the retry")
	}
}

// holdDir keeps the folder itself open without delete sharing: its files can go, the folder can't.
func holdDir(t *testing.T, dir string) syscall.Handle {
	t.Helper()
	p, _ := syscall.UTF16PtrFromString(dir)
	h, err := syscall.CreateFile(p, syscall.GENERIC_READ, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil,
		syscall.OPEN_EXISTING, syscall.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

// The very last step (removing the folder itself) fails: the uninstaller is put back and a retry finishes.
func TestRemoveInstallFinalStepFailsPutsBack(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "Busted")
	self := filepath.Join(dir, "uninstall.exe")
	write(t, filepath.Join(dir, "Busted.exe"))
	write(t, self)
	out := filepath.Join(base, "tmp")
	os.MkdirAll(out, 0o755)
	h := holdDir(t, dir)
	err := removeInstallFrom(dir, self, []string{out})
	if err == nil {
		syscall.CloseHandle(h)
		t.Fatal("reported success although the folder is still there")
	}
	if _, err := os.Stat(filepath.Join(dir, "Busted.exe")); !os.IsNotExist(err) {
		syscall.CloseHandle(h)
		t.Fatal("never reached the last step (Busted.exe still there)")
	}
	if _, err := os.Stat(self); err != nil {
		syscall.CloseHandle(h)
		t.Fatal("the uninstaller was not put back")
	}
	syscall.CloseHandle(h)
	if err := removeInstallFrom(dir, self, []string{out}); err != nil {
		t.Fatalf("retry failed: %v", err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("folder still there after the retry")
	}
}

// Same, but putting it back fails too: the moved copy named in the error finishes the (now empty) folder.
func TestRemoveInstallFinalStepFailsRetryFromMovedCopy(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "Busted")
	self := filepath.Join(dir, "uninstall.exe")
	write(t, filepath.Join(dir, "Busted.exe"))
	write(t, self)
	out := filepath.Join(base, "tmp")
	os.MkdirAll(out, 0o755)
	restore = func(string, string) error { return os.ErrPermission }
	defer func() { restore = os.Rename }()
	h := holdDir(t, dir)
	err := removeInstallFrom(dir, self, []string{out})
	syscall.CloseHandle(h)
	if names, err2 := os.ReadDir(dir); err2 != nil || len(names) != 0 {
		t.Fatalf("expected an empty folder left: %v, %d entries", err2, len(names))
	}
	m, err2 := os.ReadDir(out)
	if err2 != nil || len(m) != 1 {
		t.Fatalf("no moved copy: %v", err2)
	}
	moved := filepath.Join(out, m[0].Name())
	if err == nil || !strings.Contains(err.Error(), moved) {
		t.Fatalf("the error should name the moved copy %s: %v", moved, err)
	}
	if err := removeInstallFrom(dir, moved, []string{out}); err != nil {
		t.Fatalf("retry from the moved copy failed: %v", err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("folder still there after the retry")
	}
}

// An empty folder at the install path is removed, but a non-empty foreign one is still left alone.
func TestRemoveInstallEmptyFolder(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "Busted")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := removeInstallFrom(dir, "", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("empty folder still there")
	}
}
