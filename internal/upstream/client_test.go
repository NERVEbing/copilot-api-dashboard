package upstream

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/NERVEbing/copilot-api-dashboard/internal/discovery"
)

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name + ".json")
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestContractFixtures(t *testing.T) {
	data := map[string][]byte{"/usage": fixture(t, "usage"), "/models": fixture(t, "models"), "/token-usage/daily": fixture(t, "daily"), "/token-usage/events": fixture(t, "events")}
	for _, basePath := range []string{"", "/copilot/account-a", "/admin"} {
		t.Run(basePath, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" || r.Header.Get("x-api-key") != "test-key" {
					t.Error("incorrect upstream request")
				}
				requestPath := strings.TrimPrefix(r.URL.Path, basePath)
				if basePath != "" && requestPath == r.URL.Path {
					t.Errorf("missing base path in %s", r.URL.Path)
				}
				if strings.HasPrefix(requestPath, "/token-usage/") && r.URL.Query().Get("period") != "last_30_days" {
					t.Error("missing period")
				}
				if requestPath == "/models" && r.URL.RawQuery != "" {
					t.Error("unexpected query on models request")
				}
				if requestPath == "/token-usage/events" && (r.URL.Query().Get("page") != "2" || r.URL.Query().Get("page_size") != "1") {
					t.Error("wrong pagination")
				}
				_, _ = w.Write(data[requestPath])
			}))
			defer srv.Close()
			c := New(time.Second, 2)
			defer c.Close()
			e := discovery.Endpoint{URL: srv.URL + basePath + "/", APIKey: "test-key"}
			ctx := context.Background()
			u, err := c.Usage(ctx, e)
			if err != nil || u.Login != "Account-A" || !*u.Quotas.Chat.Unlimited || *u.Quotas.PremiumInteractions.Remaining != 270 || *u.Quotas.PremiumInteractions.CreditsUsed != 30 {
				t.Fatalf("usage: %+v %v", u, err)
			}
			models, err := c.Models(ctx, e)
			want := []CatalogModel{{ID: "model-a", OwnedBy: "copilot"}, {ID: "model-b", OwnedBy: "copilot"}, {ID: "provider/model-c", OwnedBy: "provider"}}
			if err != nil || !slices.Equal(models, want) {
				t.Fatalf("models: %+v %v", models, err)
			}
			d, err := c.Daily(ctx, e, "last_30_days")
			if err != nil || d.Totals.Tokens != 180 || d.Totals.Requests != 2 || d.Totals.NanoAIU != nil || d.Models[0].Model != "model-a" || d.Totals.Costs[0].Nanos != 123 || len(d.Days) != 1 || d.Days[0].Totals.CacheRead != 20 {
				t.Fatalf("daily: %+v %v", d, err)
			}
			p, err := c.Events(ctx, e, "last_30_days", 2, 1)
			if err != nil || p.Page != 2 || p.Items[0].Cost.Nanos != 123 || p.Items[0].UserID != "Account-A" {
				t.Fatalf("events: %+v %v", p, err)
			}
			if event := p.Items[0]; event.DurationMS == nil || *event.DurationMS != 1234.5 || event.Outcome == nil || *event.Outcome != "completed" {
				t.Fatalf("event timing: %+v", event)
			}
		})
	}
}

func TestModelsValidation(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		want       []CatalogModel
	}{
		{name: "null", body: `null`},
		{name: "empty object", body: `{}`},
		{name: "wrong object", body: `{"object":"model","data":[]}`},
		{name: "missing data", body: `{"object":"list"}`},
		{name: "null data", body: `{"object":"list","data":null}`},
		{name: "null item", body: `{"object":"list","data":[null]}`},
		{name: "missing id", body: `{"object":"list","data":[{"owned_by":"provider"}]}`},
		{name: "blank id", body: `{"object":"list","data":[{"id":" \t"}]}`},
		{name: "untrimmed id", body: `{"object":"list","data":[{"id":"model "}]}`},
		{name: "empty data", body: `{"object":"list","data":[]}`, want: []CatalogModel{}},
		{
			name: "sorted distinct IDs with first owner",
			body: `{"object":"list","data":[{"id":"Z"},{"id":"a","owned_by":" first "},{"id":"b","owned_by":" "},{"id":"A","owned_by":"case"},{"id":"a","owned_by":"second"}]}`,
			want: []CatalogModel{{ID: "A", OwnedBy: "case"}, {ID: "a", OwnedBy: "first"}, {ID: "b"}, {ID: "Z"}},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(tc.body)) }))
			defer srv.Close()
			c := New(time.Second, 1)
			defer c.Close()
			models, err := c.Models(context.Background(), discovery.Endpoint{URL: srv.URL})
			if tc.want == nil {
				if models != nil || err == nil || err.Error() != "invalid upstream models response" {
					t.Fatalf("invalid models: %+v %v", models, err)
				}
			} else if err != nil || models == nil || !slices.Equal(models, tc.want) {
				t.Fatalf("models: %+v %v, want %+v", models, err, tc.want)
			}
		})
	}
}

func TestModelsRequestFailures(t *testing.T) {
	for _, tc := range []struct {
		name string
		code int
		want string
	}{
		{"status", http.StatusForbidden, "upstream returned HTTP 403"},
		{"malformed", http.StatusOK, "invalid upstream JSON response"},
		{"timeout", 0, "request timed out"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			timeout := time.Second
			if tc.code == 0 {
				timeout = 20 * time.Millisecond
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.code == 0 {
					<-r.Context().Done()
					return
				}
				w.Header().Set("Private", r.Header.Get("x-api-key"))
				w.WriteHeader(tc.code)
				_, _ = w.Write([]byte("private-response"))
			}))
			defer srv.Close()
			c := New(timeout, 1)
			defer c.Close()
			models, err := c.Models(context.Background(), discovery.Endpoint{URL: srv.URL, APIKey: "test-key"})
			if models != nil || err == nil || err.Error() != tc.want {
				t.Fatalf("unsafe or wrong models error: %v, models: %+v", err, models)
			}
		})
	}
}

func TestOptionalEventTiming(t *testing.T) {
	for _, tc := range []struct {
		name, fields string
		zeroDuration bool
	}{
		{name: "missing"},
		{name: "null", fields: `,"duration_ms":null,"request_outcome":null`},
		{name: "zero", fields: `,"duration_ms":0,"request_outcome":"cancelled"`, zeroDuration: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`{"items":[{"id":1` + tc.fields + `}],"period":"today","page":1,"page_size":20,"total":1,"total_pages":1}`))
			}))
			defer srv.Close()
			c := New(time.Second, 1)
			defer c.Close()
			events, err := c.Events(context.Background(), discovery.Endpoint{URL: srv.URL}, "today", 1, 20)
			if err != nil || len(events.Items) != 1 {
				t.Fatalf("events: %+v %v", events, err)
			}
			event := events.Items[0]
			if tc.zeroDuration {
				if event.DurationMS == nil || *event.DurationMS != 0 || event.Outcome == nil || *event.Outcome != "cancelled" {
					t.Fatalf("zero timing lost: %+v", event)
				}
			} else if event.DurationMS != nil || event.Outcome != nil {
				t.Fatalf("unavailable timing became a value: %+v", event)
			}
		})
	}
}

func TestRequestFailures(t *testing.T) {
	for _, tc := range []struct {
		name, body, want string
		status           int
	}{
		{"non-2xx", "private-response", "HTTP 401", 401},
		{"isolated api key", `{"error":{"message":"private-response"}}`, "HTTP 403", 403},
		{"upstream failure", `{"error":"private-response"}`, "HTTP 502", 502},
		{"redirect", "private-response", "HTTP 302", 302},
		{"malformed", "{private-response", "invalid upstream JSON", 200},
		{"trailing JSON", "{} {}", "invalid upstream JSON", 200},
		{"null", "null", "no valid login", 200},
		{"empty login", "{\"login\":\" \"}", "no valid login", 200},
		{"size", strings.Repeat(" ", MaxResponseBytes+1), "size limit", 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Private", "test-key")
				w.Header().Set("Location", "http://elsewhere.invalid/?test-key")
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			c := New(time.Second, 1)
			defer c.Close()
			_, err := c.Usage(context.Background(), discovery.Endpoint{URL: srv.URL, APIKey: "test-key"})
			if err == nil || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error(), "private-response") || strings.Contains(err.Error(), "test-key") {
				t.Fatalf("unsafe or wrong error: %v", err)
			}
		})
	}
}

func TestRedirectDoesNotReachDestination(t *testing.T) {
	var reached atomic.Int32
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { reached.Add(1) }))
	defer destination.Close()
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, destination.URL, http.StatusTemporaryRedirect)
	}))
	defer source.Close()
	c := New(time.Second, 1)
	defer c.Close()
	_, err := c.Usage(context.Background(), discovery.Endpoint{URL: source.URL, APIKey: "test-key"})
	if err == nil || reached.Load() != 0 {
		t.Fatal("redirect followed")
	}
}

func TestTimeoutAndGlobalConcurrency(t *testing.T) {
	var active, peak atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := active.Add(1)
		for old := peak.Load(); n > old; old = peak.Load() {
			if peak.CompareAndSwap(old, n) {
				break
			}
		}
		select {
		case <-r.Context().Done():
			active.Add(-1)
		case <-time.After(5 * time.Millisecond):
			active.Add(-1)
			_, _ = w.Write([]byte(`{"login":"a"}`))
		}
	}))
	defer srv.Close()
	c := New(time.Second, 2)
	defer c.Close()
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			if _, err := c.Usage(context.Background(), discovery.Endpoint{URL: srv.URL}); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if peak.Load() > 2 {
		t.Fatalf("global concurrency %d", peak.Load())
	}
	blocked := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() }))
	defer blocked.Close()
	short := New(20*time.Millisecond, 1)
	defer short.Close()
	_, err := short.Usage(context.Background(), discovery.Endpoint{URL: blocked.URL})
	if err == nil || err.Error() != "request timed out" {
		t.Fatalf("timeout: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = c.Usage(ctx, discovery.Endpoint{URL: srv.URL})
	if err == nil {
		t.Fatal("canceled request succeeded")
	}
}

func TestInvalidDatasetAndNullFields(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(`{}`)) }))
	defer srv.Close()
	c := New(time.Second, 1)
	defer c.Close()
	e := discovery.Endpoint{URL: srv.URL}
	if _, err := c.Daily(context.Background(), e, "today"); err == nil {
		t.Fatal("missing daily accepted")
	}
	if _, err := c.Events(context.Background(), e, "today", 1, 20); err == nil {
		t.Fatal("missing events accepted")
	}
	var u Usage
	if err := json.Unmarshal([]byte(`{"login":"a","quota_snapshots":{"chat":{"unlimited":false,"has_quota":false,"remaining":0}}}`), &u); err != nil {
		t.Fatal(err)
	}
	if u.Quotas.Chat.Remaining == nil || *u.Quotas.Chat.Remaining != 0 || u.Quotas.Chat.Entitlement != nil || u.Quotas.Chat.HasQuota == nil || *u.Quotas.Chat.HasQuota || u.Quotas.Completions != nil {
		t.Fatal("missing and zero quotas conflated")
	}
}

func TestQuotaEntitlementJSON(t *testing.T) {
	for _, tc := range []struct {
		name, input string
		want        any
	}{
		{"number", `{"entitlement":13000}`, float64(13000)},
		{"numeric string", `{"entitlement":"13000"}`, float64(13000)},
		{"zero", `{"entitlement":"0"}`, float64(0)},
		{"missing", `{}`, nil},
		{"null", `{"entitlement":null}`, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var quota Quota
			if err := json.Unmarshal([]byte(tc.input), &quota); err != nil {
				t.Fatal(err)
			}
			data, err := json.Marshal(quota)
			if err != nil {
				t.Fatal(err)
			}
			var response map[string]any
			if err := json.Unmarshal(data, &response); err != nil {
				t.Fatal(err)
			}
			if response["entitlement"] != tc.want {
				t.Fatalf("entitlement: got %v, want %v", response["entitlement"], tc.want)
			}
		})
	}
	if err := json.Unmarshal([]byte(`{"entitlement":"invalid"}`), new(Quota)); err == nil {
		t.Fatal("invalid entitlement accepted")
	}
}
