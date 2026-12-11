package monitor

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sirupsen/logrus"

	"github.com/remnawave/limiter/internal/api"
	"github.com/remnawave/limiter/internal/config"
	"github.com/remnawave/limiter/internal/i18n"
)

func TestEmbeddedAutoDisableAndRestoreUsePanelDeadline(t *testing.T) {
	t.Setenv("REMNADROP_PANEL_CONTROL_SOCKET", "panel.sock")
	t.Setenv("WEBHOOK_URL", "")
	requests := make(chan string, 10)
	bridge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.Method + " " + r.URL.RequestURI()
	}))
	defer bridge.Close()
	h := newHarness(t, func(c *config.Config) {
		autoMode(c)
		c.AutoDisableDuration = 45
	})
	h.m.api = api.NewClient(bridge.URL, "test-token")
	h.cacheUser(1, 2)
	h.store.failOn("SetRestoreTimer", errors.New("queue unavailable"))
	h.checkUser(1, violatingIPs...)
	if len(requests) != 1 || <-requests != "POST /api/users/1/actions/disable?minutes=45&automatic=true" {
		t.Fatal("automatic disable must send the deadline")
	}
	if h.store.called("SetRestoreTimer") != 1 || len(h.bot.auto) != 1 ||
		!strings.Contains(h.bot.auto[0].text, i18n.T("alert.restores_at")) {
		t.Fatal("an unavailable working queue must not turn a temporary block into a permanent one")
	}
	h.m.restoreUser(context.Background(), "1", h.store.lease)
	if len(requests) != 1 || <-requests != "POST /api/users/1/actions/enable?restore=true" {
		t.Fatal("a leased restore must ask the panel to verify the deadline")
	}
	if len(h.store.completed) != 1 {
		t.Fatal("restore lease was not completed")
	}
}

func TestEmbeddedStaleRestoreClearsLeaseWithoutNotification(t *testing.T) {
	t.Setenv("REMNADROP_PANEL_CONTROL_SOCKET", "panel.sock")
	t.Setenv("WEBHOOK_URL", "")
	h := newHarness(t, nil)
	h.store.attempts[42] = 2
	h.panel.failOn("EnableUser", alreadyEnabledErr())
	h.m.restoreUser(context.Background(), "42", h.store.lease)
	if len(h.store.completed) != 1 || h.store.completed[0] != "42" ||
		h.store.attempts[42] != 0 || len(h.store.rescheduled) != 0 {
		t.Fatal("stale restore must clear its lease and attempts without retrying")
	}
	if len(h.bot.messages) > 0 || h.logs.has(logrus.InfoLevel, i18n.T("log.user_restored")) {
		t.Fatal("a stale restore is not a successful subscription reactivation")
	}
}
