// The sink: one sound stream kept locked to the clock. No Windows calls in
// here, so it can be tested anywhere (go test).
package main

import (
	"math"
	"sync"
	"sync/atomic"
	"time"
)

const (
	rate        = 48000
	bytesPerFrm = 4
	// Never hold more than 2 seconds of sound for a slow reader: beyond that it
	// is better to drop (and fill silence later) than to drift further behind.
	maxQueued = rate * bytesPerFrm * 2
	// Silence is filled in pieces of at most this many frames (100 ms), so a long
	// gap never needs one huge block and is filled as fast as the reader allows.
	fillChunk = rate / 10
)

// clock: replaced in tests.
var (
	now = time.Now
	t0  time.Time
)

func startClock() { t0 = now() }

func expectedFrames() int64 {
	return int64(now().Sub(t0).Seconds() * rate)
}

type sink struct {
	name    string
	ch      chan []byte
	mu      sync.Mutex
	written int64 // frames really queued for the pipe
	peak    int32
	dropped atomic.Int64
	queued  atomic.Int64 // bytes waiting for the pipe
	pipe    pipeHandle
	dead    atomic.Bool
	state   atomic.Value // "starting", "capturing", "waiting" (e.g. Discord closed), "unavailable"
}

func newSink(name string) *sink {
	s := &sink{name: name, ch: make(chan []byte, 4000)}
	s.state.Store("starting")
	return s
}

// send queues audio for the pipe; false if it had to be dropped.
func (s *sink) send(b []byte) bool {
	if s.queued.Load()+int64(len(b)) > maxQueued {
		s.dropped.Add(1)
		return false
	}
	select {
	case s.ch <- b:
		s.queued.Add(int64(len(b)))
		return true
	default:
		s.dropped.Add(1)
		return false
	}
}

// fillTo adds silence until `written` reaches target frames, in small pieces.
// Returns false if the reader is too slow to take it all right now.
func (s *sink) fillTo(target int64) bool {
	for s.written < target {
		n := target - s.written
		if n > fillChunk {
			n = fillChunk
		}
		if !s.send(make([]byte, n*bytesPerFrm)) {
			return false
		}
		s.written += n
	}
	return true
}

// push adds captured audio (nil data = silence of that many frames).
func (s *sink) push(data []byte, frames int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	exp := expectedFrames()
	if s.written-exp > rate/5 { // more than 200 ms ahead: drop to stay in sync
		return
	}
	if behind := exp - s.written; behind > rate/10 { // 100 ms behind: fill the gap first
		if !s.fillTo(exp - int64(frames)) {
			// Still behind (the reader is slow): this sound is already late, so
			// drop it rather than play it at the wrong moment.
			s.dropped.Add(1)
			return
		}
	}
	if data == nil {
		data = make([]byte, frames*bytesPerFrm)
	} else {
		for i := 0; i+1 < len(data); i += 2 {
			v := int32(int16(uint16(data[i]) | uint16(data[i+1])<<8))
			if v < 0 {
				v = -v
			}
			if v > s.peak {
				s.peak = v
			}
		}
	}
	// Only count what really went out; if it was dropped, the clock check
	// above fills the hole with silence next time, so later sound stays in sync.
	if s.send(data) {
		s.written += int64(frames)
	}
}

// tick fills silence when nothing has played for a while.
func (s *sink) tick() {
	s.mu.Lock()
	defer s.mu.Unlock()
	exp := expectedFrames()
	if exp-s.written > rate/20 { // 50 ms of nothing
		s.fillTo(exp - rate/50) // leave 20 ms for late audio
	}
}

func (s *sink) takePeakDB() float64 {
	s.mu.Lock()
	p := s.peak
	s.peak = 0
	s.mu.Unlock()
	if p <= 0 {
		return -90
	}
	return math.Round(20*math.Log10(float64(p)/32768)*10) / 10
}
