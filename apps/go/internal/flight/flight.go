// Package flight implements per-key single-flight (SPEC §6, v1.1): while one
// caller computes a key, other callers for the same key wait for that result.
// Nothing is kept after the flight ends, so errors are never cached.
//
// It is a small version of golang.org/x/sync/singleflight with one change that
// matters for HTTP handlers: a waiter stops waiting when its own context ends
// (client went away), while the flight itself keeps running for the others.
package flight

import (
	"context"
	"fmt"
	"sync"
)

type call struct {
	done chan struct{} // closed when val/err are set
	val  []byte
	err  error
	dups int // waiters that joined this flight (for tests)
}

// Group is a set of in-flight calls keyed by string. The zero value is ready to use.
type Group struct {
	mu sync.Mutex
	m  map[string]*call
}

// Do runs fn once per key at a time. A caller that finds a flight for key
// waits for its result (or for ctx to end) instead of running fn.
// The returned slice is shared by all callers of one flight: do not modify it.
// fn must not depend on the context of the first caller (use a detached one),
// because its result is also used by the waiters.
func (g *Group) Do(ctx context.Context, key string, fn func() ([]byte, error)) ([]byte, error) {
	g.mu.Lock()
	if g.m == nil {
		g.m = make(map[string]*call)
	}
	if c, ok := g.m[key]; ok {
		c.dups++
		g.mu.Unlock()
		select {
		case <-c.done:
			return c.val, c.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	c := &call{done: make(chan struct{})}
	g.m[key] = c
	g.mu.Unlock()

	panicked := true
	defer func() {
		if panicked {
			// Release the waiters with an error, then let the panic go on.
			c.err = fmt.Errorf("flight %q: panic in compute", key)
		}
		g.mu.Lock()
		delete(g.m, key) // nothing is kept after the flight ends
		g.mu.Unlock()
		close(c.done)
	}()
	c.val, c.err = fn()
	panicked = false
	return c.val, c.err
}
