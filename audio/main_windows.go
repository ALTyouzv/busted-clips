//go:build windows

// busted-audio: captures three sounds for Busted and streams each one into
// its own named pipe as raw 48 kHz stereo 16-bit audio:
//
//	game    = everything your PC plays, except Discord
//	mic     = your microphone
//	discord = only Discord (your friends)
//
// Each stream is kept locked to the clock (silence is filled in when nothing
// plays) so all three stay in sync with the video.
//
// Usage:
//
//	busted-audio list-mics
//	busted-audio foreground     (which program is in front, for naming clips)
//	busted-audio capture --session NAME [--mic ID|default]
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

var outMu sync.Mutex

func emit(v interface{}) {
	b, _ := json.Marshal(v)
	outMu.Lock()
	os.Stdout.Write(append(b, '\n'))
	outMu.Unlock()
}

func logf(format string, a ...interface{}) {
	emit(map[string]string{"type": "log", "msg": fmt.Sprintf(format, a...)})
}

func (s *sink) writer(onDead func()) {
	for b := range s.ch {
		s.queued.Add(-int64(len(b)))
		for len(b) > 0 {
			var n uint32
			if err := syscall.WriteFile(s.pipe, b, &n, nil); err != nil {
				s.dead.Store(true)
				onDead()
				return
			}
			b = b[n:]
		}
	}
}

// ---------- Discord detection ----------

var discordNames = map[string]bool{"discord.exe": true, "discordptb.exe": true, "discordcanary.exe": true}

func findDiscordRoot() uint32 {
	snap, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0
	}
	defer syscall.CloseHandle(snap)
	parent := map[uint32]uint32{}
	isDiscord := map[uint32]bool{}
	var e syscall.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = syscall.Process32First(snap, &e); err == nil; err = syscall.Process32Next(snap, &e) {
		name := strings.ToLower(syscall.UTF16ToString(e.ExeFile[:]))
		if discordNames[name] {
			isDiscord[e.ProcessID] = true
			parent[e.ProcessID] = e.ParentProcessID
		}
	}
	var root uint32
	for pid := range isDiscord {
		if !isDiscord[parent[pid]] && (root == 0 || pid < root) {
			root = pid
		}
	}
	return root
}

// ---------- sources ----------

var (
	discordPID atomic.Uint32
	discordGen atomic.Int64 // bumps when Discord starts/stops
	renderGen  atomic.Int64 // bumps when Windows' default speakers/headset change, or to retry per-app capture
	micGen     atomic.Int64 // bumps when Windows' default mic changes
	retryGen   atomic.Int64 // bumps to retry per-app capture for PC sound
	modeGen    atomic.Int64 // bumps when PC sound switches between per-app and "all PC sound"
	// Discord only gets its own track in per-app mode; in "all PC sound" mode
	// Discord is already inside PC sound, so its own track must stay closed
	// (otherwise your friends would be in the mix twice).
	mode atomic.Value // "process" (game and Discord split) or "system" (fallback)
	quit = make(chan struct{})
)

// runSource keeps a capture going, re-opening it when it fails or when
// Discord starts/stops.
// gen tells when the source must be reopened (e.g. Discord started, or the
// default device changed).
func runSource(name string, s *sink, gen func() int64, open func() (*captureClient, error)) {
	defer coUninit()
	runtime.LockOSThread()
	coInit()
	var c *captureClient
	cur := int64(-1)
	failLogged := false
	for {
		select {
		case <-quit:
			c.close()
			return
		default:
		}
		g := gen()
		if c == nil || g != cur {
			c.close()
			c = nil
			cur = g
			var err error
			c, err = open()
			if err != nil {
				if !failLogged {
					logf("%s: %v", name, err)
					failLogged = true
				}
				s.state.Store("unavailable")
				c = nil
				time.Sleep(2 * time.Second)
				continue
			}
			if c == nil { // nothing to capture right now (e.g. Discord closed)
				s.state.Store("waiting")
				time.Sleep(500 * time.Millisecond)
				continue
			}
			failLogged = false
			s.state.Store("capturing")
			logf("%s: capturing", name)
		}
		if err := c.read(50, func(d []byte, f int) { s.push(d, f) }); err != nil {
			logf("%s: %v (reopening)", name, err)
			s.state.Store("unavailable")
			c.close()
			c = nil
			time.Sleep(500 * time.Millisecond)
		}
	}
}

// setMode switches PC sound's mode and makes the Discord track follow.
func setMode(m string) {
	if mode.Load() != m {
		mode.Store(m)
		modeGen.Add(1)
	}
}

func openGame() (*captureClient, error) {
	if mode.Load() == "process" || mode.Load() == "probe" {
		target := discordPID.Load()
		if target == 0 {
			target = uint32(os.Getpid()) // exclude only ourselves = all PC sound
		}
		client, err := activateProcessLoopback(target, true)
		if err == nil {
			if c, err := startCapture(client, true); err == nil {
				setMode("process") // only now may Discord open its own track
				return c, nil
			} else {
				logf("game: per-app capture failed to start (%v); using all PC sound", err)
			}
		} else {
			logf("game: per-app capture not available (%v); using all PC sound", err)
		}
		setMode("system") // closes Discord's own track if it was open
	}
	dev, err := getDevice(eRender, "default")
	if err != nil {
		return nil, err
	}
	defer release(dev)
	client, err := activateOnDevice(dev)
	if err != nil {
		return nil, err
	}
	return startCapture(client, true)
}

func openDiscord() (*captureClient, error) {
	pid := discordPID.Load()
	if pid == 0 || mode.Load() != "process" { // "probe" too: not until PC sound is confirmed per-app
		return nil, nil
	}
	client, err := activateProcessLoopback(pid, false)
	if err != nil {
		return nil, err
	}
	return startCapture(client, true)
}

func openMic(id string) func() (*captureClient, error) {
	return func() (*captureClient, error) {
		dev, err := getDevice(eCapture, id)
		if err != nil && id != "default" {
			logf("mic: chosen mic not found, using Windows default")
			dev, err = getDevice(eCapture, "default")
		}
		if err != nil {
			return nil, err
		}
		defer release(dev)
		client, err := activateOnDevice(dev)
		if err != nil {
			return nil, err
		}
		return startCapture(client, false)
	}
}

// ---------- main ----------

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: busted-audio list-mics | capture --session NAME [--mic ID]")
		os.Exit(2)
	}
	switch os.Args[1] {
	case "list-mics":
		runtime.LockOSThread()
		coInit()
		devs, err := listCaptureDevices()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		b, _ := json.Marshal(devs)
		fmt.Println(string(b))
	case "capture":
		capture(os.Args[2:])
	case "foreground":
		b, _ := json.Marshal(foregroundApp())
		fmt.Println(string(b))
	default:
		fmt.Fprintln(os.Stderr, "unknown command")
		os.Exit(2)
	}
}

func capture(args []string) {
	session, micID := fmt.Sprintf("%d", os.Getpid()), "default"
	for i := 0; i+1 < len(args); i++ {
		switch args[i] {
		case "--session":
			session = args[i+1]
		case "--mic":
			micID = args[i+1]
		}
	}
	// The session names the pipes: only plain letters and digits.
	for _, r := range session {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9') || len(session) > 64 {
			emit(map[string]string{"type": "error", "msg": "bad session name"})
			os.Exit(1)
		}
	}
	mode.Store("process")
	names := []string{"game", "mic", "discord"}
	sinks := map[string]*sink{}
	pipes := map[string]string{}
	for _, n := range names {
		path := fmt.Sprintf(`\\.\pipe\busted-%s-%s`, session, n)
		h, err := createPipe(path)
		if err != nil {
			emit(map[string]string{"type": "error", "msg": err.Error()})
			os.Exit(1)
		}
		s := newSink(n)
		s.pipe = h
		sinks[n] = s
		pipes[n] = path
	}
	emit(map[string]interface{}{"type": "ready", "pipes": pipes})

	exit := func(code int) { close(quit); time.Sleep(200 * time.Millisecond); os.Exit(code) }
	var once sync.Once
	stop := func() { once.Do(func() { go exit(0) }) }

	// Quit if Busted closes our input (it died or asked us to stop).
	go func() {
		r := bufio.NewReader(os.Stdin)
		for {
			if _, err := r.ReadString('\n'); err != nil {
				stop()
				return
			}
		}
	}()

	// Wait for the first reader (ffmpeg) to connect, then start the clock.
	connected := make(chan string, len(names))
	for _, n := range names {
		go func(n string) {
			if err := connectPipe(sinks[n].pipe); err != nil {
				logf("%s pipe: %v", n, err)
				stop()
				return
			}
			connected <- n
			sinks[n].writer(stop)
		}(n)
	}
	<-connected
	startClock()

	discordPID.Store(findDiscordRoot())
	go func() { // watch for Discord starting or closing
		for {
			time.Sleep(3 * time.Second)
			if p := findDiscordRoot(); p != discordPID.Load() {
				discordPID.Store(p)
				discordGen.Add(1)
				if p == 0 {
					logf("Discord closed")
				} else {
					logf("Discord found")
				}
			}
		}
	}()

	go runSource("game", sinks["game"], func() int64 { return discordGen.Load()*1000003 + renderGen.Load()*1009 + retryGen.Load() }, openGame)
	go runSource("discord", sinks["discord"], func() int64 { return discordGen.Load()*1000003 + renderGen.Load()*1009 + modeGen.Load() }, openDiscord)
	micFollow := func() int64 { return 0 }
	if micID == "default" {
		micFollow = func() int64 { return micGen.Load() }
	}
	go runSource("mic", sinks["mic"], micFollow, openMic(micID))
	go watchDevices()

	go func() { // keep every stream filled even when silent
		t := time.NewTicker(10 * time.Millisecond)
		for range t.C {
			for _, s := range sinks {
				s.tick()
			}
		}
	}()

	// Report sound levels for the meters in Busted's settings.
	for {
		time.Sleep(250 * time.Millisecond)
		emit(map[string]interface{}{
			"type":           "levels",
			"game":           sinks["game"].takePeakDB(),
			"mic":            sinks["mic"].takePeakDB(),
			"discord":        sinks["discord"].takePeakDB(),
			"mode":           mode.Load(),
			"discordRunning": discordPID.Load() != 0,
			"state": map[string]interface{}{
				"game": sinks["game"].state.Load(), "mic": sinks["mic"].state.Load(), "discord": sinks["discord"].state.Load(),
			},
			"dropped": sinks["game"].dropped.Load() + sinks["mic"].dropped.Load() + sinks["discord"].dropped.Load(),
		})
	}
}

// watchDevices follows Windows' default speakers/headset and mic, so plugging
// in a headset mid-game is picked up. It also retries per-app capture every
// minute after a fallback to "all PC sound" (the failure can be temporary).
func watchDevices() {
	runtime.LockOSThread()
	coInit()
	defer coUninit()
	id := func(flow uintptr) string {
		dev, err := getDevice(flow, "default")
		if err != nil {
			return ""
		}
		defer release(dev)
		return deviceID(dev)
	}
	render, capture := id(eRender), id(eCapture)
	lastRetry := time.Now()
	for {
		select {
		case <-quit:
			return
		case <-time.After(3 * time.Second):
		}
		if r := id(eRender); r != render {
			render = r
			logf("default speakers changed, following")
			renderGen.Add(1)
		}
		if c := id(eCapture); c != capture {
			capture = c
			logf("default mic changed, following")
			micGen.Add(1)
		}
		if mode.Load() == "system" && time.Since(lastRetry) > time.Minute {
			lastRetry = time.Now()
			// Try per-app again for PC sound only ("probe"); Discord stays closed
			// until PC sound really works per-app (setMode then reopens it).
			mode.Store("probe")
			retryGen.Add(1)
		}
	}
}
