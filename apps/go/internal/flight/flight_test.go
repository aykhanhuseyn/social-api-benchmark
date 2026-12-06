package flight

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// waitDups blocks until n waiters have joined the flight for key.
func waitDups(t *testing.T, g *Group, key string, n int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		g.mu.Lock()
		c := g.m[key]
		ok := c != nil && c.dups == n
		g.mu.Unlock()
		if ok {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("waiters did not join the flight")
}

func TestDoComputesOnce(t *testing.T) {
	const n = 100
	var (
		g       Group
		calls   atomic.Int32
		release = make(chan struct{})
		wg      sync.WaitGroup
		results = make([][]byte, n)
		errs    = make([]error, n)
	)
	fn := func() ([]byte, error) {
		calls.Add(1)
		<-release
		return []byte(`{"ok":true}`), nil
	}
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], errs[i] = g.Do(context.Background(), "k", fn)
		}()
	}
	waitDups(t, &g, "k", n-1) // one leader + n-1 waiters
	close(release)
	wg.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("compute ran %d times, want 1", got)
	}
	for i := range n {
		if errs[i] != nil || string(results[i]) != `{"ok":true}` {
			t.Fatalf("caller %d: %q, %v", i, results[i], errs[i])
		}
	}
	g.mu.Lock()
	left := len(g.m)
	g.mu.Unlock()
	if left != 0 {
		t.Fatalf("flight kept after it ended")
	}
}

func TestErrorNotKept(t *testing.T) {
	var g Group
	boom := errors.New("boom")
	if _, err := g.Do(context.Background(), "k", func() ([]byte, error) { return nil, boom }); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want boom", err)
	}
	b, err := g.Do(context.Background(), "k", func() ([]byte, error) { return []byte("x"), nil })
	if err != nil || string(b) != "x" {
		t.Fatalf("second flight: %q, %v (error must not be kept)", b, err)
	}
}

func TestWaiterContextCancel(t *testing.T) {
	var (
		g       Group
		started = make(chan struct{})
		release = make(chan struct{})
		leader  = make(chan error, 1)
	)
	go func() {
		_, err := g.Do(context.Background(), "k", func() ([]byte, error) {
			close(started)
			<-release
			return []byte("v"), nil
		})
		leader <- err
	}()
	<-started
	ctx, cancel := context.WithCancel(context.Background())
	waiter := make(chan error, 1)
	go func() {
		_, err := g.Do(ctx, "k", func() ([]byte, error) { t.Error("waiter must not compute"); return nil, nil })
		waiter <- err
	}()
	waitDups(t, &g, "k", 1)
	cancel()
	if err := <-waiter; !errors.Is(err, context.Canceled) {
		t.Fatalf("waiter err = %v, want context.Canceled", err)
	}
	close(release)
	if err := <-leader; err != nil {
		t.Fatalf("leader err = %v", err)
	}
}
