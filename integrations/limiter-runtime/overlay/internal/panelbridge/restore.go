package panelbridge

import (
	"context"
	"net/http"
	"os"
	"strings"
	"time"
)

// Only the internal panel bridge may receive the token. Never proxy or follow
// redirects, and never expose the authorization header or the response body.
var restoreProbe = http.Client{
	Timeout:       3 * time.Second,
	Transport:     &http.Transport{DisableKeepAlives: true},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func RestoreStorageAvailable(ctx context.Context) bool {
	base := strings.TrimRight(os.Getenv("REMNAWAVE_API_URL"), "/")
	token := os.Getenv("REMNAWAVE_API_TOKEN")
	if base == "" || token == "" {
		return false
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/restore-storage", nil)
	if err != nil {
		return false
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := restoreProbe.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}
