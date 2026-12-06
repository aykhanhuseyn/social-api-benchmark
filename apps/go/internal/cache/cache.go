// Package cache wraps Redis. Every read path fails open (SPEC §6).
package cache

import (
	"context"
	"errors"
	"fmt"
	"log"
	"time"

	"github.com/redis/go-redis/v9"
)

type Cache struct {
	rdb *redis.Client
}

// New connects to Redis and retries PING until ctx expires.
func New(ctx context.Context, url string) (*Cache, error) {
	opts, err := redis.ParseURL(url)
	if err != nil {
		return nil, fmt.Errorf("parse REDIS_URL: %w", err)
	}
	opts.DisableIdentity = true // no CLIENT SETINFO round trip on each new connection
	opts.DialTimeout = 5 * time.Second
	opts.ReadTimeout = 3 * time.Second
	opts.WriteTimeout = 3 * time.Second
	opts.PoolSize = 64
	opts.MinIdleConns = 8
	rdb := redis.NewClient(opts)
	for {
		pctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		err = rdb.Ping(pctx).Err()
		cancel()
		if err == nil {
			return &Cache{rdb: rdb}, nil
		}
		log.Printf("redis not ready: %v", err)
		select {
		case <-ctx.Done():
			_ = rdb.Close()
			return nil, fmt.Errorf("redis: %w", err)
		case <-time.After(time.Second):
		}
	}
}

// Get returns the cached bytes. Any error (including a miss) is reported as ok=false.
func (c *Cache) Get(ctx context.Context, key string) ([]byte, bool) {
	b, err := c.rdb.Get(ctx, key).Bytes()
	if err != nil {
		if !errors.Is(err, redis.Nil) && ctx.Err() == nil {
			log.Printf("redis get %s: %v", key, err)
		}
		return nil, false
	}
	return b, true
}

// Set stores a value. Errors are logged and ignored.
func (c *Cache) Set(ctx context.Context, key string, val []byte, ttl time.Duration) {
	if err := c.rdb.Set(ctx, key, val, ttl).Err(); err != nil && ctx.Err() == nil {
		log.Printf("redis set %s: %v", key, err)
	}
}

// Del removes a key. Errors are logged and ignored.
func (c *Cache) Del(ctx context.Context, key string) {
	if err := c.rdb.Del(ctx, key).Err(); err != nil && ctx.Err() == nil {
		log.Printf("redis del %s: %v", key, err)
	}
}

// Incr implements the login rate-limit counter: INCR, and EXPIRE when the
// result is 1 (SPEC §4).
func (c *Cache) Incr(ctx context.Context, key string, ttl time.Duration) (int64, error) {
	n, err := c.rdb.Incr(ctx, key).Result()
	if err != nil {
		return 0, err
	}
	if n == 1 {
		if err := c.rdb.Expire(ctx, key, ttl).Err(); err != nil {
			return n, err
		}
	}
	return n, nil
}

func (c *Cache) Ping(ctx context.Context) error { return c.rdb.Ping(ctx).Err() }

func (c *Cache) Close() error { return c.rdb.Close() }
