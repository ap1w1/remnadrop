package api

import (
	"context"
	"os"
	"strconv"
)

// Keep the upstream API unchanged for stand-alone clients. Scope each marker
// to one request, including its retries, without mutating the shared Client.
type panelDisableKey struct{}
type panelRestoreKey struct{}

func WithPanelDisable(ctx context.Context, minutes int, automatic bool) context.Context {
	if os.Getenv("REMNADROP_PANEL_CONTROL_SOCKET") == "" {
		return ctx
	}
	query := "?minutes=" + strconv.Itoa(minutes) + "&automatic=" + strconv.FormatBool(automatic)
	return context.WithValue(ctx, panelDisableKey{}, query)
}

func panelDisableQuery(ctx context.Context) string {
	query, _ := ctx.Value(panelDisableKey{}).(string)
	return query
}

func WithPanelRestore(ctx context.Context) context.Context {
	if os.Getenv("REMNADROP_PANEL_CONTROL_SOCKET") == "" {
		return ctx
	}
	return context.WithValue(ctx, panelRestoreKey{}, true)
}

func panelRestoreQuery(ctx context.Context) string {
	if ctx.Value(panelRestoreKey{}) == true {
		return "?restore=true"
	}
	return ""
}
