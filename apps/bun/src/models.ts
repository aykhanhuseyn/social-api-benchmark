/** Row -> JSON mappers for the SPEC §3 objects. Key order follows the SPEC. */
import { num } from "./db.ts";
import { iso, isoReq } from "./http.ts";

type Int8 = string | number;

export interface UserSummaryRow {
  id: Int8;
  username: string;
  display_name: string;
  avatar_key: string | null;
}

export interface UserPublicRow extends UserSummaryRow {
  bio: string;
  follower_count: number;
  following_count: number;
  post_count: number;
  created_at: Date;
}

export interface MeRow extends UserPublicRow {
  email: string;
}

export interface UserSummary {
  id: number;
  username: string;
  display_name: string;
  avatar_url: string | null;
}

export interface UserPublic extends UserSummary {
  bio: string;
  follower_count: number;
  following_count: number;
  post_count: number;
  created_at: string;
}

export interface Me extends UserPublic {
  email: string;
}

export function userSummary(r: UserSummaryRow): UserSummary {
  const id = num(r.id);
  return {
    id,
    username: r.username,
    display_name: r.display_name,
    avatar_url: r.avatar_key === null ? null : `/api/users/${id}/avatar`,
  };
}

export function userPublic(r: UserPublicRow): UserPublic {
  const id = num(r.id);
  return {
    id,
    username: r.username,
    display_name: r.display_name,
    avatar_url: r.avatar_key === null ? null : `/api/users/${id}/avatar`,
    bio: r.bio,
    follower_count: num(r.follower_count),
    following_count: num(r.following_count),
    post_count: num(r.post_count),
    created_at: isoReq(r.created_at),
  };
}

export function me(r: MeRow): Me {
  return { ...userPublic(r), email: r.email };
}

/** Columns of the post projection (SPEC §8). */
export interface PostRow {
  id: Int8;
  body: string;
  created_at: Date;
  updated_at: Date | null;
  like_count: number;
  comment_count: number;
  author_id: Int8;
  username: string;
  display_name: string;
  avatar_key: string | null;
  media_id: Int8 | null;
  media_width: number | null;
  media_height: number | null;
  liked_by_me?: boolean;
  bookmarked_by_me?: boolean;
}

export interface MediaSummary {
  id: number;
  url: string;
  thumb_url: string;
  width: number;
  height: number;
}

export interface PublicPost {
  id: number;
  body: string;
  created_at: string;
  updated_at: string | null;
  author: UserSummary;
  media: MediaSummary | null;
  like_count: number;
  comment_count: number;
}

export interface Post extends PublicPost {
  liked_by_me: boolean;
  bookmarked_by_me: boolean;
}

function mediaSummaryOf(r: PostRow): MediaSummary | null {
  if (r.media_id === null) return null;
  const id = num(r.media_id);
  return { id, url: `/api/media/${id}/raw`, thumb_url: `/api/media/${id}/thumb`, width: num(r.media_width), height: num(r.media_height) };
}

function authorOf(r: PostRow): UserSummary {
  const id = num(r.author_id);
  return { id, username: r.username, display_name: r.display_name, avatar_url: r.avatar_key === null ? null : `/api/users/${id}/avatar` };
}

export function publicPost(r: PostRow): PublicPost {
  return {
    id: num(r.id),
    body: r.body,
    created_at: isoReq(r.created_at),
    updated_at: iso(r.updated_at),
    author: authorOf(r),
    media: mediaSummaryOf(r),
    like_count: num(r.like_count),
    comment_count: num(r.comment_count),
  };
}

export function post(r: PostRow): Post {
  return {
    id: num(r.id),
    body: r.body,
    created_at: isoReq(r.created_at),
    updated_at: iso(r.updated_at),
    author: authorOf(r),
    media: mediaSummaryOf(r),
    like_count: num(r.like_count),
    comment_count: num(r.comment_count),
    liked_by_me: r.liked_by_me === true,
    bookmarked_by_me: r.bookmarked_by_me === true,
  };
}

export const postCursor = (p: { id: number }): number => p.id;
export const userCursor = (u: { id: number }): number => u.id;

export interface MessageRow {
  id: Int8;
  sender_id: Int8;
  recipient_id: Int8;
  body: string;
  created_at: Date;
  read_at: Date | null;
}

export interface Message {
  id: number;
  sender_id: number;
  recipient_id: number;
  body: string;
  created_at: string;
  read_at: string | null;
}

export function message(r: MessageRow): Message {
  return {
    id: num(r.id),
    sender_id: num(r.sender_id),
    recipient_id: num(r.recipient_id),
    body: r.body,
    created_at: isoReq(r.created_at),
    read_at: iso(r.read_at),
  };
}

export interface MediaRow {
  id: Int8;
  user_id: Int8;
  object_key: string;
  thumb_key: string;
  content_type: string;
  size_bytes: number;
  width: number;
  height: number;
  created_at: Date;
}

export function media(r: Pick<MediaRow, "id" | "width" | "height" | "content_type" | "size_bytes" | "created_at">) {
  const id = num(r.id);
  return {
    id,
    url: `/api/media/${id}/raw`,
    thumb_url: `/api/media/${id}/thumb`,
    width: num(r.width),
    height: num(r.height),
    content_type: r.content_type,
    size: num(r.size_bytes),
    created_at: isoReq(r.created_at),
  };
}
