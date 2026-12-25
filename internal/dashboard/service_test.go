package dashboard

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/NERVEbing/copilot-api-dashboard/internal/discovery"
	"github.com/NERVEbing/copilot-api-dashboard/internal/upstream"
)

type staticDiscovery []discovery.Endpoint

func (d staticDiscovery) Discover(context.Context) ([]discovery.Endpoint, []discovery.Failure) {
	return append([]discovery.Endpoint(nil), d...), nil
}

type discoveryFunc func(context.Context) ([]discovery.Endpoint, []discovery.Failure)

func (f discoveryFunc) Discover(ctx context.Context) ([]discovery.Endpoint, []discovery.Failure) {
	return f(ctx)
}

type memoryHistory struct {
	mu          sync.Mutex
	days        []upstream.Day
	hasSnapshot bool
	loadErr     error
	saveCalls   int
	loadCalls   int
	period      string
	name        string
}

type synchronizedHistory struct {
	mu        sync.Mutex
	saveCalls map[string]int
	save      func(context.Context, string)
}

func (h *synchronizedHistory) SaveDaily(ctx context.Context, _, name, _ string, _ *upstream.Daily) error {
	h.mu.Lock()
	if h.saveCalls == nil {
		h.saveCalls = map[string]int{}
	}
	h.saveCalls[name]++
	h.mu.Unlock()
	if h.save != nil {
		h.save(ctx, name)
	}
	return nil
}

func (h *synchronizedHistory) LoadDaily(context.Context, string, string, string, time.Time) ([]upstream.Day, bool, error) {
	return nil, false, nil
}

func (h *synchronizedHistory) HasSnapshot(context.Context, string, string) (bool, error) {
	return false, nil
}

func (h *synchronizedHistory) count(name string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.saveCalls[name]
}

func (h *memoryHistory) SaveDaily(_ context.Context, _, _, _ string, daily *upstream.Daily) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.saveCalls++
	h.period = daily.Period
	return nil
}

func (h *memoryHistory) LoadDaily(_ context.Context, name, _, period string, _ time.Time) ([]upstream.Day, bool, error) {
	h.loadCalls++
	h.period = period
	h.name = name
	return h.days, h.hasSnapshot, h.loadErr
}

func (h *memoryHistory) HasSnapshot(context.Context, string, string) (bool, error) {
	return h.hasSnapshot, h.loadErr
}

type target struct {
	endpoint discovery.Endpoint
	mu       sync.Mutex
	calls    map[string]int
}

func writeModelCatalog(w http.ResponseWriter, ids ...string) {
	models := make([]upstream.CatalogModel, 0, len(ids))
	for _, id := range ids {
		models = append(models, upstream.CatalogModel{ID: id, OwnedBy: "test-provider"})
	}
	_ = json.NewEncoder(w).Encode(upstream.ModelCatalog{Object: "list", Data: models})
}

func testTarget(t *testing.T, login string, tokens int64, fail string) *target {
	t.Helper()
	v := &target{calls: map[string]int{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v.mu.Lock()
		v.calls[r.URL.Path]++
		v.mu.Unlock()
		if r.URL.Path == fail {
			http.Error(w, "private upstream body", http.StatusServiceUnavailable)
			return
		}
		period := r.URL.Query().Get("period")
		totals := upstream.Totals{Tokens: tokens, Input: tokens - 1, Output: 1, Requests: 1, Costs: []upstream.Cost{{Currency: "USD", Nanos: tokens, Amount: float64(tokens) / 1e9}}}
		summary := upstream.Summary{Period: period, Totals: &totals, Models: []upstream.Model{{Model: "model-a", Totals: totals}}}
		switch r.URL.Path {
		case "/usage":
			_ = json.NewEncoder(w).Encode(upstream.Usage{Login: login})
		case "/models":
			writeModelCatalog(w, login)
		case "/token-usage/daily":
			_ = json.NewEncoder(w).Encode(upstream.Daily{Summary: summary, Days: []upstream.Day{{Date: "2026-09-08", Totals: &totals, Models: summary.Models}}})
		case "/token-usage/events":
			if r.URL.Query().Get("page") != "2" || r.URL.Query().Get("page_size") != "1" {
				t.Error("pagination changed")
			}
			_ = json.NewEncoder(w).Encode(upstream.Events{Items: []upstream.Event{{ID: 9, Tokens: tokens}}, Period: period, Page: 2, PageSize: 1, Total: 2, TotalPages: 2})
		}
	}))
	t.Cleanup(srv.Close)
	v.endpoint = discovery.Endpoint{Name: login, URL: srv.URL, Source: "yaml"}
	return v
}
func (t *target) count(path string) int { t.mu.Lock(); defer t.mu.Unlock(); return t.calls[path] }
func serviceFor(t *testing.T, targets ...*target) *Service {
	t.Helper()
	d := staticDiscovery{}
	for _, v := range targets {
		d = append(d, v.endpoint)
	}
	c := upstream.New(time.Second, 4)
	t.Cleanup(c.Close)
	return &Service{Discovery: d, Upstream: c}
}

func TestAccountAggregationAndSelection(t *testing.T) {
	a, b := testTarget(t, "Alice", 100, ""), testTarget(t, "Bob", 200, "")
	s := serviceFor(t, a, b)
	all, found := s.Dashboard(context.Background(), "today", "", "")
	if !found || len(all.Errors) != 0 || all.Data.Telemetry.Totals.Tokens != 300 || all.Data.Telemetry.Totals.Requests != 2 || all.Data.Telemetry.Models[0].Tokens != 300 || all.Data.Telemetry.Days[0].Totals.Tokens != 300 || all.Data.Telemetry.Days[0].Models[0].Tokens != 300 || all.Data.Telemetry.Totals.Costs[0].Nanos != 300 {
		t.Fatalf("wrong aggregate: %+v", all)
	}
	if all.Data.ProxyInstances[0].Totals.Tokens != 100 || all.Data.ProxyInstances[1].Totals.Tokens != 200 {
		t.Fatal("account data mutated by aggregation")
	}
	one, found := s.Dashboard(context.Background(), "today", "ALICE", "")
	if !found || *one.Data.Scope.Account != "Alice" || one.Data.Telemetry.Totals.Tokens != 100 || len(one.Data.GitHubAccounts) != 2 || one.Data.ProxyInstances[1].Totals.Tokens != 200 {
		t.Fatalf("selection: %+v", one)
	}
	if b.count("/usage") != 1 || b.count("/token-usage/daily") != len(upstream.Periods) {
		t.Fatal("selection queried upstream instead of the snapshot")
	}
	events, status := s.Events(context.Background(), "Alice", "today", 2, 1)
	if status != 200 || events.Data.Page != 2 || events.Data.Items[0].Tokens != 100 || b.count("/token-usage/events") != 0 {
		t.Fatal("wrong event endpoint")
	}
}

func TestAccountAliasesPreserveIdentity(t *testing.T) {
	for _, mode := range []string{"live", "persistent"} {
		t.Run(mode, func(t *testing.T) {
			a := testTarget(t, "DEV000001_acme", 100, "")
			b := testTarget(t, "DEV000002_acme", 200, "")
			c := testTarget(t, "Unmapped", 300, "")
			s := serviceFor(t, a, b, c)
			s.AccountAliases = map[string]string{"dev000001_acme": "张三", "dev000002_acme": "张三"}
			history := &memoryHistory{hasSnapshot: true, days: []upstream.Day{{Date: "2026-09-08", Totals: &upstream.Totals{Tokens: 100}}}}
			if mode == "persistent" {
				s.History = history
			}
			all, found := s.Dashboard(context.Background(), "lifetime", "", "")
			if !found || len(all.Errors) != 0 || len(all.Data.GitHubAccounts) != 3 {
				t.Fatalf("accounts: %+v", all)
			}
			for _, account := range all.Data.GitHubAccounts {
				want := "张三"
				if account.Login == "Unmapped" {
					want = ""
				}
				if account.DisplayName != want {
					t.Fatalf("account alias: %+v", account)
				}
			}
			one, found := s.Dashboard(context.Background(), "lifetime", "dev000001_acme", "")
			if !found || len(one.Errors) != 0 || one.Data.Scope.Account == nil || *one.Data.Scope.Account != "DEV000001_acme" || one.Data.Telemetry.Totals.Tokens != 100 {
				t.Fatalf("selected account: %+v", one)
			}
			if mode == "persistent" && history.name != "DEV000001_acme" {
				t.Fatalf("history instance: %s", history.name)
			}
			encoded, err := json.Marshal(all.Data.GitHubAccounts)
			if err != nil {
				t.Fatal(err)
			}
			var accounts []map[string]any
			if err := json.Unmarshal(encoded, &accounts); err != nil {
				t.Fatal(err)
			}
			for _, account := range accounts {
				if account["login"] == "Unmapped" {
					if _, exists := account["display_name"]; exists {
						t.Fatal("unmapped account has a display_name field")
					}
				}
			}
		})
	}
}

func TestDuplicateAccountWinnerKeepsBothInstances(t *testing.T) {
	a, b := testTarget(t, "Alice", 100, ""), testTarget(t, "ALICE", 200, "")
	a.endpoint.Source = "docker"
	s := serviceFor(t, a, b)
	ctx := context.Background()
	out, _ := s.Dashboard(ctx, "today", "", "")
	accounts := out.Data.GitHubAccounts
	if len(accounts) != 1 || accounts[0].Login != "ALICE" || !slices.Equal(accounts[0].Instances, []string{"ALICE", "Alice"}) ||
		accounts[0].Totals.Tokens != 300 || out.Data.Telemetry.Totals.Tokens != 300 || len(out.Errors) != 0 {
		t.Fatalf("domains: %+v", out)
	}
	selected, _ := s.Dashboard(ctx, "today", "alice", "")
	wantModels := []upstream.CatalogModel{{ID: "ALICE", OwnedBy: "test-provider"}, {ID: "Alice", OwnedBy: "test-provider"}}
	if selected.Data.Scope.LiveInstance != nil || !slices.Equal(selected.Data.ProxyModels, wantModels) ||
		selected.Data.GitHubAccounts[0].Totals.Tokens != 300 || selected.Data.Telemetry.Totals.Tokens != 300 {
		t.Fatalf("multi-instance account: %+v", selected)
	}
	one, found := s.Dashboard(ctx, "today", "", "Alice")
	if !found || *one.Data.Scope.LiveInstance != "Alice" || one.Data.Telemetry.Totals.Tokens != 100 || one.Data.ProxyModels[0].ID != "Alice" {
		t.Fatalf("instance drill-down: %+v", one)
	}
	if _, found := s.Dashboard(ctx, "today", "", "alice"); found {
		t.Fatal("instance lookup ignored casing")
	}

	a.endpoint.Source = "yaml"
	out, _ = serviceFor(t, a, b).Dashboard(ctx, "today", "", "")
	want := "Alice"
	if b.endpoint.URL < a.endpoint.URL {
		want = "ALICE"
	}
	if out.Data.GitHubAccounts[0].Login != want || out.Data.ProxyInstances[0].Name != "ALICE" {
		t.Fatalf("canonical account or instance order: %+v", out)
	}
}

func TestMultiInstanceAccountHasCompleteTotalsAndEveryModelsError(t *testing.T) {
	modelsErr := discovery.Failure{Target: "ALICE", Operation: "models", Message: "upstream returned HTTP 503"}
	for _, tc := range []struct {
		name            string
		history         History
		account, single int64
	}{
		{name: "live", account: 300, single: 300},
		{name: "persistent", history: &memoryHistory{hasSnapshot: true, days: []upstream.Day{{Date: "2026-09-08", Totals: &upstream.Totals{Tokens: 50}}}}, account: 100},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := serviceFor(t, testTarget(t, "Alice", 100, ""), testTarget(t, "ALICE", 200, "/models"))
			s.History = tc.history
			ctx := context.Background()
			for _, scope := range []struct {
				login, instance string
				want            int64
			}{{want: tc.account}, {login: "alice", want: tc.account}, {instance: "Alice", want: tc.single}} {
				out, _ := s.Dashboard(ctx, "today", scope.login, scope.instance)
				var got int64
				if totals := out.Data.GitHubAccounts[0].Totals; totals != nil {
					got = totals.Tokens
				}
				if got != scope.want || (scope.want == 0) != (out.Data.GitHubAccounts[0].Totals == nil) {
					t.Fatalf("account totals for %+v: %d", scope, got)
				}
			}
			out, _ := s.Dashboard(ctx, "today", "alice", "")
			if want := []upstream.CatalogModel{{ID: "Alice", OwnedBy: "test-provider"}}; !slices.Equal(out.Data.ProxyModels, want) || !slices.Equal(out.Errors, []discovery.Failure{modelsErr}) {
				t.Fatalf("models: %+v, errors: %+v", out.Data.ProxyModels, out.Errors)
			}
			if failures, _ := s.Sync(ctx, "alice", ""); !slices.Equal(failures, []discovery.Failure{modelsErr}) {
				t.Fatalf("sync: %+v", failures)
			}
		})
	}
}

func TestMergeCatalogDeduplicatesModelsInDisplayOrder(t *testing.T) {
	first := []upstream.CatalogModel{{ID: "alpha", OwnedBy: "first"}, {ID: "Gamma"}}
	merged := mergeCatalog(mergeCatalog(nil, first), []upstream.CatalogModel{{ID: "alpha", OwnedBy: "second"}, {ID: "Beta"}})
	if want := []upstream.CatalogModel{{ID: "alpha", OwnedBy: "first"}, {ID: "Beta"}, {ID: "Gamma"}}; !slices.Equal(merged, want) {
		t.Fatalf("merged catalog: %+v", merged)
	}
}

func TestSupportedModelsForSelectedAccount(t *testing.T) {
	for _, mode := range []string{"live", "persistent"} {
		t.Run(mode, func(t *testing.T) {
			a, b := testTarget(t, "Alice", 100, ""), testTarget(t, "Bob", 200, "")
			s := serviceFor(t, a, b)
			if mode == "persistent" {
				s.History = &memoryHistory{hasSnapshot: true}
			}
			ctx := context.Background()
			all, found := s.Dashboard(ctx, "today", "", "")
			if !found || len(all.Data.GitHubAccounts) != 2 || all.Data.ProxyModels != nil || len(all.Errors) != 0 {
				t.Fatalf("all accounts: %+v", all)
			}
			want := []upstream.CatalogModel{{ID: "Bob", OwnedBy: "test-provider"}}
			one, found := s.Dashboard(ctx, "lifetime", "bOb", "")
			if !found || !slices.Equal(one.Data.ProxyModels, want) || len(one.Errors) != 0 {
				t.Fatalf("single account: %+v", one)
			}
			one.Data.ProxyModels[0].ID = "changed"
			one, _ = s.Dashboard(ctx, "today", "Bob", "")
			if !slices.Equal(one.Data.ProxyModels, want) {
				t.Fatalf("response mutated the snapshot: %+v", one.Data.ProxyModels)
			}
		})
	}
}

func TestSupportedModelsFailureIsolation(t *testing.T) {
	for _, tc := range []struct {
		name           string
		history        *memoryHistory
		persistenceErr string
	}{
		{name: "live"},
		{name: "persistent", history: &memoryHistory{hasSnapshot: true}},
		{name: "missing history", history: &memoryHistory{}, persistenceErr: "usage has not been synchronized"},
		{name: "unreadable history", history: &memoryHistory{loadErr: errors.New("history unavailable")}, persistenceErr: "history unavailable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := testTarget(t, "Alice", 100, "/models")
			s := serviceFor(t, a)
			if tc.history != nil {
				s.History = tc.history
			}
			ctx := context.Background()
			modelsErr := discovery.Failure{Target: "Alice", Operation: "models", Message: "upstream returned HTTP 503"}
			allErrors := []discovery.Failure{}
			oneErrors := []discovery.Failure{modelsErr}
			if tc.persistenceErr != "" {
				value := discovery.Failure{Target: "Alice", Operation: "persistence", Message: tc.persistenceErr}
				allErrors = append(allErrors, value)
				oneErrors = append(oneErrors, value)
			}
			all, found := s.Dashboard(ctx, "today", "", "")
			if !found || all.Data.ProxyModels != nil || !slices.Equal(all.Errors, allErrors) {
				t.Fatalf("all accounts: %+v", all)
			}
			one, found := s.Dashboard(ctx, "today", "alice", "")
			if !found || one.Data.ProxyModels != nil || (one.Data.Telemetry.Totals == nil) != (tc.persistenceErr != "") || !slices.Equal(one.Errors, oneErrors) {
				t.Fatalf("single account: %+v", one)
			}
			if failures, found := s.Sync(ctx, "", ""); !found || len(failures) != 0 {
				t.Fatalf("all accounts sync: %+v", failures)
			}
			if failures, found := s.Sync(ctx, "alice", ""); !found || !slices.Equal(failures, []discovery.Failure{modelsErr}) {
				t.Fatalf("single account sync: %+v", failures)
			}
		})
	}
}

func TestFailureIsolationAndUnavailable(t *testing.T) {
	for _, operation := range []string{"/usage", "/token-usage/daily"} {
		t.Run(operation, func(t *testing.T) {
			a, b := testTarget(t, "Alice", 100, ""), testTarget(t, "Bob", 200, operation)
			s := serviceFor(t, a, b)
			out, _ := s.Dashboard(context.Background(), "today", "", "")
			if len(out.Errors) != 1 {
				t.Fatalf("errors: %+v", out.Errors)
			}
			want := int64(100)
			if operation == "/usage" {
				want = 300
				if len(out.Data.GitHubAccounts) != 1 || out.Data.ProxyInstances[1].ActiveLogin != nil || !out.Data.ProxyInstances[1].Reachable {
					t.Fatalf("telemetry-only proxy: %+v", out)
				}
			}
			if out.Data.Telemetry.Totals.Tokens != want || out.Data.Telemetry.Days[0].Totals.Tokens != want {
				t.Fatal("healthy data lost")
			}
			if operation != "/usage" && len(out.Data.GitHubAccounts) != 2 {
				t.Fatal("account removed after dataset failure")
			}
		})
	}
	b := testTarget(t, "Bob", 100, "/token-usage/daily")
	out, _ := serviceFor(t, b).Dashboard(context.Background(), "today", "", "")
	if out.Data.Telemetry.Totals != nil || out.Data.Telemetry.Models != nil || out.Data.Telemetry.Days != nil || out.Data.ProxyInstances[0].Totals != nil {
		t.Fatal("unavailable usage converted to zero")
	}
	empty := serviceFor(t)
	out, found := empty.Dashboard(context.Background(), "today", "missing", "")
	if found || out.Data.Telemetry.Totals != nil || len(out.Errors) != 1 || out.Data.GitHubAccounts == nil {
		t.Fatal("unknown account response")
	}
	ev, status := empty.Events(context.Background(), "missing", "today", 2, 1)
	if status != 404 || ev.Data != nil {
		t.Fatal("unknown event account response")
	}
	c := testTarget(t, "Carol", 1, "/token-usage/events")
	ev, status = serviceFor(t, c).Events(context.Background(), "Carol", "today", 2, 1)
	if status != 502 || ev.Data != nil || len(ev.Errors) != 1 {
		t.Fatal("event failure response")
	}
}

func TestCurrencyAndNullableAIUAggregation(t *testing.T) {
	aiu := int64(7)
	a := upstream.Totals{Tokens: 3, CacheRead: 2, CacheCreation: 1, NanoAIU: &aiu, Costs: []upstream.Cost{{Currency: "USD", Nanos: 123, Amount: 99}, {Currency: "EUR", Nanos: 2}}}
	b := upstream.Totals{Tokens: 4, CacheRead: 3, CacheCreation: 2, Costs: []upstream.Cost{{Currency: "USD", Nanos: 456, Amount: 99}}}
	var got upstream.Totals
	addTotals(&got, a)
	addTotals(&got, b)
	if got.Tokens != 7 || got.CacheRead != 5 || got.CacheCreation != 3 || *got.NanoAIU != 7 || aiu != 7 || !reflect.DeepEqual(got.Costs, []upstream.Cost{{Currency: "EUR", Nanos: 2, Amount: 2e-9}, {Currency: "USD", Nanos: 579, Amount: 579e-9}}) {
		t.Fatalf("aggregation: %+v", got)
	}
	var absent upstream.Totals
	addTotals(&absent, b)
	if absent.NanoAIU != nil {
		t.Fatal("absent AIU became zero")
	}
	days := mergeDay(nil, upstream.Day{Date: "2026-09-08", Totals: &a, Models: []upstream.Model{{Model: "z", Totals: a}}})
	days = mergeDay(days, upstream.Day{Date: "2026-09-07", Totals: &b, Models: []upstream.Model{{Model: "a", Totals: b}}})
	if days[0].Date != "2026-09-07" || days[1].Totals.Tokens != 3 {
		t.Fatal("daily sorting or grouping")
	}
}

func TestFillDaysUsesPeriodBoundariesAndPreservesRecordedValues(t *testing.T) {
	now := time.Date(2026, 9, 9, 12, 0, 0, 0, time.Local)
	recorded := Day{Date: "2026-09-09", Recorded: true, Totals: upstream.Totals{Tokens: 10}, Models: []upstream.Model{}}
	tests := []struct {
		name, period, first string
		days                []Day
		length              int
	}{
		{name: "last seven", period: "last_7_days", first: "2026-09-03", days: []Day{recorded}, length: 7},
		{name: "last thirty empty", period: "last_30_days", first: "2026-08-11", days: []Day{}, length: 30},
		{name: "this week", period: "this_week", first: "2026-09-07", days: []Day{recorded}, length: 3},
		{name: "this month", period: "this_month", first: "2026-09-01", days: []Day{recorded}, length: 9},
		{name: "lifetime minimum", period: "lifetime", first: "2026-09-03", days: []Day{recorded}, length: 7},
		{name: "lifetime history", period: "lifetime", first: "2026-08-01", days: []Day{{Date: "2026-08-01", Recorded: true}}, length: 40},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := fillDays(test.days, test.period, now)
			if len(got) != test.length || got[0].Date != test.first || got[len(got)-1].Date != "2026-09-09" {
				t.Fatalf("filled days: %+v", got)
			}
			if len(test.days) > 0 {
				recordedPreserved := false
				for _, day := range got {
					if day.Date == test.days[0].Date && day.Recorded == test.days[0].Recorded && day.Totals.Tokens == test.days[0].Totals.Tokens {
						recordedPreserved = true
					}
				}
				if !recordedPreserved {
					t.Fatal("recorded day replaced by placeholder")
				}
			}
			for _, day := range got {
				if !day.Recorded && (day.Totals.Tokens != 0 || day.Totals.Requests != 0 || day.Totals.Costs == nil || day.Models == nil) {
					t.Fatalf("invalid placeholder: %+v", day)
				}
			}
		})
	}
	if got := fillDays([]Day{}, "lifetime", now); len(got) != 0 {
		t.Fatalf("empty lifetime filled: %+v", got)
	}
	ancient := Day{Date: "0001-01-01", Recorded: true, Totals: upstream.Totals{Tokens: 1}, Models: []upstream.Model{}}
	if got := fillDays([]Day{ancient}, "lifetime", now); len(got) != 1 || got[0].Date != ancient.Date || !got[0].Recorded {
		t.Fatalf("unbounded lifetime was filled: %+v", got)
	}
	if got := fillDays([]Day{recorded}, "today", now); len(got) != 1 || !got[0].Recorded {
		t.Fatalf("today changed: %+v", got)
	}
}

func TestSuccessfulEmptyAndFailedRefresh(t *testing.T) {
	var fail atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fail.Load() {
			w.WriteHeader(503)
			return
		}
		switch r.URL.Path {
		case "/usage":
			_ = json.NewEncoder(w).Encode(upstream.Usage{Login: "empty"})
		case "/models":
			writeModelCatalog(w)
		case "/token-usage/daily":
			_ = json.NewEncoder(w).Encode(upstream.Daily{Summary: upstream.Summary{Period: "today", Totals: &upstream.Totals{Costs: []upstream.Cost{}}, Models: []upstream.Model{}}, Days: []upstream.Day{}})
		}
	}))
	defer srv.Close()
	c := upstream.New(time.Second, 2)
	defer c.Close()
	s := &Service{Discovery: staticDiscovery{{Name: "empty", URL: srv.URL, Source: "yaml"}}, Upstream: c}
	out, _ := s.Dashboard(context.Background(), "today", "", "")
	if out.Data.Telemetry.Totals == nil || out.Data.Telemetry.Totals.Tokens != 0 || out.Data.Telemetry.Models == nil || len(out.Data.Telemetry.Models) != 0 || out.Data.Telemetry.Days == nil || len(out.Data.Telemetry.Days) != 0 {
		t.Fatalf("empty successful datasets: %+v", out)
	}
	one, found := s.Dashboard(context.Background(), "today", "empty", "")
	if !found || one.Data.ProxyModels == nil || len(one.Data.ProxyModels) != 0 || len(one.Errors) != 0 {
		t.Fatalf("empty model catalog: %+v", one)
	}
	fail.Store(true)
	if failures, _ := s.Sync(context.Background(), "", ""); len(failures) != 2 {
		t.Fatalf("failed refresh: %+v", failures)
	}
	out, _ = s.Dashboard(context.Background(), "today", "", "")
	if out.Data.Telemetry.Totals != nil || out.Data.Telemetry.Days != nil || len(out.Data.GitHubAccounts) != 0 || len(out.Errors) != 2 || out.Data.ProxyInstances[0].Reachable {
		t.Fatalf("failed refresh retained data: %+v", out)
	}
}

func TestRequestsShareAccountSnapshotUntilSync(t *testing.T) {
	// Calls to /usage, /token-usage/daily, and /models after the first round, after events, and after sync.
	want := map[string][3][3]int{
		"live":       {{1, 6, 1}, {1, 6, 1}, {2, 12, 2}},
		"persistent": {{1, 0, 1}, {1, 0, 1}, {2, 1, 2}},
	}
	for _, mode := range []string{"live", "persistent"} {
		t.Run(mode, func(t *testing.T) {
			a := testTarget(t, "Alice", 100, "")
			s := serviceFor(t, a)
			if mode == "persistent" {
				s.History = &memoryHistory{hasSnapshot: true, days: []upstream.Day{}}
			}
			var now atomic.Int64
			now.Store(time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC).UnixMilli())
			s.Now = func() time.Time { return time.UnixMilli(now.Load()) }
			calls := func() [3]int { return [3]int{a.count("/usage"), a.count("/token-usage/daily"), a.count("/models")} }
			first, _ := s.Dashboard(context.Background(), "today", "", "")
			one, found := s.Dashboard(context.Background(), "lifetime", "alice", "")
			if got := calls(); !found || got != want[mode][0] || first.Data.Meta.SnapshotAtMS == nil || *first.Data.Meta.SnapshotAtMS != now.Load() || one.Data.Meta.SnapshotAtMS == nil || *one.Data.Meta.SnapshotAtMS != now.Load() {
				t.Fatalf("dashboards did not share one round: calls=%v first=%+v one=%+v", got, first.Data, one.Data)
			}
			if mode == "live" && (first.Data.Telemetry.Totals.Tokens != 100 || one.Data.Telemetry.Totals.Tokens != 100) {
				t.Fatalf("usage not served from the round: first=%+v one=%+v", first.Data.Telemetry.Totals, one.Data.Telemetry.Totals)
			}
			if _, status := s.Events(context.Background(), "Alice", "today", 2, 1); status != 200 || calls() != want[mode][1] {
				t.Fatalf("events triggered a snapshot read: status=%d calls=%v", status, calls())
			}
			now.Add(time.Minute.Milliseconds())
			if failures, found := s.Sync(context.Background(), "", ""); !found || len(failures) != 0 {
				t.Fatalf("sync: %+v", failures)
			}
			out, _ := s.Dashboard(context.Background(), "today", "", "")
			if got := calls(); got != want[mode][2] || out.Data.Meta.SnapshotAtMS == nil || *out.Data.Meta.SnapshotAtMS != now.Load() {
				t.Fatalf("sync did not take a new round: calls=%v data=%+v", got, out.Data)
			}
		})
	}
}

func TestCanceledRequestDoesNotCancelOrReplaceSharedSnapshot(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var usageCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/usage":
			if usageCalls.Add(1) == 1 {
				close(started)
				<-release
			}
			_ = json.NewEncoder(w).Encode(upstream.Usage{Login: "Alice"})
		case "/models":
			writeModelCatalog(w)
		case "/token-usage/daily":
			_ = json.NewEncoder(w).Encode(upstream.Daily{Summary: upstream.Summary{Period: "today", Totals: &upstream.Totals{Costs: []upstream.Cost{}}, Models: []upstream.Model{}}, Days: []upstream.Day{}})
		}
	}))
	t.Cleanup(srv.Close)
	c := upstream.New(5*time.Second, 2)
	t.Cleanup(c.Close)
	s := &Service{Discovery: staticDiscovery{{Name: "alice", URL: srv.URL, Source: "yaml"}}, Upstream: c}

	ctx, cancel := context.WithCancel(context.Background())
	canceled, waiting := make(chan Response, 1), make(chan Response, 1)
	go func() {
		out, _ := s.Dashboard(ctx, "today", "", "")
		canceled <- out
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("snapshot refresh did not start")
	}
	go func() {
		out, _ := s.Dashboard(context.Background(), "today", "", "")
		waiting <- out
	}()
	time.Sleep(10 * time.Millisecond)
	cancel()
	select {
	case out := <-canceled:
		if len(out.Data.GitHubAccounts) != 0 || len(out.Errors) != 1 || out.Errors[0].Message != "request canceled" {
			t.Fatalf("canceled request: %+v", out)
		}
	case <-time.After(time.Second):
		t.Fatal("canceled request did not return")
	}
	close(release)
	var shared Response
	select {
	case shared = <-waiting:
	case <-time.After(time.Second):
		t.Fatal("waiting request did not receive the shared snapshot")
	}
	stored, _ := s.Dashboard(context.Background(), "today", "", "")
	for _, out := range []Response{shared, stored} {
		if len(out.Errors) != 0 || len(out.Data.GitHubAccounts) != 1 || usageCalls.Load() != 1 {
			t.Fatalf("shared snapshot was canceled or replaced: usage=%d out=%+v", usageCalls.Load(), out)
		}
	}
}

func TestSyncReportsTokenUsageFailuresOfSelectedAccounts(t *testing.T) {
	a, b := testTarget(t, "Alice", 100, "/token-usage/daily"), testTarget(t, "Bob", 200, "")
	s := serviceFor(t, a, b)
	failures, found := s.Sync(context.Background(), "", "")
	want := []discovery.Failure{{Target: "Alice", Operation: "token-usage/daily", Message: "upstream returned HTTP 503"}}
	if !found || !reflect.DeepEqual(failures, want) {
		t.Fatalf("token usage failures: %+v", failures)
	}
	if failures, found = s.Sync(context.Background(), "bob", ""); !found || len(failures) != 0 {
		t.Fatalf("targeted sync reported other accounts: %+v", failures)
	}
}

func TestPersistentDashboardReadsStoredAggregatesWithoutDailyRequest(t *testing.T) {
	target := testTarget(t, "Alice", 100, "")
	history := &memoryHistory{hasSnapshot: true, days: []upstream.Day{{
		Date:   "2026-09-08",
		Totals: &upstream.Totals{Tokens: 300, Requests: 2, Costs: []upstream.Cost{{Currency: "USD", Nanos: 9}}},
		Models: []upstream.Model{{Model: "model-a", Totals: upstream.Totals{Tokens: 300, Requests: 2, Costs: []upstream.Cost{{Currency: "USD", Nanos: 9}}}}},
	}}}
	s := serviceFor(t, target)
	s.History = history
	s.Now = func() time.Time { return time.Date(2026, 9, 8, 12, 0, 0, 0, time.Local) }
	out, found := s.Dashboard(context.Background(), "lifetime", "Alice", "")
	if !found || len(out.Errors) != 0 || out.Data.Telemetry.Totals.Tokens != 300 || out.Data.ProxyInstances[0].Totals.Tokens != 300 || out.Data.Telemetry.Models[0].Tokens != 300 {
		t.Fatalf("persisted dashboard: %+v", out)
	}
	if target.count("/token-usage/daily") != 0 || history.saveCalls != 0 || history.loadCalls != 1 || history.period != "lifetime" {
		t.Fatalf("unexpected persistence calls: target=%+v history=%+v", target.calls, history)
	}
	if _, status := s.Events(context.Background(), "Alice", "today", 2, 1); status != 200 || history.saveCalls != 0 || history.loadCalls != 1 {
		t.Fatal("events touched persistence")
	}
}

func TestPersistentDashboardServesLastStoredDataWithoutDailyRequest(t *testing.T) {
	target := testTarget(t, "Alice", 100, "/token-usage/daily")
	history := &memoryHistory{hasSnapshot: true, days: []upstream.Day{{Date: "2026-09-08", Totals: &upstream.Totals{Tokens: 999}, Models: []upstream.Model{}}}}
	s := serviceFor(t, target)
	s.History = history
	out, found := s.Dashboard(context.Background(), "lifetime", "Alice", "")
	if !found || out.Data.Telemetry.Totals.Tokens != 999 || out.Data.ProxyInstances[0].Totals.Tokens != 999 || len(out.Errors) != 0 || history.saveCalls != 0 || history.loadCalls != 1 || target.count("/token-usage/daily") != 0 {
		t.Fatalf("stored data not served: %+v", out)
	}
}

func TestPersistentDashboardDistinguishesMissingAndEmptySnapshots(t *testing.T) {
	target := testTarget(t, "Alice", 100, "")
	wantModels := []upstream.CatalogModel{{ID: "Alice", OwnedBy: "test-provider"}}

	missing := serviceFor(t, target)
	missing.History = &memoryHistory{}
	out, found := missing.Dashboard(context.Background(), "lifetime", "Alice", "")
	if !found || out.Data.Telemetry.Totals != nil || out.Data.ProxyInstances[0].Totals != nil || len(out.Errors) != 1 || out.Errors[0].Message != "usage has not been synchronized" || !slices.Equal(out.Data.ProxyModels, wantModels) {
		t.Fatalf("missing snapshot: %+v", out)
	}
	missing.History = &memoryHistory{loadErr: errors.New("history unavailable")}
	out, found = missing.Dashboard(context.Background(), "lifetime", "Alice", "")
	if !found || out.Data.Telemetry.Totals != nil || len(out.Errors) != 1 || out.Errors[0].Message != "history unavailable" || !slices.Equal(out.Data.ProxyModels, wantModels) {
		t.Fatalf("unreadable snapshot: %+v", out)
	}

	empty := serviceFor(t, target)
	empty.History = &memoryHistory{hasSnapshot: true, days: []upstream.Day{}}
	out, found = empty.Dashboard(context.Background(), "lifetime", "Alice", "")
	if !found || out.Data.Telemetry.Totals == nil || out.Data.Telemetry.Totals.Tokens != 0 || out.Data.ProxyInstances[0].Totals == nil || out.Data.ProxyInstances[0].Totals.Tokens != 0 || len(out.Data.Telemetry.Models) != 0 || len(out.Data.Telemetry.Days) != 0 || len(out.Errors) != 0 {
		t.Fatalf("empty snapshot: %+v", out)
	}
}

func TestSyncFetchesLifetimeAndCanTargetOneAccount(t *testing.T) {
	a, b := testTarget(t, "Alice", 100, ""), testTarget(t, "Bob", 200, "")
	history := &memoryHistory{}
	s := serviceFor(t, a, b)
	s.History = history
	failures, found := s.Sync(context.Background(), "alice", "")
	if !found || len(failures) != 0 || a.count("/token-usage/daily") != 1 || b.count("/token-usage/daily") != 0 || history.saveCalls != 1 || history.period != "lifetime" {
		t.Fatalf("targeted sync: found=%v failures=%+v history=%+v", found, failures, history)
	}
	failures, found = s.Sync(context.Background(), "missing", "")
	if found || len(failures) != 1 || failures[0].Operation != "account" || history.saveCalls != 1 {
		t.Fatalf("missing account sync: found=%v failures=%+v", found, failures)
	}
	failures, found = s.Sync(context.Background(), "alice", "")
	if !found || len(failures) != 0 || a.count("/token-usage/daily") != 2 || history.saveCalls != 2 {
		t.Fatalf("completed sync was retained: found=%v failures=%+v history=%+v", found, failures, history)
	}
}

func TestConcurrentSyncsShareOneInstanceTask(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var startOnce sync.Once
	target := testTarget(t, "Alice", 100, "")
	original := target.endpoint
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		target.mu.Lock()
		target.calls[r.URL.Path]++
		target.mu.Unlock()
		if r.URL.Path == "/usage" {
			_ = json.NewEncoder(w).Encode(upstream.Usage{Login: "Alice"})
			return
		}
		if r.URL.Path == "/models" {
			writeModelCatalog(w)
			return
		}
		if r.URL.Path == "/token-usage/daily" {
			startOnce.Do(func() { close(started) })
			<-release
			totals := upstream.Totals{Tokens: 100, Costs: []upstream.Cost{}}
			_ = json.NewEncoder(w).Encode(upstream.Daily{Summary: upstream.Summary{Period: "lifetime", Totals: &totals, Models: []upstream.Model{}}, Days: []upstream.Day{}})
		}
	}))
	t.Cleanup(srv.Close)
	target.endpoint = discovery.Endpoint{Name: original.Name, URL: srv.URL, Source: original.Source}
	history := &synchronizedHistory{}
	s := serviceFor(t, target)
	s.History = history

	const callers = 20
	ready, begin := make(chan struct{}, callers), make(chan struct{})
	results := make(chan []discovery.Failure, callers)
	for range callers {
		go func() {
			ready <- struct{}{}
			<-begin
			failures, _ := s.Sync(context.Background(), "Alice", "")
			results <- failures
		}()
	}
	for range callers {
		<-ready
	}
	close(begin)
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("account sync did not start")
	}
	time.Sleep(10 * time.Millisecond)
	close(release)
	for range callers {
		if failures := <-results; len(failures) != 0 {
			t.Fatalf("shared sync failed: %+v", failures)
		}
	}
	if got := target.count("/token-usage/daily"); got != 1 || history.count("Alice") != 1 {
		t.Fatalf("instance task was not shared: daily=%d saves=%d", got, history.count("Alice"))
	}
}

func TestEndpointKeyIncludesTaskIdentity(t *testing.T) {
	base := discovery.Endpoint{Source: "yaml", Name: "instance-a", URL: "http://example", APIKey: "test-key"}
	baseKey := endpointKey(base)
	if strings.Contains(baseKey, base.APIKey) {
		t.Fatal("sync key contains the API key")
	}
	for _, changed := range []discovery.Endpoint{
		{Source: "docker", Name: base.Name, URL: base.URL, APIKey: base.APIKey},
		{Source: base.Source, Name: "Instance-A", URL: base.URL, APIKey: base.APIKey},
		{Source: base.Source, Name: base.Name, URL: "http://other", APIKey: base.APIKey},
		{Source: base.Source, Name: base.Name, URL: base.URL, APIKey: "updated-test-key"},
	} {
		if endpointKey(changed) == baseKey {
			t.Fatal("endpoint configuration change did not change the sync key")
		}
	}
}

func TestCredentialChangeDoesNotJoinRunningInstanceTask(t *testing.T) {
	oldStarted, newStarted, releaseOld := make(chan struct{}), make(chan struct{}), make(chan struct{})
	defer func() {
		select {
		case <-releaseOld:
		default:
			close(releaseOld)
		}
	}()
	var oldOnce, newOnce sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/usage" {
			_ = json.NewEncoder(w).Encode(upstream.Usage{Login: "Alice"})
			return
		}
		if r.URL.Path == "/models" {
			writeModelCatalog(w)
			return
		}
		if r.URL.Path != "/token-usage/daily" {
			http.NotFound(w, r)
			return
		}
		switch r.Header.Get("x-api-key") {
		case "old-key":
			oldOnce.Do(func() { close(oldStarted) })
			<-releaseOld
		case "new-key":
			newOnce.Do(func() { close(newStarted) })
		default:
			http.Error(w, "unexpected credential", http.StatusUnauthorized)
			return
		}
		totals := upstream.Totals{Tokens: 100, Costs: []upstream.Cost{}}
		_ = json.NewEncoder(w).Encode(upstream.Daily{Summary: upstream.Summary{Period: "lifetime", Totals: &totals, Models: []upstream.Model{}}, Days: []upstream.Day{}})
	}))
	t.Cleanup(srv.Close)

	var endpointMu sync.RWMutex
	endpoint := discovery.Endpoint{Source: "yaml", Name: "account-a", URL: srv.URL, APIKey: "old-key"}
	discover := discoveryFunc(func(context.Context) ([]discovery.Endpoint, []discovery.Failure) {
		endpointMu.RLock()
		defer endpointMu.RUnlock()
		return []discovery.Endpoint{endpoint}, nil
	})
	client := upstream.New(time.Second, 4)
	t.Cleanup(client.Close)
	s := &Service{Discovery: discover, Upstream: client, History: &synchronizedHistory{}}

	results := make(chan []discovery.Failure, 2)
	go func() {
		failures, _ := s.Sync(context.Background(), "Alice", "")
		results <- failures
	}()
	select {
	case <-oldStarted:
	case <-time.After(time.Second):
		t.Fatal("old credential request did not start")
	}

	endpointMu.Lock()
	endpoint.APIKey = "new-key"
	endpointMu.Unlock()
	go func() {
		failures, _ := s.Sync(context.Background(), "Alice", "")
		results <- failures
	}()
	select {
	case <-newStarted:
	case <-time.After(time.Second):
		t.Fatal("new credential request joined the running old credential task")
	}
	close(releaseOld)
	for range 2 {
		if failures := <-results; len(failures) != 0 {
			t.Fatalf("sync failed: %+v", failures)
		}
	}
}

func TestDifferentInstancesSyncConcurrently(t *testing.T) {
	var active, peak atomic.Int32
	secondStarted := make(chan struct{})
	var secondOnce sync.Once
	makeTarget := func(login string) *target {
		target := testTarget(t, login, 100, "")
		original := target.endpoint
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			target.mu.Lock()
			target.calls[r.URL.Path]++
			target.mu.Unlock()
			if r.URL.Path == "/usage" {
				_ = json.NewEncoder(w).Encode(upstream.Usage{Login: login})
				return
			}
			if r.URL.Path == "/models" {
				writeModelCatalog(w)
				return
			}
			if r.URL.Path == "/token-usage/daily" {
				n := active.Add(1)
				defer active.Add(-1)
				for old := peak.Load(); n > old; old = peak.Load() {
					if peak.CompareAndSwap(old, n) {
						break
					}
				}
				if n == 2 {
					secondOnce.Do(func() { close(secondStarted) })
				}
				select {
				case <-secondStarted:
				case <-time.After(500 * time.Millisecond):
				}
				totals := upstream.Totals{Tokens: 100, Costs: []upstream.Cost{}}
				_ = json.NewEncoder(w).Encode(upstream.Daily{Summary: upstream.Summary{Period: "lifetime", Totals: &totals, Models: []upstream.Model{}}, Days: []upstream.Day{}})
			}
		}))
		t.Cleanup(srv.Close)
		target.endpoint = discovery.Endpoint{Name: original.Name, URL: srv.URL, Source: original.Source}
		return target
	}
	a, b := makeTarget("Alice"), makeTarget("Bob")
	s := serviceFor(t, a, b)
	s.History = &synchronizedHistory{}
	begin := make(chan struct{})
	results := make(chan []discovery.Failure, 2)
	for _, login := range []string{"Alice", "Bob"} {
		go func() {
			<-begin
			failures, _ := s.Sync(context.Background(), login, "")
			results <- failures
		}()
	}
	close(begin)
	for range 2 {
		if failures := <-results; len(failures) != 0 {
			t.Fatalf("concurrent sync failed: %+v", failures)
		}
	}
	if peak.Load() != 2 {
		t.Fatalf("different accounts remained serialized: peak=%d", peak.Load())
	}
}

func TestCanceledWaiterDoesNotCancelSharedInstanceTask(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var startOnce sync.Once
	target := testTarget(t, "Alice", 100, "")
	original := target.endpoint
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		target.mu.Lock()
		target.calls[r.URL.Path]++
		target.mu.Unlock()
		if r.URL.Path == "/usage" {
			_ = json.NewEncoder(w).Encode(upstream.Usage{Login: "Alice"})
			return
		}
		if r.URL.Path == "/models" {
			writeModelCatalog(w)
			return
		}
		if r.URL.Path == "/token-usage/daily" {
			startOnce.Do(func() { close(started) })
			<-release
			totals := upstream.Totals{Tokens: 100, Costs: []upstream.Cost{}}
			_ = json.NewEncoder(w).Encode(upstream.Daily{Summary: upstream.Summary{Period: "lifetime", Totals: &totals, Models: []upstream.Model{}}, Days: []upstream.Day{}})
		}
	}))
	t.Cleanup(srv.Close)
	target.endpoint = discovery.Endpoint{Name: original.Name, URL: srv.URL, Source: original.Source}
	history := &synchronizedHistory{}
	s := serviceFor(t, target)
	s.History = history

	firstCtx, cancelFirst := context.WithCancel(context.Background())
	firstResult := make(chan []discovery.Failure, 1)
	go func() {
		failures, _ := s.Sync(firstCtx, "Alice", "")
		firstResult <- failures
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("account sync did not start")
	}
	secondStarted := make(chan struct{})
	secondResult := make(chan []discovery.Failure, 1)
	go func() {
		close(secondStarted)
		failures, _ := s.Sync(context.Background(), "Alice", "")
		secondResult <- failures
	}()
	<-secondStarted
	time.Sleep(10 * time.Millisecond)
	cancelFirst()
	select {
	case failures := <-firstResult:
		if len(failures) != 1 || failures[0].Message != "request canceled" {
			t.Fatalf("canceled waiter result: %+v", failures)
		}
	case <-time.After(time.Second):
		t.Fatal("canceled waiter did not return")
	}
	close(release)
	select {
	case failures := <-secondResult:
		if len(failures) != 0 {
			t.Fatalf("shared task was canceled: %+v", failures)
		}
	case <-time.After(time.Second):
		t.Fatal("remaining waiter did not finish")
	}
	if target.count("/token-usage/daily") != 1 || history.count("Alice") != 1 {
		t.Fatal("shared instance task was repeated or not persisted")
	}
}

func TestWaitForSyncDrainsAndStopsSharedTasks(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	target := testTarget(t, "Alice", 100, "")
	original := target.endpoint
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/usage" {
			_ = json.NewEncoder(w).Encode(upstream.Usage{Login: "Alice"})
			return
		}
		if r.URL.Path == "/models" {
			writeModelCatalog(w)
			return
		}
		if r.URL.Path == "/token-usage/daily" {
			close(started)
			<-release
			totals := upstream.Totals{Costs: []upstream.Cost{}}
			_ = json.NewEncoder(w).Encode(upstream.Daily{Summary: upstream.Summary{Period: "lifetime", Totals: &totals, Models: []upstream.Model{}}, Days: []upstream.Day{}})
		}
	}))
	t.Cleanup(srv.Close)
	target.endpoint = discovery.Endpoint{Name: original.Name, URL: srv.URL, Source: original.Source}
	s := serviceFor(t, target)
	s.History = &synchronizedHistory{}
	syncResult := make(chan []discovery.Failure, 1)
	go func() {
		failures, _ := s.Sync(context.Background(), "Alice", "")
		syncResult <- failures
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("account sync did not start")
	}
	drained := make(chan struct{})
	go func() {
		s.WaitForSync()
		close(drained)
	}()
	select {
	case <-drained:
		t.Fatal("active account sync was not drained")
	case <-time.After(10 * time.Millisecond):
	}
	close(release)
	select {
	case <-drained:
	case <-time.After(time.Second):
		t.Fatal("sync drain did not finish")
	}
	if failures := <-syncResult; len(failures) != 0 {
		t.Fatalf("drained sync failed: %+v", failures)
	}
	failures, _ := s.Sync(context.Background(), "Alice", "")
	if len(failures) != 1 || failures[0].Message != "request canceled" {
		t.Fatalf("new sync started after drain: %+v", failures)
	}
}

func TestPersistentScopeLoadsOnlySelectedInstances(t *testing.T) {
	offline := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(offline.Close)
	a := &target{endpoint: discovery.Endpoint{Name: "Archived", URL: offline.URL, Source: "yaml"}}
	b := testTarget(t, "Bob", 200, "")
	ctx := context.Background()
	history := &memoryHistory{hasSnapshot: true}
	s := serviceFor(t, a, b)
	s.History = history
	out, found := s.Dashboard(ctx, "today", "", "Bob")
	if !found || len(out.Data.GitHubAccounts) != 1 || len(out.Data.ProxyInstances) != 2 ||
		out.Data.ProxyInstances[0].Totals != nil || !out.Data.ProxyInstances[0].Reachable ||
		out.Data.ProxyInstances[0].ActiveLogin != nil || out.Data.ProxyInstances[1].Totals == nil ||
		history.loadCalls != 1 || history.name != "Bob" || out.Data.Telemetry.Totals.Requests != 0 {
		t.Fatalf("scoped archive lookup: %+v, history=%+v", out, history)
	}
}

func TestEventsUseExactInstanceWithoutQuotaReads(t *testing.T) {
	a := testTarget(t, "Proxy", 100, "/usage")
	s := serviceFor(t, a)
	s.Discovery = discoveryFunc(func(context.Context) ([]discovery.Endpoint, []discovery.Failure) {
		return []discovery.Endpoint{a.endpoint}, []discovery.Failure{{Target: "docker", Operation: "list", Message: "unrelated failure"}}
	})
	ctx := context.Background()
	s.Now = func() time.Time { return time.Date(2026, 9, 8, 12, 0, 0, 0, time.UTC) }
	events, status := s.Events(ctx, "Proxy", "today", 2, 1)
	if status != 200 || len(events.Errors) != 0 || events.Data.Items[0].Tokens != 100 ||
		events.Meta != (EventsMeta{Source: "proxy_live", FetchedAtMS: s.now().UnixMilli(), Timezone: "UTC"}) ||
		a.count("/usage") != 0 || a.count("/models") != 0 || a.count("/token-usage/daily") != 0 {
		t.Fatalf("direct event fetch: status=%d response=%+v", status, events)
	}
	_, _ = s.Dashboard(ctx, "today", "", "Proxy")
	if events, status := s.Events(ctx, "Proxy", "today", 2, 1); status != 200 || len(events.Errors) != 0 || a.count("/usage") != 1 {
		t.Fatalf("cached discovery event fetch: status=%d response=%+v", status, events)
	}
	if events, status := s.Events(ctx, "proxy", "today", 2, 1); status != 404 || len(events.Errors) != 1 || events.Errors[0].Target != "proxy" {
		t.Fatalf("case-sensitive event scope: status=%d response=%+v", status, events)
	}
}

func TestDashboardMetadataAndDayFillingAcrossMidnight(t *testing.T) {
	for _, mode := range []string{"live", "persistent"} {
		t.Run(mode, func(t *testing.T) {
			a := testTarget(t, "Alice", 100, "")
			s := serviceFor(t, a)
			loc := time.FixedZone("Example/Zone", 19800)
			now := time.Date(2026, 9, 8, 23, 59, 0, 0, loc)
			s.Now = func() time.Time { return now }
			s.SyncInterval = 10 * time.Minute
			wantDate, wantSource := "2026-09-08", "proxy_snapshot"
			if mode == "persistent" {
				s.History = &memoryHistory{hasSnapshot: true}
				wantDate, wantSource = "2026-09-09", "dashboard_sqlite"
			}
			ctx := context.Background()
			first, _ := s.Dashboard(ctx, "last_7_days", "", "")
			now = now.Add(2 * time.Minute)
			out, _ := s.Dashboard(ctx, "last_7_days", "", "")
			meta, days := out.Data.Meta, out.Data.Telemetry.Days
			if meta.QuotaSource != "github_api" || meta.TelemetrySource != wantSource || meta.Timezone != "Example/Zone" ||
				meta.Period != "last_7_days" || *meta.SyncIntervalMS != 600000 || *meta.SnapshotAtMS != *first.Data.Meta.SnapshotAtMS ||
				len(days) != 7 || days[6].Date != wantDate {
				t.Fatalf("metadata or day boundaries: %+v, days=%+v", meta, days)
			}
		})
	}
	if got := timezone(time.Unix(0, 0).In(time.FixedZone("Local", -12600))); got != "Local (UTC-03:30)" {
		t.Fatalf("local timezone: %q", got)
	}
}

func TestInstanceSyncKeepsTelemetryWhenQuotaReadFails(t *testing.T) {
	a := testTarget(t, "Proxy", 100, "/usage")
	s := serviceFor(t, a)
	history := &memoryHistory{}
	s.History = history
	failures, found := s.Sync(context.Background(), "", "Proxy")
	if !found || len(failures) != 1 || failures[0].Operation != "usage" ||
		history.saveCalls != 1 || history.period != "lifetime" || a.count("/usage") != 1 {
		t.Fatalf("archive sync depends on quota reads: found=%v failures=%+v history=%+v", found, failures, history)
	}
}
