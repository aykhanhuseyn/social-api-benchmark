-- Indexes and counter triggers. FIXED: apps must not change them.
\set ON_ERROR_STOP on

CREATE UNIQUE INDEX users_username_lower_uq ON users (lower(username));
CREATE UNIQUE INDEX users_email_lower_uq    ON users (lower(email));
CREATE INDEX users_username_prefix ON users (lower(username) text_pattern_ops);
CREATE INDEX users_follower_count  ON users (follower_count DESC, id ASC);

CREATE INDEX follows_followee ON follows (followee_id, follower_id);

CREATE INDEX media_user ON media (user_id);

CREATE INDEX posts_user_id    ON posts (user_id, id DESC);
CREATE INDEX posts_created_at ON posts (created_at);
CREATE INDEX posts_search     ON posts USING GIN (search);
CREATE INDEX posts_media      ON posts (media_id) WHERE media_id IS NOT NULL;

CREATE INDEX likes_post ON likes (post_id, user_id);

CREATE INDEX comments_post ON comments (post_id, id DESC);
CREATE INDEX comments_user ON comments (user_id);

CREATE INDEX bookmarks_post ON bookmarks (post_id);

CREATE INDEX post_hashtags_post ON post_hashtags (post_id);

CREATE INDEX notifications_user   ON notifications (user_id, id DESC);
CREATE INDEX notifications_unread ON notifications (user_id) WHERE read_at IS NULL;
CREATE INDEX notifications_actor  ON notifications (actor_id);
CREATE INDEX notifications_post   ON notifications (post_id) WHERE post_id IS NOT NULL;

CREATE INDEX messages_pair_out ON messages (sender_id, recipient_id, id DESC);
CREATE INDEX messages_pair_in  ON messages (recipient_id, sender_id, id DESC);

-- counter triggers ---------------------------------------------------------
CREATE FUNCTION trg_follows_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE users SET following_count = following_count + 1 WHERE id = NEW.follower_id;
    UPDATE users SET follower_count  = follower_count  + 1 WHERE id = NEW.followee_id;
  ELSE
    UPDATE users SET following_count = following_count - 1 WHERE id = OLD.follower_id;
    UPDATE users SET follower_count  = follower_count  - 1 WHERE id = OLD.followee_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER follows_count AFTER INSERT OR DELETE ON follows
  FOR EACH ROW EXECUTE FUNCTION trg_follows_count();

CREATE FUNCTION trg_posts_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE users SET post_count = post_count + 1 WHERE id = NEW.user_id;
  ELSE
    UPDATE users SET post_count = post_count - 1 WHERE id = OLD.user_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER posts_count AFTER INSERT OR DELETE ON posts
  FOR EACH ROW EXECUTE FUNCTION trg_posts_count();

CREATE FUNCTION trg_likes_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE posts SET like_count = like_count + 1 WHERE id = NEW.post_id;
  ELSE
    UPDATE posts SET like_count = like_count - 1 WHERE id = OLD.post_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER likes_count AFTER INSERT OR DELETE ON likes
  FOR EACH ROW EXECUTE FUNCTION trg_likes_count();

CREATE FUNCTION trg_comments_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE posts SET comment_count = comment_count + 1 WHERE id = NEW.post_id;
  ELSE
    UPDATE posts SET comment_count = comment_count - 1 WHERE id = OLD.post_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER comments_count AFTER INSERT OR DELETE ON comments
  FOR EACH ROW EXECUTE FUNCTION trg_comments_count();

VACUUM ANALYZE;
