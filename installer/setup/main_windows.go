//go:build windows

// Busted setup: one file that installs Busted for the current user
// (no admin needed), adds Start menu + desktop shortcuts and an
// "Apps & features" entry, then opens Busted.
package main

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"busted-installer/winui"
)

//go:embed payload.zip
var payload []byte

var version = "1.0.0"

func main() {
	p := winui.GetPaths()
	if err := winui.LockInstall(p.InstallDir); err != nil {
		winui.MessageBox("Busted setup", "Setup can't start: "+err.Error()+".\nNothing was changed.", winui.MB_ICONERROR)
		return
	}
	if !winui.Ask("Busted setup", fmt.Sprintf("Install Busted %s on this PC?\n\nIt installs just for you, no admin needed.\nIf Busted is running it will be closed first.", version)) {
		return
	}
	// 0. A past install that stopped between its two renames left the last
	//    Busted that worked in ".old" and nothing in the install folder: put
	//    it back now, before anything else can fail (a rename, no disk space needed).
	old := p.InstallDir + ".old"
	if _, err := os.Stat(old); err != nil && !os.IsNotExist(err) {
		winui.MessageBox("Busted setup", fmt.Sprintf("Can't check the Busted folder (%v). Nothing was changed.", err), winui.MB_ICONERROR)
		return
	} else if err == nil {
		if _, err := os.Stat(p.InstallDir); os.IsNotExist(err) {
			if err := os.Rename(old, p.InstallDir); err != nil {
				winui.MessageBox("Busted setup", fmt.Sprintf("A past install did not finish, and your Busted is in %s.\nCould not move it back (%v). Nothing was changed.", old, err), winui.MB_ICONERROR)
				return
			}
		} else if err != nil {
			winui.MessageBox("Busted setup", fmt.Sprintf("Can't check the Busted folder (%v). Nothing was changed.", err), winui.MB_ICONERROR)
			return
		}
	}
	var warnings []string
	err := winui.RunWithProgress(func(set func(string)) error {
		// 1. Unpack the new version NEXT TO the old one, and check it, before
		//    touching anything: if this fails, the old Busted still works.
		staging := p.InstallDir + ".new"
		os.RemoveAll(staging)
		if err := os.MkdirAll(staging, 0o755); err != nil {
			return err
		}
		zr, err := zip.NewReader(bytes.NewReader(payload), int64(len(payload)))
		if err != nil {
			return err
		}
		var total, doneBytes int64
		for _, f := range zr.File {
			total += int64(f.UncompressedSize64)
		}
		last := -1
		for _, f := range zr.File {
			if err := extract(f, staging, func(n int64) {
				doneBytes += n
				if pct := int(doneBytes * 100 / max64(total, 1)); pct != last {
					last = pct
					set(fmt.Sprintf("Unpacking Busted…  %d%%", pct))
				}
			}); err != nil {
				os.RemoveAll(staging)
				return err
			}
		}
		for _, must := range []string{"Busted.exe", filepath.Join("resources", "app", "main.js"), filepath.Join("resources", "ffmpeg", "ffmpeg.exe")} {
			if st, err := os.Stat(filepath.Join(staging, must)); err != nil || st.Size() == 0 {
				os.RemoveAll(staging)
				return fmt.Errorf("the download looks broken (%s is missing). Nothing was changed", must)
			}
		}

		// 2. Ask Busted to close by itself: it finishes saving clips and
		//    recordings first. Force it only if you say so.
		set("Closing Busted (it finishes saving first)…")
		if !winui.AskBustedToQuit(filepath.Join(staging, "Busted.exe"), 2*time.Minute) {
			if !winui.Ask("Busted setup", "Busted is still busy (saving a video?).\n\nClose it anyway? Something it was saving could be lost.\nChoose No to stop the install and try again later.") {
				os.RemoveAll(staging)
				return fmt.Errorf("install stopped, nothing was changed. Try again when Busted has finished saving")
			}
			winui.StopBusted()
		}

		// 3. Swap folders; if that fails, put the old version back.
		set("Installing Busted…")
		// Busted is in place (restored above if needed), so a ".old" folder
		// here is only a leftover of a finished install.
		if _, err := os.Stat(old); err == nil {
			if err := os.RemoveAll(old); err != nil {
				os.RemoveAll(staging)
				return fmt.Errorf("could not remove the leftover folder %s (%v). Nothing was changed", old, err)
			}
		}
		hadOld := false
		if _, err := os.Stat(p.InstallDir); err == nil {
			var mvErr error
			for i := 0; i < 8; i++ {
				if mvErr = os.Rename(p.InstallDir, old); mvErr == nil {
					break
				}
				time.Sleep(time.Second) // files still in use for a moment
			}
			if mvErr != nil {
				os.RemoveAll(staging)
				return fmt.Errorf("the old Busted is still in use (%v). Close it and try again. Nothing was changed", mvErr)
			}
			hadOld = true
		}
		if err := os.Rename(staging, p.InstallDir); err != nil {
			os.RemoveAll(staging)
			if hadOld {
				if rbErr := os.Rename(old, p.InstallDir); rbErr != nil { // roll back
					return fmt.Errorf("could not put the new version in place (%v), and could not move your old Busted back (%v). It is in %s: run setup again to fix it", err, rbErr, old)
				}
				return fmt.Errorf("could not put the new version in place (%v). Your old Busted was kept", err)
			}
			return fmt.Errorf("could not put the new version in place (%v)", err)
		}
		if hadOld {
			os.RemoveAll(old)
		}

		set("Adding shortcuts…")
		exe := filepath.Join(p.InstallDir, "Busted.exe")
		icon := filepath.Join(p.InstallDir, "resources", "app", "assets", "icon.ico")
		os.MkdirAll(filepath.Dir(p.StartMenu), 0o755)
		if err := winui.Shortcut(p.StartMenu, exe, icon); err != nil {
			warnings = append(warnings, "Start menu shortcut: "+err.Error())
		}
		if err := winui.Shortcut(p.Desktop, exe, icon); err != nil {
			warnings = append(warnings, "Desktop shortcut: "+err.Error())
		}

		uninst := filepath.Join(p.InstallDir, "uninstall.exe")
		regFailed := false
		reg := func(name, typ, val string) {
			if err := winui.Hidden("reg", "add", winui.UninstallKey, "/v", name, "/t", typ, "/d", val, "/f"); err != nil {
				regFailed = true
			}
		}
		reg("DisplayName", "REG_SZ", "Busted")
		reg("DisplayVersion", "REG_SZ", version)
		reg("Publisher", "REG_SZ", "Busted")
		reg("DisplayIcon", "REG_SZ", icon)
		reg("InstallLocation", "REG_SZ", p.InstallDir)
		reg("UninstallString", "REG_SZ", `"`+uninst+`"`)
		reg("EstimatedSize", "REG_DWORD", fmt.Sprint(total/1024))
		reg("NoModify", "REG_DWORD", "1")
		reg("NoRepair", "REG_DWORD", "1")
		if regFailed {
			warnings = append(warnings, "Could not add Busted to Apps & features (you can still delete its folder to remove it).")
		}
		return nil
	})
	if err != nil {
		winui.MessageBox("Busted setup", "Something went wrong while installing:\n\n"+err.Error(), winui.MB_ICONERROR)
		return
	}
	msg := "Busted is installed! 🎮\n\nIt's in your Start menu and on your desktop.\nPress Alt+F8 in a game to save a clip, Alt+F7 to record."
	if len(warnings) > 0 {
		msg += "\n\nSmall problems:\n- " + strings.Join(warnings, "\n- ")
	}
	exe := filepath.Join(p.InstallDir, "Busted.exe")
	if err := winui.Start(exe); err != nil {
		msg += "\n\nBusted could not start by itself (" + err.Error() + ").\nOpen it from the Start menu. If Windows blocked it, see the README."
	}
	winui.MessageBox("Busted setup", msg, winui.MB_ICONINFO)
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

type counter struct {
	w  io.Writer
	on func(int64)
}

func (c counter) Write(b []byte) (int, error) { n, err := c.w.Write(b); c.on(int64(n)); return n, err }

func extract(f *zip.File, dest string, on func(int64)) error {
	name := filepath.FromSlash(f.Name)
	target := filepath.Join(dest, name)
	if !strings.HasPrefix(target, filepath.Clean(dest)+string(os.PathSeparator)) {
		return fmt.Errorf("bad path in package: %s", f.Name)
	}
	if f.FileInfo().IsDir() {
		return os.MkdirAll(target, 0o755)
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	rc, err := f.Open()
	if err != nil {
		return err
	}
	defer rc.Close()
	out, err := os.Create(target)
	if err != nil {
		return err
	}
	_, err = io.Copy(counter{out, on}, rc)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	return err
}
