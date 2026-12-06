// Package model holds the JSON response objects of SPEC §3.
package model

import (
	"strconv"
	"time"
)

// Time marshals as UTC ISO-8601 with milliseconds (truncated) and "Z".
type Time time.Time

const tsLayout = "2006-01-02T15:04:05.000Z"

func (t Time) MarshalJSON() ([]byte, error) {
	b := make([]byte, 0, len(tsLayout)+2)
	b = append(b, '"')
	b = time.Time(t).UTC().AppendFormat(b, tsLayout)
	return append(b, '"'), nil
}

// FormatTime returns the SPEC timestamp string.
func FormatTime(t time.Time) string { return t.UTC().Format(tsLayout) }

// TimePtr converts a nullable column value.
func TimePtr(t *time.Time) *Time {
	if t == nil {
		return nil
	}
	v := Time(*t)
	return &v
}

type UserSummary struct {
	ID          int64   `json:"id"`
	Username    string  `json:"username"`
	DisplayName string  `json:"display_name"`
	AvatarURL   *string `json:"avatar_url"`
}

// AvatarURL returns "/api/users/{id}/avatar" when the user has an avatar.
func AvatarURL(id int64, key *string) *string {
	if key == nil {
		return nil
	}
	s := "/api/users/" + strconv.FormatInt(id, 10) + "/avatar"
	return &s
}

type UserPublic struct {
	UserSummary
	Bio            string `json:"bio"`
	FollowerCount  int32  `json:"follower_count"`
	FollowingCount int32  `json:"following_count"`
	PostCount      int32  `json:"post_count"`
	CreatedAt      Time   `json:"created_at"`
}

type Me struct {
	UserPublic
	Email string `json:"email"`
}

type MediaSummary struct {
	ID       int64  `json:"id"`
	URL      string `json:"url"`
	ThumbURL string `json:"thumb_url"`
	Width    int32  `json:"width"`
	Height   int32  `json:"height"`
}

// NewMediaSummary fills the URLs from the id.
func NewMediaSummary(id int64, w, h int32) MediaSummary {
	s := "/api/media/" + strconv.FormatInt(id, 10)
	return MediaSummary{ID: id, URL: s + "/raw", ThumbURL: s + "/thumb", Width: w, Height: h}
}

type Media struct {
	MediaSummary
	ContentType string `json:"content_type"`
	Size        int32  `json:"size"`
	CreatedAt   Time   `json:"created_at"`
}

type PublicPost struct {
	ID           int64         `json:"id"`
	Body         string        `json:"body"`
	CreatedAt    Time          `json:"created_at"`
	UpdatedAt    *Time         `json:"updated_at"`
	Author       UserSummary   `json:"author"`
	Media        *MediaSummary `json:"media"`
	LikeCount    int32         `json:"like_count"`
	CommentCount int32         `json:"comment_count"`
}

type Post struct {
	PublicPost
	LikedByMe      bool `json:"liked_by_me"`
	BookmarkedByMe bool `json:"bookmarked_by_me"`
}

type Comment struct {
	ID        int64       `json:"id"`
	PostID    int64       `json:"post_id"`
	Author    UserSummary `json:"author"`
	Body      string      `json:"body"`
	CreatedAt Time        `json:"created_at"`
}

type Notification struct {
	ID        int64       `json:"id"`
	Type      string      `json:"type"`
	Actor     UserSummary `json:"actor"`
	PostID    *int64      `json:"post_id"`
	CreatedAt Time        `json:"created_at"`
	Read      bool        `json:"read"`
}

type Message struct {
	ID          int64  `json:"id"`
	SenderID    int64  `json:"sender_id"`
	RecipientID int64  `json:"recipient_id"`
	Body        string `json:"body"`
	CreatedAt   Time   `json:"created_at"`
	ReadAt      *Time  `json:"read_at"`
}

type Conversation struct {
	User        UserSummary `json:"user"`
	LastMessage Message     `json:"last_message"`
	UnreadCount int64       `json:"unread_count"`
}

type Suggestion struct {
	User        UserSummary `json:"user"`
	MutualCount int64       `json:"mutual_count"`
}

type TagCount struct {
	Tag   string `json:"tag"`
	Count int64  `json:"count"`
}

type TrendingTag struct {
	Tag       string `json:"tag"`
	PostCount int64  `json:"post_count"`
}

type UserStats struct {
	UserID           int64      `json:"user_id"`
	Posts            int32      `json:"posts"`
	Followers        int32      `json:"followers"`
	Following        int32      `json:"following"`
	LikesReceived    int64      `json:"likes_received"`
	CommentsReceived int64      `json:"comments_received"`
	TopHashtags      []TagCount `json:"top_hashtags"`
}

type Stats struct {
	Users       int64  `json:"users"`
	Posts       int64  `json:"posts"`
	Comments    int64  `json:"comments"`
	Likes       int64  `json:"likes"`
	Follows     int64  `json:"follows"`
	GeneratedAt string `json:"generated_at"`
}

type Relationship struct {
	Following  bool `json:"following"`
	FollowedBy bool `json:"followed_by"`
}

type AuthResponse struct {
	Token string `json:"token"`
	User  Me     `json:"user"`
}

type TokenResponse struct {
	Token string `json:"token"`
}

type Count struct {
	Count int64 `json:"count"`
}

// Page is a cursor-paginated list (SPEC §2.2).
type Page[T any] struct {
	Items      []T    `json:"items"`
	NextCursor *int64 `json:"next_cursor"`
}

// List is a non-paginated list.
type List[T any] struct {
	Items []T `json:"items"`
}
