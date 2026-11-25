//go:build windows

// Minimal COM + WASAPI plumbing, written by hand so the helper has no
// dependencies. Only the calls Busted needs are here.
package main

import (
	"errors"
	"fmt"
	"sync"
	"syscall"
	"unsafe"
)

type GUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

func mustGUID(s string) GUID {
	// format: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
	var g GUID
	var b [16]byte
	hex := func(c byte) byte {
		switch {
		case c >= '0' && c <= '9':
			return c - '0'
		case c >= 'a' && c <= 'f':
			return c - 'a' + 10
		case c >= 'A' && c <= 'F':
			return c - 'A' + 10
		}
		panic("bad guid " + s)
	}
	j := 0
	for i := 0; i < len(s); {
		if s[i] == '-' {
			i++
			continue
		}
		b[j] = hex(s[i])<<4 | hex(s[i+1])
		j++
		i += 2
	}
	g.Data1 = uint32(b[0])<<24 | uint32(b[1])<<16 | uint32(b[2])<<8 | uint32(b[3])
	g.Data2 = uint16(b[4])<<8 | uint16(b[5])
	g.Data3 = uint16(b[6])<<8 | uint16(b[7])
	copy(g.Data4[:], b[8:])
	return g
}

var (
	IID_IUnknown                                 = mustGUID("00000000-0000-0000-C000-000000000046")
	IID_IAgileObject                             = mustGUID("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90")
	IID_IAudioClient                             = mustGUID("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2")
	IID_IAudioCaptureClient                      = mustGUID("C8ADBD64-E71E-48a0-A4DE-185C395CD317")
	IID_IActivateAudioInterfaceCompletionHandler = mustGUID("41D949AB-9862-444A-80F6-C261334DA5EB")
	CLSID_MMDeviceEnumerator                     = mustGUID("BCDE0395-E52F-467C-8E3D-C4579291692E")
	IID_IMMDeviceEnumerator                      = mustGUID("A95664D2-9614-4F35-A746-DE8DB63617E6")
)

type propertyKey struct {
	fmtid GUID
	pid   uint32
}

var PKEY_Device_FriendlyName = propertyKey{mustGUID("a45c254e-df1c-4efd-8020-67d146a850e0"), 14}

var (
	ole32    = syscall.NewLazyDLL("ole32.dll")
	mmdevapi = syscall.NewLazyDLL("mmdevapi.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")

	procCoInitializeEx              = ole32.NewProc("CoInitializeEx")
	procCoUninitialize              = ole32.NewProc("CoUninitialize")
	procCoCreateInstance            = ole32.NewProc("CoCreateInstance")
	procCoTaskMemFree               = ole32.NewProc("CoTaskMemFree")
	procPropVariantClear            = ole32.NewProc("PropVariantClear")
	procActivateAudioInterfaceAsync = mmdevapi.NewProc("ActivateAudioInterfaceAsync")
	procCreateEventW                = kernel32.NewProc("CreateEventW")
	procSetEvent                    = kernel32.NewProc("SetEvent")
	procWaitForSingleObject         = kernel32.NewProc("WaitForSingleObject")
	procCreateNamedPipeW            = kernel32.NewProc("CreateNamedPipeW")
	procConnectNamedPipe            = kernel32.NewProc("ConnectNamedPipe")
	procLocalFree                   = kernel32.NewProc("LocalFree")
	advapi32                        = syscall.NewLazyDLL("advapi32.dll")
	procConvertSDDL                 = advapi32.NewProc("ConvertStringSecurityDescriptorToSecurityDescriptorW")
)

const (
	S_OK          = 0
	E_NOINTERFACE = 0x80004002
	CLSCTX_ALL    = 0x17

	AUDCLNT_STREAMFLAGS_LOOPBACK       = 0x00020000
	AUDCLNT_STREAMFLAGS_EVENTCALLBACK  = 0x00040000
	AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM = 0x80000000
	AUDCLNT_STREAMFLAGS_SRC_DEFAULT_Q  = 0x08000000
	AUDCLNT_BUFFERFLAGS_SILENT         = 0x2

	eRender  = 0
	eCapture = 1
	eConsole = 0

	DEVICE_STATE_ACTIVE = 1
)

func failed(hr uintptr) bool { return int32(uint32(hr)) < 0 }

func hrErr(what string, hr uintptr) error {
	return fmt.Errorf("%s failed: 0x%08X", what, uint32(hr))
}

// vcall calls method #idx of a COM object.
func vcall(obj uintptr, idx int, args ...uintptr) uintptr {
	vtbl := *(*uintptr)(unsafe.Pointer(obj))
	fn := *(*uintptr)(unsafe.Pointer(vtbl + uintptr(idx)*unsafe.Sizeof(uintptr(0))))
	all := append([]uintptr{obj}, args...)
	r, _, _ := syscall.SyscallN(fn, all...)
	return r
}

func release(obj uintptr) {
	if obj != 0 {
		vcall(obj, 2)
	}
}

func coUninit() { procCoUninitialize.Call() }

func coInit() {
	procCoInitializeEx.Call(0, 0) // COINIT_MULTITHREADED
}

func utf16PtrToString(p uintptr) string {
	if p == 0 {
		return ""
	}
	n := 0
	for *(*uint16)(unsafe.Pointer(p + uintptr(n)*2)) != 0 {
		n++
	}
	s := unsafe.Slice((*uint16)(unsafe.Pointer(p)), n)
	return syscall.UTF16ToString(s)
}

// ---------- device enumeration ----------

type deviceInfo struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Default bool   `json:"default"`
}

func newEnumerator() (uintptr, error) {
	var en uintptr
	hr, _, _ := procCoCreateInstance.Call(uintptr(unsafe.Pointer(&CLSID_MMDeviceEnumerator)), 0, CLSCTX_ALL,
		uintptr(unsafe.Pointer(&IID_IMMDeviceEnumerator)), uintptr(unsafe.Pointer(&en)))
	if failed(hr) {
		return 0, hrErr("CoCreateInstance(MMDeviceEnumerator)", hr)
	}
	return en, nil
}

func deviceID(dev uintptr) string {
	var p uintptr
	if failed(vcall(dev, 5, uintptr(unsafe.Pointer(&p)))) {
		return ""
	}
	s := utf16PtrToString(p)
	procCoTaskMemFree.Call(p)
	return s
}

type propVariant struct {
	vt  uint16
	r1  uint16
	r2  uint16
	r3  uint16
	val uint64 // first 8 bytes of the union (cbSize for a BLOB, pointer for LPWSTR)
	ptr uintptr
}

func deviceName(dev uintptr) string {
	var store uintptr
	if failed(vcall(dev, 4, 0, uintptr(unsafe.Pointer(&store)))) {
		return ""
	}
	defer release(store)
	var pv propVariant
	if failed(vcall(store, 5, uintptr(unsafe.Pointer(&PKEY_Device_FriendlyName)), uintptr(unsafe.Pointer(&pv)))) {
		return ""
	}
	name := ""
	if pv.vt == 31 { // VT_LPWSTR
		name = utf16PtrToString(uintptr(pv.val))
	}
	procPropVariantClear.Call(uintptr(unsafe.Pointer(&pv)))
	return name
}

func listCaptureDevices() ([]deviceInfo, error) {
	en, err := newEnumerator()
	if err != nil {
		return nil, err
	}
	defer release(en)
	defID := ""
	var def uintptr
	if !failed(vcall(en, 4, eCapture, eConsole, uintptr(unsafe.Pointer(&def)))) {
		defID = deviceID(def)
		release(def)
	}
	var coll uintptr
	if hr := vcall(en, 3, eCapture, DEVICE_STATE_ACTIVE, uintptr(unsafe.Pointer(&coll))); failed(hr) {
		return nil, hrErr("EnumAudioEndpoints", hr)
	}
	defer release(coll)
	var count uint32
	vcall(coll, 3, uintptr(unsafe.Pointer(&count)))
	out := []deviceInfo{}
	for i := uint32(0); i < count; i++ {
		var dev uintptr
		if failed(vcall(coll, 4, uintptr(i), uintptr(unsafe.Pointer(&dev)))) {
			continue
		}
		id := deviceID(dev)
		out = append(out, deviceInfo{ID: id, Name: deviceName(dev), Default: id == defID})
		release(dev)
	}
	return out, nil
}

// getDevice returns a capture (mic) or render device; id "" or "default" = Windows default.
func getDevice(flow uintptr, id string) (uintptr, error) {
	en, err := newEnumerator()
	if err != nil {
		return 0, err
	}
	defer release(en)
	var dev uintptr
	var hr uintptr
	if id == "" || id == "default" {
		hr = vcall(en, 4, flow, eConsole, uintptr(unsafe.Pointer(&dev)))
	} else {
		p, _ := syscall.UTF16PtrFromString(id)
		hr = vcall(en, 5, uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&dev)))
	}
	if failed(hr) {
		return 0, hrErr("GetDevice", hr)
	}
	return dev, nil
}

func activateOnDevice(dev uintptr) (uintptr, error) {
	var client uintptr
	if hr := vcall(dev, 3, uintptr(unsafe.Pointer(&IID_IAudioClient)), CLSCTX_ALL, 0, uintptr(unsafe.Pointer(&client))); failed(hr) {
		return 0, hrErr("IMMDevice.Activate", hr)
	}
	return client, nil
}

// ---------- process loopback activation (Windows 10 2004+) ----------

type handlerObj struct {
	vtbl  *handlerVtbl
	event uintptr
	op    uintptr
}

type handlerVtbl struct {
	QueryInterface    uintptr
	AddRef            uintptr
	Release           uintptr
	ActivateCompleted uintptr
}

func guidEq(p uintptr, g *GUID) bool { return *(*GUID)(unsafe.Pointer(p)) == *g }

var theHandlerVtbl = &handlerVtbl{
	QueryInterface: syscall.NewCallback(func(this, riid, ppv uintptr) uintptr {
		if guidEq(riid, &IID_IUnknown) || guidEq(riid, &IID_IAgileObject) || guidEq(riid, &IID_IActivateAudioInterfaceCompletionHandler) {
			*(*uintptr)(unsafe.Pointer(ppv)) = this
			return S_OK
		}
		*(*uintptr)(unsafe.Pointer(ppv)) = 0
		return E_NOINTERFACE
	}),
	AddRef:  syscall.NewCallback(func(this uintptr) uintptr { return 1 }),
	Release: syscall.NewCallback(func(this uintptr) uintptr { return 1 }),
	ActivateCompleted: syscall.NewCallback(func(this, op uintptr) uintptr {
		h := (*handlerObj)(unsafe.Pointer(this))
		procSetEvent.Call(h.event)
		return S_OK
	}),
}

// Keep handler objects reachable while Windows holds pointers to them.
var (
	liveHandlers   = map[*handlerObj]bool{}
	liveHandlersMu sync.Mutex
)

type activationParams struct {
	ActivationType int32 // 1 = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
	TargetPID      uint32
	Mode           int32 // 0 = include target process tree, 1 = exclude it
}

func activateProcessLoopback(pid uint32, exclude bool) (uintptr, error) {
	params := &activationParams{ActivationType: 1, TargetPID: pid}
	if exclude {
		params.Mode = 1
	}
	pv := &propVariant{vt: 65 /* VT_BLOB */, val: uint64(unsafe.Sizeof(*params)), ptr: uintptr(unsafe.Pointer(params))}
	evt, _, _ := procCreateEventW.Call(0, 0, 0, 0)
	h := &handlerObj{vtbl: theHandlerVtbl, event: evt}
	liveHandlersMu.Lock()
	liveHandlers[h] = true
	liveHandlersMu.Unlock()
	// If Windows never answered, it may still call the handler later: then keep
	// the handler and its event alive (a tiny leak) instead of freeing them.
	timedOut := false
	defer func() {
		if timedOut {
			return
		}
		syscall.CloseHandle(syscall.Handle(evt))
		liveHandlersMu.Lock()
		delete(liveHandlers, h)
		liveHandlersMu.Unlock()
	}()

	path, _ := syscall.UTF16PtrFromString(`VAD\Process_Loopback`)
	var op uintptr
	hr, _, _ := procActivateAudioInterfaceAsync.Call(uintptr(unsafe.Pointer(path)), uintptr(unsafe.Pointer(&IID_IAudioClient)),
		uintptr(unsafe.Pointer(pv)), uintptr(unsafe.Pointer(h)), uintptr(unsafe.Pointer(&op)))
	if failed(hr) {
		return 0, hrErr("ActivateAudioInterfaceAsync", hr)
	}
	defer release(op)
	if w, _, _ := procWaitForSingleObject.Call(evt, 5000); w != 0 {
		timedOut = true
		return 0, errors.New("process loopback activation timed out")
	}
	var actHr uintptr
	var unk uintptr
	if hr := vcall(op, 3, uintptr(unsafe.Pointer(&actHr)), uintptr(unsafe.Pointer(&unk))); failed(hr) {
		return 0, hrErr("GetActivateResult", hr)
	}
	if failed(actHr) {
		release(unk)
		return 0, hrErr("process loopback activate", actHr)
	}
	// unk is the IAudioClient we asked for.
	keepAlive(params, pv)
	return unk, nil
}

//go:noinline
func keepAlive(xs ...interface{}) {}

// ---------- capture client ----------

type waveFormatEx struct {
	FormatTag      uint16
	Channels       uint16
	SamplesPerSec  uint32
	AvgBytesPerSec uint32
	BlockAlign     uint16
	BitsPerSample  uint16
	CbSize         uint16
}

// Everything is captured as 48 kHz, stereo, 16-bit.
var captureFormat = waveFormatEx{FormatTag: 1, Channels: 2, SamplesPerSec: 48000, AvgBytesPerSec: 48000 * 4, BlockAlign: 4, BitsPerSample: 16}

type captureClient struct {
	client  uintptr
	capture uintptr
	event   uintptr
}

func startCapture(client uintptr, loopback bool) (*captureClient, error) {
	flags := uintptr(AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_Q)
	if loopback {
		flags |= AUDCLNT_STREAMFLAGS_LOOPBACK
	}
	// startCapture owns `client`: on any failure it is released here.
	if hr := vcall(client, 3, 0 /* shared */, flags, 2000000 /* 200 ms */, 0, uintptr(unsafe.Pointer(&captureFormat)), 0); failed(hr) {
		release(client)
		return nil, hrErr("IAudioClient.Initialize", hr)
	}
	evt, _, _ := procCreateEventW.Call(0, 0, 0, 0)
	if evt == 0 {
		release(client)
		return nil, errors.New("CreateEvent failed")
	}
	if hr := vcall(client, 13, evt); failed(hr) {
		syscall.CloseHandle(syscall.Handle(evt))
		release(client)
		return nil, hrErr("SetEventHandle", hr)
	}
	var cap uintptr
	if hr := vcall(client, 14, uintptr(unsafe.Pointer(&IID_IAudioCaptureClient)), uintptr(unsafe.Pointer(&cap))); failed(hr) {
		syscall.CloseHandle(syscall.Handle(evt))
		release(client)
		return nil, hrErr("GetService(IAudioCaptureClient)", hr)
	}
	if hr := vcall(client, 10); failed(hr) {
		release(cap)
		syscall.CloseHandle(syscall.Handle(evt))
		release(client)
		return nil, hrErr("IAudioClient.Start", hr)
	}
	return &captureClient{client: client, capture: cap, event: evt}, nil
}

// read waits up to waitMs for audio and passes every packet to fn.
// silent packets come through as nil data with a frame count.
func (c *captureClient) read(waitMs uint32, fn func(data []byte, frames int)) error {
	procWaitForSingleObject.Call(c.event, uintptr(waitMs))
	for {
		var next uint32
		if hr := vcall(c.capture, 5, uintptr(unsafe.Pointer(&next))); failed(hr) {
			return hrErr("GetNextPacketSize", hr)
		}
		if next == 0 {
			return nil
		}
		var data uintptr
		var frames, flags uint32
		if hr := vcall(c.capture, 3, uintptr(unsafe.Pointer(&data)), uintptr(unsafe.Pointer(&frames)), uintptr(unsafe.Pointer(&flags)), 0, 0); failed(hr) {
			return hrErr("GetBuffer", hr)
		}
		if frames > 0 {
			if flags&AUDCLNT_BUFFERFLAGS_SILENT != 0 || data == 0 {
				fn(nil, int(frames))
			} else {
				buf := make([]byte, int(frames)*4)
				copy(buf, unsafe.Slice((*byte)(unsafe.Pointer(data)), len(buf)))
				fn(buf, int(frames))
			}
		}
		vcall(c.capture, 4, uintptr(frames))
	}
}

func (c *captureClient) close() {
	if c == nil {
		return
	}
	vcall(c.client, 11) // Stop
	release(c.capture)
	release(c.client)
	syscall.CloseHandle(syscall.Handle(c.event))
}

// ---------- named pipes ----------

// Pipe flags (winbase.h).
const (
	pipeAccessOutbound        = 0x00000002
	fileFlagFirstPipeInstance = 0x00080000 // fail if someone already made a pipe with this name
	pipeRejectRemoteClients   = 0x00000008 // no connections from other computers
)

// ownerOnlySD builds a security descriptor that lets only the user running
// Busted (and nobody else on this PC or network) open the pipe. The default
// pipe security lets every account on the PC read from it.
func ownerOnlySD() (uintptr, error) {
	tok, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return 0, err
	}
	defer tok.Close()
	u, err := tok.GetTokenUser()
	if err != nil {
		return 0, err
	}
	sid, err := u.User.Sid.String()
	if err != nil {
		return 0, err
	}
	sddl, _ := syscall.UTF16PtrFromString("D:P(A;;GA;;;" + sid + ")")
	var sd uintptr
	r, _, err := procConvertSDDL.Call(uintptr(unsafe.Pointer(sddl)), 1 /* SDDL_REVISION_1 */, uintptr(unsafe.Pointer(&sd)), 0)
	if r == 0 {
		return 0, fmt.Errorf("pipe security: %v", err)
	}
	return sd, nil
}

// createPipe makes one of Busted's sound pipes: only the current user, only
// on this PC, one instance, and it fails if the name already exists.
func createPipe(name string) (syscall.Handle, error) {
	return makePipe(name, 1, true)
}

// makePipe: createPipe with the instance count and the first-instance check
// as parameters (the tests use them to show what the check itself does).
func makePipe(name string, instances uintptr, firstOnly bool) (syscall.Handle, error) {
	open := uintptr(pipeAccessOutbound)
	if firstOnly {
		open |= fileFlagFirstPipeInstance
	}
	sd, err := ownerOnlySD()
	if err != nil {
		return 0, err
	}
	defer procLocalFree.Call(sd)
	sa := syscall.SecurityAttributes{Length: uint32(unsafe.Sizeof(syscall.SecurityAttributes{})), SecurityDescriptor: sd}
	p, _ := syscall.UTF16PtrFromString(name)
	h, _, err := procCreateNamedPipeW.Call(uintptr(unsafe.Pointer(p)),
		open,
		pipeRejectRemoteClients, // byte mode, blocking
		instances, 1<<20, 0, 0, uintptr(unsafe.Pointer(&sa)))
	if syscall.Handle(h) == syscall.InvalidHandle {
		return 0, fmt.Errorf("CreateNamedPipe %s: %v", name, err)
	}
	return syscall.Handle(h), nil
}

func connectPipe(h syscall.Handle) error {
	r, _, err := procConnectNamedPipe.Call(uintptr(h), 0)
	if r == 0 && err != syscall.Errno(535) /* ERROR_PIPE_CONNECTED */ {
		return err
	}
	return nil
}
