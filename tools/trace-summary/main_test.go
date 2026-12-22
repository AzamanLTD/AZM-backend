package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestAggregate(t *testing.T) {
	b := &bucket{errors: 1}
	for i := 20; i > 0; i-- {
		b.duration = append(b.duration, int64(i*1000))
	}
	got := summarize(map[string]*bucket{"eat": b})
	if len(got) != 1 || got["eat"] != (report{20, 0, 1, 19}) {
		t.Fatal(got)
	}
}
func TestPrivacyAndFailure(t *testing.T) {
	for _, tc := range []struct {
		body string
		code int
	}{
		{`{"result":{}}`, 200}, {`{"result":null}`, 503}, {`{"result":{}}{"error":{"msg":"secret"}}`, 503}, {"secret", 503},
		{`{"result":{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"azaman-backend"}}]},"scopeSpans":[{"spans":[{"kind":2,"startTimeUnixNano":"10","endTimeUnixNano":"3210010","attributes":[{"key":"http.route","value":{"stringValue":"/api/group-chats/secret"}},{"key":"http.status_code","value":{"intValue":"200"}} ]}]}]}]}}`, 200},
	} {
		client := &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
			if !strings.HasPrefix(r.URL.String(), source+"&query.start_time_min=") {
				t.Fatal(r.URL)
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(tc.body))}, nil
		})}
		w := httptest.NewRecorder()
		handler(client).ServeHTTP(w, httptest.NewRequest("GET", "http://127.0.0.1:53121/summary", nil))
		if w.Code != tc.code || strings.Contains(w.Body.String(), "secret") || (strings.Contains(tc.body, "group-chats") && !strings.Contains(w.Body.String(), "groups")) {
			t.Fatal(w.Code, w.Body)
		}
	}
}
func TestLabels(t *testing.T) {
	for route, label := range map[string]string{"/api/business-os/hotel/tasks": "stay", "/api/transit/search": "ride", "/api/business-os/retail/products": "shop", "/api/stories": "stories", "/api/business/locations": "locations", "/api/fuel-fake": "", "/api/business-os/employees/me": "work", "/api/business-os/pos/order": "till", "/api/business/:bizId/products": "catalogue"} {
		if area(route) != label {
			t.Fatal(route)
		}
	}
}

func TestDirectChatRoutes(t *testing.T) {
	for route, want := range map[string]string{
		"/api/friends/chat/:friendshipId/messages": "chat",
		"/api/friends/chat/messages/:id/edit":      "chat",
		"/api/chat/upload/image":                   "chat",
		"/api/friends":                             "",
		"/api/friends/chatty":                      "",
		"/api/friends/transfer":                    "",
	} {
		if got := area(route); got != want {
			t.Errorf("%s: got %q, want %q", route, got, want)
		}
	}
}
