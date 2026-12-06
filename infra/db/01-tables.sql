-- Social benchmark schema. FIXED: apps must not change it.
-- Tables first; indexes and triggers come after the seed (03-indexes-triggers.sql).

CREATE TABLE users (
  id               BIGSERIAL PRIMARY KEY,
  username         VARCHAR(30)  NOT NULL,
  email            VARCHAR(254) NOT NULL,
  password_hash    TEXT         NOT NULL,
  display_name     VARCHAR(50)  NOT NULL,
  bio              VARCHAR(280) NOT NULL DEFAULT '',
  avatar_key       TEXT,
  follower_count   INT          NOT NULL DEFAULT 0,
  following_count  INT          NOT NULL DEFAULT 0,
  post_count       INT          NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE TABLE follows (
  follower_id  BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followee_id  BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (follower_id, followee_id),
  CHECK (follower_id <> followee_id)
);

CREATE TABLE media (
  id            BIGSERIAL PRIMARY KEY,
  user_id       BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  object_key    TEXT        NOT NULL,
  thumb_key     TEXT        NOT NULL,
  content_type  TEXT        NOT NULL,
  size_bytes    INT         NOT NULL,
  width         INT         NOT NULL,
  height        INT         NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE posts (
  id             BIGSERIAL PRIMARY KEY,
  user_id        BIGINT       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body           VARCHAR(500) NOT NULL,
  media_id       BIGINT       REFERENCES media(id) ON DELETE SET NULL,
  like_count     INT          NOT NULL DEFAULT 0,
  comment_count  INT          NOT NULL DEFAULT 0,
  search         TSVECTOR     GENERATED ALWAYS AS (to_tsvector('english', body)) STORED,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ
);

CREATE TABLE likes (
  user_id     BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id     BIGINT      NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, post_id)
);

CREATE TABLE comments (
  id          BIGSERIAL PRIMARY KEY,
  post_id     BIGINT       NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id     BIGINT       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body        VARCHAR(300) NOT NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE TABLE bookmarks (
  user_id     BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id     BIGINT      NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, post_id)
);

CREATE TABLE hashtags (
  id   SERIAL PRIMARY KEY,
  tag  VARCHAR(50) NOT NULL UNIQUE
);

CREATE TABLE post_hashtags (
  post_id     BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  hashtag_id  INT    NOT NULL REFERENCES hashtags(id) ON DELETE CASCADE,
  PRIMARY KEY (hashtag_id, post_id)
);

CREATE TABLE notifications (
  id          BIGSERIAL PRIMARY KEY,
  user_id     BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id    BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type        VARCHAR(16) NOT NULL CHECK (type IN ('follow', 'like', 'comment')),
  post_id     BIGINT      REFERENCES posts(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at     TIMESTAMPTZ
);

CREATE TABLE messages (
  id            BIGSERIAL PRIMARY KEY,
  sender_id     BIGINT        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id  BIGINT        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body          VARCHAR(1000) NOT NULL,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
  read_at       TIMESTAMPTZ,
  CHECK (sender_id <> recipient_id)
);
