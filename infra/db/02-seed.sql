-- Deterministic seed. Run with: psql -v scale=1.0 -f 02-seed.sql
-- scale=1.0 -> 50k users, 500k posts, 2M likes, ~1M follows, 500k comments.
-- All seeded users have password "password123" (bcrypt cost 10).
\set ON_ERROR_STOP on
SELECT setseed(0.42);

SELECT greatest(100, (50000 * :scale)::int) AS nu \gset
SELECT :nu * 10 AS np, :nu * 20 AS nf, :nu * 40 AS nl, :nu * 10 AS nc,
       :nu * 4 AS nb, :nu * 10 AS nn, :nu * 6 AS nm \gset

-- users -----------------------------------------------------------------
INSERT INTO users (username, email, password_hash, display_name, bio, created_at)
SELECT 'user' || g,
       'user' || g || '@example.com',
       '$2a$10$xIxD3YB8JV3fkp9RFpNGVu0KaPXiN3mAd6hGFEKTVYsifVUoJI01y',
       'User ' || g,
       CASE WHEN g % 3 = 0 THEN 'Hello, I am user ' || g || '. I like coffee, code and music.' ELSE '' END,
       now() - interval '365 days' + (g::float8 / :nu) * interval '335 days'
FROM generate_series(1, :nu) g;

-- hashtags --------------------------------------------------------------
INSERT INTO hashtags (tag)
SELECT 'tag' || g FROM generate_series(1, 200) g;

-- follows: skewed toward low ids (popular users) ------------------------
INSERT INTO follows (follower_id, followee_id, created_at)
SELECT f, e, now() - random() * interval '300 days'
FROM (
  SELECT 1 + ((g - 1) % :nu) AS f,
         1 + floor(:nu * power(random(), 2.5))::bigint AS e
  FROM generate_series(1, :nf) g
) s
WHERE f <> e
ON CONFLICT DO NOTHING;

-- posts: ids increase with created_at (last 30 days) ---------------------
INSERT INTO posts (user_id, body, created_at)
SELECT 1 + floor(:nu * power(random(), 1.8))::bigint,
       (SELECT string_agg(w.a[1 + floor(random() * array_length(w.a, 1))::int], ' ')
          FROM generate_series(1, 6 + (g % 20)) x,
               (SELECT ARRAY['the','a','today','coffee','code','music','great','new','love','post',
                             'world','idea','team','weekend','travel','food','photo','city','night','morning',
                             'build','ship','learn','read','book','movie','game','run','sun','rain',
                             'happy','tired','work','home','friends','family','launch','release','bug','fix',
                             'rust','go','java','bun','dotnet','postgres','redis','fast','slow','performance'] AS a) w
         WHERE x > -g)
       || CASE WHEN g % 5 = 0 THEN ' #tag' || (1 + floor(200 * power(random(), 2))::int)
               WHEN g % 5 = 1 THEN ' #tag' || (1 + floor(200 * power(random(), 2))::int)
                                || ' #tag' || (1 + floor(200 * random())::int)
               ELSE '' END,
       now() - interval '30 days' + (g::float8 / :np) * interval '30 days'
FROM generate_series(1, :np) g;

INSERT INTO post_hashtags (post_id, hashtag_id)
SELECT DISTINCT p.id, h.id
FROM posts p
CROSS JOIN LATERAL regexp_matches(p.body, '#([A-Za-z0-9_]{1,50})', 'g') m
JOIN hashtags h ON h.tag = lower(m[1]);

-- likes: skewed toward recent posts --------------------------------------
INSERT INTO likes (user_id, post_id, created_at)
SELECT 1 + floor(:nu * random())::bigint,
       least(:np, 1 + floor(:np * (1 - power(random(), 3)))::bigint),
       now() - random() * interval '30 days'
FROM generate_series(1, :nl) g
ON CONFLICT DO NOTHING;

-- comments ---------------------------------------------------------------
INSERT INTO comments (post_id, user_id, body, created_at)
SELECT least(:np, 1 + floor(:np * (1 - power(random(), 3)))::bigint),
       1 + floor(:nu * random())::bigint,
       (ARRAY['Nice!','Totally agree','Interesting take','Love this','Not sure about that',
              'Great post, thanks for sharing','Haha','Same here','Can you explain more?','Wow'])[1 + (g % 10)],
       now() - interval '30 days' + (g::float8 / :nc) * interval '30 days'
FROM generate_series(1, :nc) g;

-- bookmarks --------------------------------------------------------------
INSERT INTO bookmarks (user_id, post_id, created_at)
SELECT 1 + floor(:nu * random())::bigint,
       1 + floor(:np * random())::bigint,
       now() - random() * interval '30 days'
FROM generate_series(1, :nb) g
ON CONFLICT DO NOTHING;

-- notifications ----------------------------------------------------------
INSERT INTO notifications (user_id, actor_id, type, post_id, created_at, read_at)
SELECT CASE WHEN t = 'follow' THEN 1 + floor(:nu * power(random(), 2))::bigint ELSE p.user_id END,
       s.actor, s.t,
       CASE WHEN t = 'follow' THEN NULL ELSE p.id END,
       s.ts,
       CASE WHEN random() < 0.7 THEN s.ts + interval '1 hour' END
FROM (
  SELECT g,
         1 + floor(:nu * random())::bigint AS actor,
         (ARRAY['follow','like','comment'])[1 + (g % 3)] AS t,
         1 + floor(:np * random())::bigint AS pid,
         now() - interval '30 days' + (g::float8 / :nn) * interval '30 days' AS ts
  FROM generate_series(1, :nn) g
) s
JOIN posts p ON p.id = s.pid
ORDER BY s.g;
DELETE FROM notifications WHERE user_id = actor_id;

-- messages: ~nu*2 conversations ------------------------------------------
INSERT INTO messages (sender_id, recipient_id, body, created_at, read_at)
SELECT CASE WHEN r < 0.5 THEN a ELSE b END,
       CASE WHEN r < 0.5 THEN b ELSE a END,
       (ARRAY['Hey!','How are you?','See you tomorrow','Did you see the new release?','lol',
              'Sending the file now','Thanks!','Coffee later?','Good night','On my way'])[1 + (g % 10)],
       ts,
       CASE WHEN random() < 0.8 THEN ts + interval '10 minutes' END
FROM (
  SELECT g, k, r, ts,
         1 + (k * 7919) % :nu AS a,
         1 + ((k * 7919) % :nu + 1 + (k % 50)) % :nu AS b
  FROM (
    SELECT g,
           floor(random() * :nu * 2)::bigint AS k,
           random() AS r,
           now() - interval '30 days' + (g::float8 / :nm) * interval '30 days' AS ts
    FROM generate_series(1, :nm) g
  ) q
) s
WHERE a <> b
ORDER BY g;

-- denormalized counters --------------------------------------------------
UPDATE users u SET follower_count = c.n FROM (SELECT followee_id AS id, count(*) n FROM follows GROUP BY 1) c WHERE u.id = c.id;
UPDATE users u SET following_count = c.n FROM (SELECT follower_id AS id, count(*) n FROM follows GROUP BY 1) c WHERE u.id = c.id;
UPDATE users u SET post_count = c.n FROM (SELECT user_id AS id, count(*) n FROM posts GROUP BY 1) c WHERE u.id = c.id;
UPDATE posts p SET like_count = c.n FROM (SELECT post_id AS id, count(*) n FROM likes GROUP BY 1) c WHERE p.id = c.id;
UPDATE posts p SET comment_count = c.n FROM (SELECT post_id AS id, count(*) n FROM comments GROUP BY 1) c WHERE p.id = c.id;
