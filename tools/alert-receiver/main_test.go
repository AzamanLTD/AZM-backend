package main

import (
	"bytes"
	"log"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

const body = `{"version":"4","alerts":[{"startsAt":"2026-12-19T10:00:00Z","labels":{"service":"azaman-api","alertname":"AzamanHighLatency","area":"shop","private":"customer"},"status":"firing","annotations":{"text":"customer"}}]}`

func (s *state) send(data string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "http://"+addr+"/alerts", strings.NewReader(data))
	if data == "" {
		r = httptest.NewRequest("GET", "http://"+addr+"/summary", nil)
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}
func TestDelivery(t *testing.T) {
	var logs bytes.Buffer
	s := &state{latest: make(map[string]alert), logger: log.New(&logs, "", 0)}
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if s.send(body).Code != 204 {
				t.Error("delivery failed")
			}
		}()
	}
	wg.Wait()
	if s.send("").Body.String() != "{\"active\":[\"AzamanHighLatency/shop\"]}\n" {
		t.Fatal("missing active")
	}
	s.send(strings.Replace(body, "firing", "resolved", 1))
	s.send(body)
	if s.send("").Body.String() != "{\"active\":[]}\n" {
		t.Fatal("stale replay")
	}
	if logs.String() != "AzamanHighLatency/shop firing\nAzamanHighLatency/shop resolved\n" {
		t.Fatal(logs.String())
	}
	s.send(strings.Replace(body, "10:00", "11:00", 1))
	if !strings.Contains(s.send("").Body.String(), "shop") {
		t.Fatal("new incident lost")
	}
}
func TestReject(t *testing.T) {
	s := &state{}
	for _, data := range []string{"{}", body + body, strings.Repeat(" ", 131073) + body, strings.Replace(body, "shop", "shop stay", 1), strings.Replace(body, "shop", "user", 1), strings.Replace(body, "firing", "fault", 1), strings.Replace(body, "AzamanHighLatency", "unknown", 1)} {
		if s.send(data).Code != 400 {
			t.Fatal("invalid alert accepted")
		}
	}
}
