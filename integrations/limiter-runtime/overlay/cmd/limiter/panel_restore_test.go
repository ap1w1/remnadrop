package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sirupsen/logrus"

	"github.com/remnawave/limiter/internal/api"
	"github.com/remnawave/limiter/internal/config"
	"github.com/remnawave/limiter/internal/telegram"
)

func TestEmbeddedPanelActionsKeepCommittedDeadlineOnQueueFailure(t *testing.T) {
	t.Setenv("REMNADROP_PANEL_CONTROL_SOCKET", "panel.sock")
	requests := make(chan string, 10)
	bridge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.Method + " " + r.URL.RequestURI()
		if r.URL.Path == "/api/users/9/actions/disable" {
			http.Error(w, "permanent block", http.StatusBadRequest)
		}
	}))
	defer bridge.Close()
	logger := logrus.New()
	logger.SetOutput(io.Discard)
	store := &timerFailBackend{}
	client := api.NewClient(bridge.URL, "test-token")
	handle := newActionHandler(client, store, config.NewProvider(&config.Config{AutoDisableDuration: 15}), logger)
	for _, tc := range []struct {
		action telegram.Action
		path   string
	}{
		{telegram.Action{Name: "disable", UserID: 7}, "disable?minutes=0&automatic=false"},
		{telegram.Action{Name: "disable_temp", UserID: 7, Minutes: 30}, "disable?minutes=30&automatic=false"},
		{telegram.Action{Name: "disable_temp", UserID: 7}, "disable?minutes=15&automatic=false"},
		{telegram.Action{Name: "enable", UserID: 7}, "enable"},
	} {
		if err := handle(context.Background(), tc.action); err != nil {
			t.Fatal(err)
		}
		if len(requests) != 1 || <-requests != "POST /api/users/7/actions/"+tc.path {
			t.Fatalf("wrong bridge request or extra rollback for %s", tc.path)
		}
	}
	if err := handle(context.Background(), telegram.Action{Name: "disable_temp", UserID: 9, Minutes: 20}); err == nil {
		t.Fatal("a rejected temporary block must not schedule a restore")
	}
	if got := strings.Join(store.calls, "|"); got != "unrestore 7|restore 7 in 30m0s|restore 7 in 15m0s|unrestore 7" {
		t.Fatalf("unexpected Redis calls: %s", got)
	}
}
