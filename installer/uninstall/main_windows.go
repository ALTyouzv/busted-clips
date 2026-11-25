//go:build windows

// Busted uninstaller. Removes the app, shortcuts and the Apps & features
// entry. Your clips (Videos\Busted) are never touched.
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"busted-installer/winui"
)

func main() {
	p := winui.GetPaths()
	// Same lock as setup: never remove Busted while a setup is replacing it.
	if err := winui.LockInstall(p.InstallDir); err != nil {
		winui.MessageBox("Remove Busted", "Can't remove Busted right now: "+err.Error()+".\nNothing was changed.", winui.MB_ICONERROR)
		return
	}
	if !winui.Ask("Remove Busted", "Remove Busted from this PC?\n\nYour clips and recordings in Videos\\Busted will NOT be deleted.") {
		return
	}
	if !winui.AskBustedToQuit(filepath.Join(p.InstallDir, "Busted.exe"), 2*time.Minute) {
		if !winui.Ask("Remove Busted", "Busted is still busy (saving a video?).\n\nClose it anyway? Something it was saving could be lost.") {
			return
		}
		winui.StopBusted()
	}
	// Delete the files first, and only remove the Apps & features entry once
	// that worked, so a failed removal can simply be run again.
	if err := removeInstall(p.InstallDir); err != nil {
		winui.MessageBox("Remove Busted", "Busted could not be fully removed:\n\n"+err.Error()+"\n\nClose Busted (and anything using its folder) and try again.", winui.MB_ICONERROR)
		return
	}
	os.Remove(p.StartMenu)
	os.Remove(p.Desktop)
	winui.Hidden("reg", "delete", winui.UninstallKey, "/f")
	for _, name := range []string{"Busted", "electron.app.Busted"} {
		winui.Hidden("reg", "delete", `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, "/v", name, "/f")
	}
	if winui.Ask("Remove Busted", "Also delete Busted's settings?\n\n(Choose No if you might install it again.)") {
		os.RemoveAll(p.AppData)
	}
	winui.MessageBox("Remove Busted", "Busted was removed. Bye! 👋", winui.MB_ICONINFO)
}

// removeInstall deletes Busted's folder with file APIs (no command line).
// This program usually runs from inside that folder: a running .exe can't be
// deleted but can be moved, so it first moves itself out (temp folder, or next
// to the folder: same drive, so that always works). If deleting then fails, it
// moves itself back so the Apps & features entry can run it again.
func removeInstall(dir string) error {
	self, _ := os.Executable()
	return removeInstallFrom(dir, self, []string{os.TempDir(), filepath.Dir(dir)})
}

func removeInstallFrom(dir, self string, moveTo []string) error {
	st, err := os.Lstat(dir)
	if os.IsNotExist(err) {
		return nil // already gone
	}
	if err != nil {
		return err
	}
	// Only a real folder that looks like Busted's: never a link to somewhere else.
	if st.Mode()&os.ModeSymlink != 0 || st.Mode()&os.ModeIrregular != 0 || !st.IsDir() {
		return fmt.Errorf("%s is not a normal folder, so it was left alone", dir)
	}
	// Left empty by an earlier try: removing an empty folder can't lose anything.
	if names, err := os.ReadDir(dir); err == nil && len(names) == 0 {
		return os.Remove(dir)
	}
	looksLikeBusted := false
	for _, m := range []string{filepath.Join("resources", "app", "package.json"), "Busted.exe", "uninstall.exe"} {
		if _, err := os.Stat(filepath.Join(dir, m)); err == nil {
			looksLikeBusted = true
		}
	}
	if !looksLikeBusted {
		return fmt.Errorf("%s does not look like Busted's folder, so it was left alone", dir)
	}
	moved := ""
	if self != "" && strings.HasPrefix(strings.ToLower(self), strings.ToLower(dir)+string(os.PathSeparator)) {
		name := fmt.Sprintf("busted-uninstall-%d.exe", time.Now().UnixNano())
		for _, d := range moveTo {
			if os.Rename(self, filepath.Join(d, name)) == nil {
				moved = filepath.Join(d, name)
				break
			}
		}
		if moved == "" {
			return fmt.Errorf("the uninstaller could not move itself out of %s", dir)
		}
	}
	err = removeAllButMarker(dir)
	if err == nil {
		err = os.RemoveAll(dir) // the marker, then the folder itself
	}
	if err != nil && moved != "" {
		// Put the uninstaller back so Apps & features can run it again.
		if os.MkdirAll(filepath.Dir(self), 0o755) != nil || restore(moved, self) != nil {
			return fmt.Errorf("%v\n\nTo try again, run %s", err, moved)
		}
	}
	return err
}

// restore puts the moved uninstaller back (a variable so tests can make it fail).
var restore = os.Rename

// removeAllButMarker deletes everything in dir except Busted.exe, which goes
// last: if something can't be deleted, the folder still shows it is Busted's,
// so running the uninstaller again (from anywhere) is accepted.
func removeAllButMarker(dir string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var first error
	for _, e := range entries {
		if strings.EqualFold(e.Name(), "Busted.exe") {
			continue
		}
		if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil && first == nil {
			first = err
		}
	}
	return first
}
