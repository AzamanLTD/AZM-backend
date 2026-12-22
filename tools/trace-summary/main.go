// Command trace-summary reports sampled HTTP server spans from local Jaeger.
// The response has fixed labels. No trace identifiers or arbitrary tags leave this process.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

const source = "http://127.0.0.1:16686/api/v3/traces?query.service_name=azaman-backend&query.search_depth=100"

type report struct {
	Samples      int
	ClientErrors int
	ServerErrors int
	P95Millis    float64
}
type bucket struct {
	duration []int64
	refusals int
	errors   int
}

func area(route string) string {
	parts := strings.Split(strings.TrimPrefix(route, "/"), "/")
	if len(parts) < 2 || parts[0] != "api" {
		return ""
	}
	key := parts[1]
	if key == "friends" && len(parts) > 2 && parts[2] == "chat" {
		return "chat"
	}
	// Shared routes cannot tell us the merchant's vertical.
	if key == "business" {
		for _, part := range parts[2:] {
			switch part {
			case "locations":
				return "locations"
			case "products":
				return "catalogue"
			}
		}
	}
	if key == "marketplace" && len(parts) > 2 && parts[2] == "transit" {
		return "ride"
	}
	if key == "business-os" && len(parts) > 2 {
		key = parts[2]
	}
	switch key {
	case "pos":
		return "till"
	case "locations":
		return "locations"
	case "dine-in", "kitchen":
		return "eat"
	case "retail", "shop":
		return "shop"
	case "transit":
		return "ride"
	case "stays", "hotel":
		return "stay"
	case "fuel":
		return "fuel"
	case "stories":
		return "stories"
	case "group-chats":
		return "groups"
	case "chat", "direct-messages", "messages", "team-chat":
		return "chat"
	case "marketplace":
		return "marketplace"
	case "storefront":
		return "storefront"
	case "orders":
		return "orders"
	case "employees":
		return "work"
	}
	return ""
}

func summarize(groups map[string]*bucket) map[string]report {
	out := map[string]report{}
	for k, b := range groups {
		sort.Slice(b.duration, func(i, j int) bool { return b.duration[i] < b.duration[j] })
		n := len(b.duration)
		out[k] = report{n, b.refusals, b.errors, float64(b.duration[(95*n-1)/100]) / 1000}
	}
	return out
}

type attribute struct {
	Key   string
	Value struct{ StringValue, IntValue string }
}
type resource struct {
	Resource   struct{ Attributes []attribute }
	ScopeSpans []struct {
		Spans []struct {
			Kind                               int
			StartTimeUnixNano, EndTimeUnixNano string
			Attributes                         []attribute
		}
	}
}

func read(ctx context.Context, client *http.Client) (map[string]report, error) {
	now := time.Now().UTC()
	url := source + "&query.start_time_min=" + now.Add(-15*time.Minute).Format(time.RFC3339Nano) + "&query.start_time_max=" + now.Format(time.RFC3339Nano)
	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return nil, err
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	invalid := errors.New("trace data unavailable")
	if res.StatusCode != 200 {
		return nil, invalid
	}
	const limit = 8 << 20
	body, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || len(body) > limit {
		return nil, invalid
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	groups := map[string]*bucket{}
	for {
		var envelope struct {
			Result *struct{ ResourceSpans []resource }
			Error  json.RawMessage
		}
		err := decoder.Decode(&envelope)
		if err == io.EOF {
			break
		}
		if err != nil || envelope.Result == nil || len(envelope.Error) > 0 {
			return nil, invalid
		}
		for _, rs := range envelope.Result.ResourceSpans {
			var service string
			for _, attr := range rs.Resource.Attributes {
				if attr.Key == "service.name" {
					service = attr.Value.StringValue
				}
			}
			if service != "azaman-backend" {
				continue
			}
			for _, scope := range rs.ScopeSpans {
				for _, s := range scope.Spans {
					if s.Kind != 2 {
						continue
					}
					start, e1 := strconv.ParseInt(s.StartTimeUnixNano, 10, 64)
					end, e2 := strconv.ParseInt(s.EndTimeUnixNano, 10, 64)
					if e1 != nil || e2 != nil || start <= 0 || end < start {
						continue
					}
					var route string
					var status int
					for _, a := range s.Attributes {
						switch a.Key {
						case "http.route":
							route = a.Value.StringValue
						case "http.status_code", "http.response.status_code":
							status, _ = strconv.Atoi(a.Value.IntValue)
						}
					}
					key := area(route)
					if key == "" || status < 100 || status >= 600 {
						continue
					}
					if groups[key] == nil {
						groups[key] = &bucket{}
					}
					b := groups[key]
					b.duration = append(b.duration, (end-start)/1000)
					if status >= 500 {
						b.errors++
					} else if status >= 400 {
						b.refusals++
					}
				}
			}
		}
	}
	return summarize(groups), nil
}

func handler(client *http.Client) http.Handler {
	mux := http.NewServeMux()
	busy := make(chan struct{}, 1)
	mux.HandleFunc("GET /summary", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Host != "127.0.0.1:53121" || r.Header.Get("Origin") != "" {
			http.Error(w, "local access only", 403)
			return
		}
		select {
		case busy <- struct{}{}:
			defer func() { <-busy }()
		default:
			http.Error(w, "busy", 429)
			return
		}
		data, err := read(r.Context(), client)
		if err != nil {
			http.Error(w, "trace data unavailable", 503)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"sampled": true, "lookbackMinutes": 15, "traceLimit": 100, "areas": data})
	})
	return mux
}
func main() {
	client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	server := http.Server{Addr: "127.0.0.1:53121", Handler: handler(client), ReadHeaderTimeout: 2 * time.Second, WriteTimeout: 5 * time.Second, IdleTimeout: 10 * time.Second}
	log.Fatal(server.ListenAndServe())
}
