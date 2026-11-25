package main

import (
	"testing"
	"time"
)

// A fake clock we can move forward.
type fakeClock struct{ t time.Time }

func (c *fakeClock) now() time.Time      { return c.t }
func (c *fakeClock) add(d time.Duration) { c.t = c.t.Add(d) }
func setup() (*fakeClock, *sink) {
	c := &fakeClock{t: time.Unix(1000, 0)}
	now = c.now
	startClock()
	return c, newSink("test")
}

// drain plays the part of ffmpeg reading the pipe.
func drain(s *sink) int64 {
	var b int64
	for {
		select {
		case x := <-s.ch:
			s.queued.Add(-int64(len(x)))
			b += int64(len(x))
		default:
			return b
		}
	}
}

func TestSilenceKeepsClock(t *testing.T) {
	c, s := setup()
	var got int64
	for i := 0; i < 300; i++ { // 3 s of nothing playing
		c.add(10 * time.Millisecond)
		s.tick()
		got += drain(s)
	}
	if want := int64(3 * rate * bytesPerFrm); got < want*95/100 || got > want {
		t.Fatalf("3 s of silence: got %d bytes, want about %d", got, want)
	}
}

// The old code tried to send a gap bigger than the 2 s limit in one block,
// which could never succeed, so a long gap was never filled.
func TestLongGapIsFilledInPieces(t *testing.T) {
	c, s := setup()
	c.add(5 * time.Second) // reader was blocked / nothing ran for 5 s
	var got int64
	for i := 0; i < 50; i++ {
		s.tick()
		got += drain(s)
		c.add(10 * time.Millisecond)
	}
	if exp := expectedFrames(); exp-s.written > rate/10 {
		t.Fatalf("still %d frames behind after recovery", exp-s.written)
	}
	if got < int64(5*rate*bytesPerFrm) {
		t.Fatalf("gap not filled: %d bytes", got)
	}
}

func TestQueueNeverHoldsMoreThanTwoSeconds(t *testing.T) {
	c, s := setup()
	for i := 0; i < 1000; i++ { // 10 s with NOBODY reading
		c.add(10 * time.Millisecond)
		s.push(make([]byte, 480*bytesPerFrm), 480)
		s.tick()
		if q := s.queued.Load(); q > maxQueued {
			t.Fatalf("queue grew to %d bytes", q)
		}
	}
	if s.dropped.Load() == 0 {
		t.Fatal("expected drops while nobody reads")
	}
	// Reader comes back: we catch up to the clock instead of staying late.
	for i := 0; i < 400; i++ {
		drain(s)
		c.add(10 * time.Millisecond)
		s.push(make([]byte, 480*bytesPerFrm), 480)
		s.tick()
	}
	if behind := expectedFrames() - s.written; behind > rate/5 {
		t.Fatalf("still %d frames behind after the reader came back", behind)
	}
}

func TestSoundKeepsItsPlace(t *testing.T) {
	c, s := setup()
	total := int64(0)
	for i := 0; i < 500; i++ { // 5 s of steady sound
		c.add(10 * time.Millisecond)
		s.push(make([]byte, 480*bytesPerFrm), 480)
		total += drain(s)
	}
	if diff := expectedFrames() - s.written; diff < -rate/5 || diff > rate/10 {
		t.Fatalf("drifted %d frames from the clock", diff)
	}
	_ = total
}
