// Command alert-receiver records local Alertmanager state transitions.
package main

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

const addr = "127.0.0.1:53125"
const areas = " eat shop stay ride fuel chat groups stories marketplace storefront orders work till locations catalogue payments assistant other "

type alert struct {
	Status   string
	Labels   struct{ Alertname, Area, Service string }
	StartsAt time.Time
}
type message struct {
	Version string
	Alerts  []alert
}
type state struct {
	sync.Mutex
	latest map[string]alert
	logger *log.Logger
}

func (a alert) key() string {
	if a.Labels.Service != "azaman-api" || (a.Status != "firing" && a.Status != "resolved") || a.StartsAt.IsZero() {
		return ""
	}
	area := a.Labels.Area
	switch a.Labels.Alertname {
	case "AzamanApiDown":
		if area == "" {
			return "AzamanApiDown"
		}
	case "AzamanHighLatency", "AzamanHighErrorRate":
		if area != "" && !strings.Contains(area, " ") && strings.Contains(areas, " "+area+" ") {
			return a.Labels.Alertname + "/" + area
		}
	}
	return ""
}

func (s *state) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Host != addr || r.Header.Get("Origin") != "" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Path == "/summary" && r.Method == "GET" {
		active := []string{}
		s.Lock()
		for key, v := range s.latest {
			if v.Status == "firing" {
				active = append(active, key)
			}
		}
		s.Unlock()
		sort.Strings(active)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"active": active})
		return
	}
	if r.URL.Path != "/alerts" || r.Method != "POST" {
		http.NotFound(w, r)
		return
	}
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10))
	var m message
	if d.Decode(&m) != nil || d.Decode(new(any)) != io.EOF || m.Version != "4" || len(m.Alerts) == 0 || len(m.Alerts) > 20 {
		w.WriteHeader(400)
		return
	}
	for _, a := range m.Alerts {
		if a.key() == "" {
			w.WriteHeader(400)
			return
		}
	}
	s.Lock()
	for _, a := range m.Alerts {
		key := a.key()
		old, ok := s.latest[key]
		if ok && (a.StartsAt.Before(old.StartsAt) || (a.StartsAt.Equal(old.StartsAt) && (old.Status == a.Status || old.Status == "resolved"))) {
			continue
		}
		s.latest[key] = a
		s.logger.Printf("%s %s", key, a.Status)
	}
	s.Unlock()
	w.WriteHeader(204)
}
func main() {
	srv := http.Server{Addr: addr, Handler: &state{latest: make(map[string]alert), logger: log.Default()}, ReadTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16384}
	log.Fatal(srv.ListenAndServe())
}
