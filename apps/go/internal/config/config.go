// Package config reads the runtime configuration from environment variables (SPEC §1).
package config

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
)

type Config struct {
	Port        string
	DatabaseURL string
	DBPoolMax   int32
	RedisURL    string
	S3Endpoint  string
	S3AccessKey string
	S3SecretKey string
	S3Bucket    string
	S3Region    string
	JWTSecret   []byte
}

// Load reads all variables and returns one error that lists every missing one.
func Load() (*Config, error) {
	var missing []string
	req := func(name string) string {
		v := strings.TrimSpace(os.Getenv(name))
		if v == "" {
			missing = append(missing, name)
		}
		return v
	}
	opt := func(name, def string) string {
		if v := strings.TrimSpace(os.Getenv(name)); v != "" {
			return v
		}
		return def
	}

	c := &Config{
		Port:        opt("PORT", "8080"),
		DatabaseURL: req("DATABASE_URL"),
		RedisURL:    req("REDIS_URL"),
		S3Endpoint:  req("S3_ENDPOINT"),
		S3AccessKey: req("S3_ACCESS_KEY"),
		S3SecretKey: req("S3_SECRET_KEY"),
		S3Bucket:    req("S3_BUCKET"),
		S3Region:    opt("S3_REGION", "us-east-1"),
	}
	// The secret is used byte-for-byte (not trimmed), the same as other apps.
	if req("JWT_SECRET") != "" {
		c.JWTSecret = []byte(os.Getenv("JWT_SECRET"))
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("missing required environment variables: %s", strings.Join(missing, ", "))
	}

	pool, err := strconv.Atoi(opt("DB_POOL_MAX", "20"))
	if err != nil || pool < 1 || pool > 1000 {
		return nil, errors.New("DB_POOL_MAX must be an integer in 1..1000")
	}
	c.DBPoolMax = int32(pool)

	if _, err := strconv.Atoi(c.Port); err != nil {
		return nil, errors.New("PORT must be a number")
	}
	return c, nil
}
