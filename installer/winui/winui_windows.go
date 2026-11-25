//go:build windows

// Tiny Windows helpers shared by the installer and uninstaller:
// message boxes, a small progress window, hidden commands, folders.
package winui

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

var (
	user32               = syscall.NewLazyDLL("user32.dll")
	procMessageBoxW      = user32.NewProc("MessageBoxW")
	procCreateWindowExW  = user32.NewProc("CreateWindowExW")
	procSetWindowTextW   = user32.NewProc("SetWindowTextW")
	procPeekMessageW     = user32.NewProc("PeekMessageW")
	procTranslateMessage = user32.NewProc("TranslateMessage")
	procDispatchMessageW = user32.NewProc("DispatchMessageW")
	procDestroyWindow    = user32.NewProc("DestroyWindow")
	procGetSystemMetrics = user32.NewProc("GetSystemMetrics")
	procSendMessageW     = user32.NewProc("SendMessageW")
	gdi32                = syscall.NewLazyDLL("gdi32.dll")
	procCreateFontW      = gdi32.NewProc("CreateFontW")
)

const (
	MB_OK          = 0x0
	MB_YESNO       = 0x4
	MB_ICONINFO    = 0x40
	MB_ICONWARN    = 0x30
	MB_ICONERROR   = 0x10
	MB_ICONQUESTON = 0x20
	MB_TOPMOST     = 0x40000
	IDYES          = 6
)

func u16(s string) *uint16 { p, _ := syscall.UTF16PtrFromString(s); return p }

func MessageBox(title, text string, flags uintptr) int {
	r, _, _ := procMessageBoxW.Call(0, uintptr(unsafe.Pointer(u16(text))), uintptr(unsafe.Pointer(u16(title))), flags|MB_TOPMOST)
	return int(r)
}

func Ask(title, text string) bool {
	return MessageBox(title, text, MB_YESNO|MB_ICONQUESTON) == IDYES
}

// RunWithProgress shows a small window with a text line while work runs.
// work gets a function to update the text.
func RunWithProgress(work func(set func(string)) error) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	w, h := 460, 110
	sw, _, _ := procGetSystemMetrics.Call(0)
	sh, _, _ := procGetSystemMetrics.Call(1)
	const (
		WS_POPUP         = 0x80000000
		WS_VISIBLE       = 0x10000000
		WS_BORDER        = 0x00800000
		SS_CENTER        = 0x1
		SS_CENTERIMAGE   = 0x200
		WS_EX_TOPMOST    = 0x8
		WS_EX_TOOLWINDOW = 0x80
		WM_SETFONT       = 0x30
	)
	hwnd, _, _ := procCreateWindowExW.Call(WS_EX_TOPMOST|WS_EX_TOOLWINDOW, uintptr(unsafe.Pointer(u16("STATIC"))),
		uintptr(unsafe.Pointer(u16("Starting…"))), WS_POPUP|WS_VISIBLE|WS_BORDER|SS_CENTER|SS_CENTERIMAGE,
		(sw-uintptr(w))/2, (sh-uintptr(h))/2, uintptr(w), uintptr(h), 0, 0, 0, 0)
	if hwnd != 0 {
		font, _, _ := procCreateFontW.Call(uintptr(0xFFFFFFEC) /* -20 */, 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(u16("Segoe UI"))))
		procSendMessageW.Call(hwnd, WM_SETFONT, font, 1)
	}
	text := make(chan string, 64)
	done := make(chan error, 1)
	go func() {
		done <- work(func(s string) {
			select {
			case text <- s:
			default:
			}
		})
	}()
	var msg [48]byte
	for {
		select {
		case err := <-done:
			if hwnd != 0 {
				procDestroyWindow.Call(hwnd)
			}
			return err
		case s := <-text:
			if hwnd != 0 {
				procSetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(u16(s))))
			}
		default:
		}
		for {
			r, _, _ := procPeekMessageW.Call(uintptr(unsafe.Pointer(&msg[0])), 0, 0, 0, 1 /* PM_REMOVE */)
			if r == 0 {
				break
			}
			procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg[0])))
			procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg[0])))
		}
		time.Sleep(30 * time.Millisecond)
	}
}

// SysTool gives the full path of a Windows tool (reg, tasklist, taskkill,
// powershell) in System32, so a program with the same name somewhere on PATH
// is never run instead.
func SysTool(name string) string {
	root := os.Getenv("SystemRoot")
	if root == "" {
		root = `C:\Windows`
	}
	if strings.EqualFold(name, "powershell.exe") {
		return filepath.Join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	}
	return filepath.Join(root, "System32", name+".exe")
}

// LockInstall makes sure only one setup works on this install folder at a time
// (also across Windows sessions of the same account): it opens "<dir>.lock"
// with no sharing and keeps it open until setup exits. Any error means stop.
func LockInstall(installDir string) error {
	if err := os.MkdirAll(filepath.Dir(installDir), 0o755); err != nil {
		return err
	}
	p, err := syscall.UTF16PtrFromString(installDir + ".lock")
	if err != nil {
		return err
	}
	const fileFlagDeleteOnClose = 0x04000000
	h, err := syscall.CreateFile(p, syscall.GENERIC_READ|syscall.GENERIC_WRITE, 0, nil,
		syscall.OPEN_ALWAYS, syscall.FILE_ATTRIBUTE_NORMAL|fileFlagDeleteOnClose, 0)
	if err != nil {
		if err == syscall.Errno(32) /* ERROR_SHARING_VIOLATION */ {
			return errors.New("Busted setup (or its uninstaller) is already running")
		}
		return err
	}
	lockHandle = h // kept open for the life of setup
	return nil
}

var lockHandle syscall.Handle

// Hidden runs a Windows tool (by name, from System32) without flashing a console window.
func Hidden(name string, args ...string) error {
	c := exec.Command(SysTool(name), args...)
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000 /* CREATE_NO_WINDOW */}
	return c.Run()
}

// Start launches a program and doesn't wait for it.
func Start(name string, args ...string) error {
	c := exec.Command(name, args...)
	c.Dir = filepath.Dir(name)
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: false, CreationFlags: 0x00000008 /* DETACHED_PROCESS */}
	return c.Start()
}

// BustedRunning tells if any Busted.exe is running.
func BustedRunning() bool {
	c := exec.Command(SysTool("tasklist"), "/FI", "IMAGENAME eq Busted.exe", "/NH")
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	out, err := c.Output()
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(string(out)), "busted.exe")
}

// AskBustedToQuit asks a running Busted to close by itself (it finishes saving
// clips and recordings first) and waits up to `wait`. True if it closed.
// `exe` is any Busted.exe: the running one gets the message.
func AskBustedToQuit(exe string, wait time.Duration) bool {
	if !BustedRunning() {
		return true
	}
	if _, err := os.Stat(exe); err == nil {
		Start(exe, "--quit")
	}
	deadline := time.Now().Add(wait)
	for time.Now().Before(deadline) {
		time.Sleep(time.Second)
		if !BustedRunning() {
			time.Sleep(800 * time.Millisecond) // let it release its files
			return true
		}
	}
	return false
}

// StopBusted force-closes Busted (only after asking nicely failed and you agreed).
func StopBusted() {
	Hidden("taskkill", "/F", "/T", "/IM", "Busted.exe")
	Hidden("taskkill", "/F", "/IM", "busted-audio.exe")
	time.Sleep(1200 * time.Millisecond)
}

type Paths struct {
	InstallDir, StartMenu, Desktop, AppData string
}

func GetPaths() Paths {
	local := os.Getenv("LOCALAPPDATA")
	roaming := os.Getenv("APPDATA")
	home := os.Getenv("USERPROFILE")
	return Paths{
		InstallDir: filepath.Join(local, "Programs", "Busted"),
		StartMenu:  filepath.Join(roaming, "Microsoft", "Windows", "Start Menu", "Programs", "Busted.lnk"),
		Desktop:    filepath.Join(desktopDir(home), "Busted.lnk"),
		AppData:    filepath.Join(roaming, "Busted"),
	}
}

// desktopDir finds the real Desktop folder (it can be moved, e.g. into OneDrive).
func desktopDir(home string) string {
	shell32 := syscall.NewLazyDLL("shell32.dll")
	ole32 := syscall.NewLazyDLL("ole32.dll")
	get := shell32.NewProc("SHGetKnownFolderPath")
	free := ole32.NewProc("CoTaskMemFree")
	// FOLDERID_Desktop {B4BFCC3A-DB2C-424C-B029-7FE99A87C641}
	id := [16]byte{0x3A, 0xCC, 0xBF, 0xB4, 0x2C, 0xDB, 0x4C, 0x42, 0xB0, 0x29, 0x7F, 0xE9, 0x9A, 0x87, 0xC6, 0x41}
	var p *uint16
	if r, _, _ := get.Call(uintptr(unsafe.Pointer(&id[0])), 0, 0, uintptr(unsafe.Pointer(&p))); r == 0 && p != nil {
		defer free.Call(uintptr(unsafe.Pointer(p)))
		n := 0
		for ptr := unsafe.Pointer(p); *(*uint16)(ptr) != 0; ptr = unsafe.Add(ptr, 2) {
			n++
		}
		if dir := syscall.UTF16ToString(unsafe.Slice(p, n)); dir != "" {
			return dir
		}
	}
	return filepath.Join(home, "Desktop")
}

const UninstallKey = `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Busted`

// Shortcut makes a .lnk file using Windows' own scripting object.
func Shortcut(lnk, target, icon string) error {
	ps := `$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:B_LNK);$s.TargetPath=$env:B_TARGET;` +
		`$s.WorkingDirectory=(Split-Path $env:B_TARGET);$s.IconLocation=$env:B_ICON;$s.Description='Busted - save your game moments';$s.Save()`
	c := exec.Command(SysTool("powershell.exe"), "-NoProfile", "-NonInteractive", "-Command", ps)
	c.Env = append(os.Environ(), "B_LNK="+lnk, "B_TARGET="+target, "B_ICON="+icon)
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	return c.Run()
}
