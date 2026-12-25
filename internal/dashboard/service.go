package dashboard

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"

	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/NERVEbing/copilot-api-dashboard/internal/discovery"
	"github.com/NERVEbing/copilot-api-dashboard/internal/upstream"
)

type Discovery interface {
	Discover(context.Context) ([]discovery.Endpoint, []discovery.Failure)
}

type Service struct {
	Discovery      Discovery
	Upstream       *upstream.Client
	History        History
	AccountAliases map[string]string
	SyncInterval   time.Duration
	Now            func() time.Time
	SyncContext    context.Context
	resolveSync    singleflight.Group
	instanceSync   singleflight.Group
	snapshotMu     sync.Mutex
	snapshot       *snapshot
	syncTaskMu     sync.Mutex
	syncTasks      int
	syncStopped    bool
	syncDone       chan struct{}
}

type History interface {
	SaveDaily(context.Context, string, string, string, *upstream.Daily) error
	LoadDaily(context.Context, string, string, string, time.Time) ([]upstream.Day, bool, error)
	HasSnapshot(context.Context, string, string) (bool, error)
}

type GitHubAccount struct {
	upstream.Usage
	DisplayName string           `json:"display_name,omitempty"`
	Instances   []string         `json:"instances"`
	Totals      *upstream.Totals `json:"totals"`
}

type ProxyInstance struct {
	Name              string           `json:"name"`
	SourceType        string           `json:"source_type"`
	Reachable         bool             `json:"reachable"`
	ActiveLogin       *string          `json:"active_login"`
	ActiveDisplayName string           `json:"active_display_name,omitempty"`
	Totals            *upstream.Totals `json:"totals"`
}

type Scope struct {
	Kind         string  `json:"kind"`
	Account      *string `json:"account"`
	Instance     *string `json:"instance"`
	LiveInstance *string `json:"live_instance"`
}

type Meta struct {
	SnapshotAtMS    *int64 `json:"snapshot_at_ms"`
	SyncIntervalMS  *int64 `json:"sync_interval_ms,omitempty"`
	Timezone        string `json:"timezone"`
	QuotaSource     string `json:"quota_source"`
	TelemetrySource string `json:"telemetry_source"`
	Period          string `json:"period"`
}

type Telemetry struct {
	Period string           `json:"period"`
	Totals *upstream.Totals `json:"totals"`
	Models []upstream.Model `json:"by_model"`
	Days   []Day            `json:"days"`
}

type Data struct {
	Scope          Scope                   `json:"scope"`
	Meta           Meta                    `json:"meta"`
	GitHubAccounts []GitHubAccount         `json:"github_accounts"`
	ProxyInstances []ProxyInstance         `json:"proxy_instances"`
	Telemetry      Telemetry               `json:"telemetry"`
	ProxyModels    []upstream.CatalogModel `json:"proxy_models"`
}

type Response struct {
	Data   Data                `json:"data"`
	Errors []discovery.Failure `json:"errors"`
}

type EventsMeta struct {
	Source      string `json:"source"`
	FetchedAtMS int64  `json:"fetched_at_ms"`
	Timezone    string `json:"timezone"`
}

type EventsResponse struct {
	Data   *upstream.Events    `json:"data"`
	Meta   EventsMeta          `json:"meta"`
	Errors []discovery.Failure `json:"errors"`
}

type resolved struct {
	endpoint  discovery.Endpoint
	usage     *upstream.Usage
	usageErr  error
	periods   map[string]*periodUsage
	models    []upstream.CatalogModel
	modelsErr error
	reachable bool
}

type periodUsage struct {
	daily *upstream.Daily
	err   error
}

// A snapshot contains one collection round and is immutable after publication.
type snapshot struct {
	accounts  []GitHubAccount
	instances []resolved
	failures  []discovery.Failure
	updatedAt time.Time
}

func failure(e discovery.Endpoint, operation string, err error) discovery.Failure {
	return discovery.Failure{Target: e.Name, Operation: operation, Message: err.Error()}
}

func (s *Service) collect(ctx context.Context) *snapshot {
	current := &snapshot{updatedAt: s.now(), accounts: []GitHubAccount{}}
	endpoints, failures := s.Discovery.Discover(ctx)
	current.failures = slices.Clone(failures)
	endpoints = discovery.Deduplicate(endpoints)
	current.instances = make([]resolved, len(endpoints))
	var wg sync.WaitGroup
	for i, endpoint := range endpoints {
		wg.Go(func() { current.instances[i] = s.readEndpoint(ctx, endpoint) })
	}
	wg.Wait()

	byLogin := make(map[string]int)
	for _, instance := range current.instances {
		if instance.usageErr != nil {
			current.failures = append(current.failures, failure(instance.endpoint, "usage", instance.usageErr))
			continue
		}
		key := strings.ToLower(instance.usage.Login)
		index, ok := byLogin[key]
		if !ok {
			index = len(current.accounts)
			byLogin[key] = index
			current.accounts = append(current.accounts, GitHubAccount{Usage: *instance.usage, DisplayName: s.AccountAliases[key]})
		}
		current.accounts[index].Instances = append(current.accounts[index].Instances, instance.endpoint.Name)
	}
	for i := range current.accounts {
		slices.Sort(current.accounts[i].Instances)
	}
	slices.SortFunc(current.accounts, func(a, b GitHubAccount) int {
		return strings.Compare(strings.ToLower(a.Login), strings.ToLower(b.Login))
	})
	slices.SortFunc(current.instances, func(a, b resolved) int {
		if order := strings.Compare(strings.ToLower(a.endpoint.Name), strings.ToLower(b.endpoint.Name)); order != 0 {
			return order
		}
		return strings.Compare(a.endpoint.Name, b.endpoint.Name)
	})
	return current
}

func (s *Service) readEndpoint(ctx context.Context, e discovery.Endpoint) resolved {
	result := resolved{endpoint: e}
	var wg sync.WaitGroup
	wg.Go(func() { result.usage, result.usageErr = s.Upstream.Usage(ctx, e) })
	wg.Go(func() { result.models, result.modelsErr = s.Upstream.Models(ctx, e) })
	if s.History == nil {
		result.periods = make(map[string]*periodUsage, len(upstream.Periods))
		for _, period := range upstream.Periods {
			usage := &periodUsage{}
			result.periods[period] = usage
			wg.Go(func() { usage.daily, usage.err = s.Upstream.Daily(ctx, e, period) })
		}
	}
	wg.Wait()
	result.reachable = result.usage != nil || result.modelsErr == nil
	for _, usage := range result.periods {
		result.reachable = result.reachable || usage.daily != nil
	}
	return result
}

func (current *snapshot) selectScope(login, name string) (Scope, []string, bool) {
	if name != "" {
		for _, instance := range current.instances {
			if instance.endpoint.Name == name {
				return Scope{Kind: "instance", Instance: &name, LiveInstance: &name}, []string{name}, true
			}
		}
		return Scope{Kind: "instance", Instance: &name}, nil, false
	}
	if login != "" {
		key := strings.ToLower(login)
		for _, account := range current.accounts {
			if strings.ToLower(account.Login) == key {
				scope := Scope{Kind: "account", Account: &account.Login}
				if len(account.Instances) == 1 {
					scope.LiveInstance = new(account.Instances[0])
				}
				return scope, account.Instances, true
			}
		}
		return Scope{Kind: "account", Account: &login}, nil, false
	}
	return Scope{Kind: "all"}, nil, true
}

func unavailable(kind, target string) discovery.Failure {
	return discovery.Failure{Target: target, Operation: kind, Message: kind + " unavailable in current discovery"}
}

func timezone(now time.Time) string {
	if loc := now.Location().String(); loc != "Local" {
		return loc
	}
	name, offset := now.Zone()
	sign := "+"
	if offset < 0 {
		sign = "-"
		offset = -offset
	}
	return fmt.Sprintf("%s (UTC%s%02d:%02d)", name, sign, offset/3600, offset%3600/60)
}

func (s *Service) Dashboard(ctx context.Context, period, accountLogin, instanceName string) (Response, bool) {
	current := s.latest(ctx)
	scope, names, found := current.selectScope(accountLogin, instanceName)
	now := current.updatedAt
	source := "proxy_snapshot"
	if s.History != nil {
		now, source = s.now(), "dashboard_sqlite"
	} else if now.IsZero() {
		now = s.now()
	}
	out := Response{
		Data: Data{
			Scope: scope, Meta: Meta{Timezone: timezone(now), QuotaSource: "github_api", TelemetrySource: source, Period: period},
			GitHubAccounts: append([]GitHubAccount{}, current.accounts...),
			ProxyInstances: make([]ProxyInstance, 0, len(current.instances)),
			Telemetry:      Telemetry{Period: period},
		},
		Errors: append([]discovery.Failure{}, current.failures...),
	}
	for i := range out.Data.GitHubAccounts {
		out.Data.GitHubAccounts[i].Instances = slices.Clone(out.Data.GitHubAccounts[i].Instances)
	}
	if !current.updatedAt.IsZero() {
		out.Data.Meta.SnapshotAtMS = new(current.updatedAt.UnixMilli())
	}
	if s.SyncInterval > 0 {
		out.Data.Meta.SyncIntervalMS = new(s.SyncInterval.Milliseconds())
	}
	for _, instance := range current.instances {
		e := instance.endpoint
		proxy := ProxyInstance{Name: e.Name, SourceType: e.Source, Reachable: instance.reachable}
		if instance.usage != nil {
			proxy.ActiveLogin = new(instance.usage.Login)
			proxy.ActiveDisplayName = s.AccountAliases[strings.ToLower(*proxy.ActiveLogin)]
		}
		inScope := scope.Kind == "all" || slices.Contains(names, e.Name)
		if scope.Kind != "all" && inScope {
			if instance.modelsErr != nil {
				out.Errors = append(out.Errors, failure(e, "models", instance.modelsErr))
			} else {
				out.Data.ProxyModels = mergeCatalog(out.Data.ProxyModels, instance.models)
			}
		}
		switch {
		case s.History == nil:
			if usage := instance.periods[period]; usage != nil {
				if usage.daily != nil {
					proxy.Totals = usage.daily.Totals
					if inScope {
						out.Data.Telemetry.add(proxy.Totals, usage.daily.Models, usage.daily.Days)
					}
				} else if inScope {
					out.Errors = append(out.Errors, failure(e, "token-usage/daily", usage.err))
				}
			}
		case inScope:
			days, hasSnapshot, err := s.History.LoadDaily(ctx, e.Name, e.URL, period, now)
			switch {
			case err != nil:
				out.Errors = append(out.Errors, failure(e, "persistence", err))
			case !hasSnapshot:
				out.Errors = append(out.Errors, discovery.Failure{Target: e.Name, Operation: "persistence", Message: "usage has not been synchronized"})
			default:
				proxy.Reachable = true
				totals, models := summarizeDays(days)
				proxy.Totals = totals
				out.Data.Telemetry.add(totals, models, days)
			}
		case !proxy.Reachable:
			hasSnapshot, err := s.History.HasSnapshot(ctx, e.Name, e.URL)
			if err != nil {
				out.Errors = append(out.Errors, failure(e, "persistence", err))
			}
			proxy.Reachable = hasSnapshot
		}
		out.Data.ProxyInstances = append(out.Data.ProxyInstances, proxy)
	}
	for i := range out.Data.GitHubAccounts {
		account := &out.Data.GitHubAccounts[i]
		// Persisted usage is loaded only for instances in scope, which may not cover the whole account.
		outOfScope := func(name string) bool { return scope.Kind != "all" && !slices.Contains(names, name) }
		if s.History == nil || !slices.ContainsFunc(account.Instances, outOfScope) {
			account.Totals = sumInstances(out.Data.ProxyInstances, account.Instances)
		}
	}
	if !found {
		out.Errors = append(out.Errors, unavailable(scope.Kind, accountLogin+instanceName))
	}
	out.Data.Telemetry.Days = fillDays(out.Data.Telemetry.Days, period, now)
	return out, found
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *Service) syncContext() context.Context {
	if s.SyncContext != nil {
		return s.SyncContext
	}
	return context.Background()
}

func (s *Service) beginSyncTask() bool {
	s.syncTaskMu.Lock()
	defer s.syncTaskMu.Unlock()
	if s.syncStopped {
		return false
	}
	s.syncTasks++
	return true
}

func (s *Service) finishSyncTask() {
	s.syncTaskMu.Lock()
	defer s.syncTaskMu.Unlock()
	s.syncTasks--
	if s.syncStopped && s.syncTasks == 0 {
		close(s.syncDone)
	}
}

// WaitForSync prevents new shared synchronization tasks and waits for active tasks to finish.
func (s *Service) WaitForSync() {
	s.syncTaskMu.Lock()
	if !s.syncStopped {
		s.syncStopped = true
		s.syncDone = make(chan struct{})
		if s.syncTasks == 0 {
			close(s.syncDone)
		}
	}
	done := s.syncDone
	s.syncTaskMu.Unlock()
	<-done
}

func snapshotFailure(err error) discovery.Failure {
	return discovery.Failure{Target: "sync", Operation: "discovery", Message: discovery.SafeMessage(err)}
}

// refreshSnapshot takes a new snapshot. Concurrent callers share one refresh, which runs on
// the service context so that a canceled request can neither cut it short nor be stored as its result.
func (s *Service) refreshSnapshot(ctx context.Context) (*snapshot, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	result := s.resolveSync.DoChan("snapshot", func() (any, error) {
		if !s.beginSyncTask() {
			return nil, context.Canceled
		}
		defer s.finishSyncTask()
		taskCtx := s.syncContext()
		next := s.collect(taskCtx)
		if err := taskCtx.Err(); err != nil {
			return nil, err
		}
		s.snapshotMu.Lock()
		s.snapshot = next
		s.snapshotMu.Unlock()
		return next, nil
	})
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case value := <-result:
		if value.Err != nil {
			return nil, value.Err
		}
		return value.Val.(*snapshot), nil
	}
}

// endpointKey identifies an endpoint configuration without exposing its credential.
func endpointKey(e discovery.Endpoint) string {
	credential := sha256.Sum256([]byte(e.APIKey))
	return strings.Join([]string{e.Source, e.Name, e.URL, hex.EncodeToString(credential[:])}, "\x00")
}

func (s *Service) storedSnapshot() *snapshot {
	s.snapshotMu.Lock()
	defer s.snapshotMu.Unlock()
	return s.snapshot
}

func (s *Service) latest(ctx context.Context) *snapshot {
	if current := s.storedSnapshot(); current != nil {
		return current
	}
	current, err := s.refreshSnapshot(ctx)
	if err != nil {
		return &snapshot{failures: []discovery.Failure{snapshotFailure(err)}}
	}
	return current
}

func (s *Service) syncInstance(ctx context.Context, e discovery.Endpoint) *discovery.Failure {
	syncFailure := func(err error) *discovery.Failure {
		return &discovery.Failure{Target: e.Name, Operation: "sync", Message: discovery.SafeMessage(err)}
	}
	if err := ctx.Err(); err != nil {
		return syncFailure(err)
	}
	result := s.instanceSync.DoChan(endpointKey(e), func() (any, error) {
		if !s.beginSyncTask() {
			return nil, context.Canceled
		}
		defer s.finishSyncTask()
		taskCtx := s.syncContext()
		daily, err := s.Upstream.Daily(taskCtx, e, "lifetime")
		if err != nil {
			value := failure(e, "token-usage/daily", err)
			return &value, nil
		}
		if err := s.History.SaveDaily(taskCtx, e.Source, e.Name, e.URL, daily); err != nil {
			value := failure(e, "persistence", err)
			return &value, nil
		}
		return (*discovery.Failure)(nil), nil
	})
	select {
	case <-ctx.Done():
		return syncFailure(ctx.Err())
	case value := <-result:
		if value.Err != nil {
			return syncFailure(value.Err)
		}
		return value.Val.(*discovery.Failure)
	}
}

// Sync refreshes the snapshot and archives lifetime telemetry for instances in scope.
func (s *Service) Sync(ctx context.Context, accountLogin, instanceName string) ([]discovery.Failure, bool) {
	current, err := s.refreshSnapshot(ctx)
	if err != nil {
		return []discovery.Failure{snapshotFailure(err)}, accountLogin == "" && instanceName == ""
	}
	scope, names, found := current.selectScope(accountLogin, instanceName)
	failures := append([]discovery.Failure{}, current.failures...)
	if !found {
		return append(failures, unavailable(scope.Kind, accountLogin+instanceName)), false
	}
	results := make([]*discovery.Failure, len(current.instances))
	var wg sync.WaitGroup
	for i, instance := range current.instances {
		e := instance.endpoint
		if scope.Kind != "all" && !slices.Contains(names, e.Name) {
			continue
		}
		if scope.Kind != "all" && instance.modelsErr != nil {
			failures = append(failures, failure(e, "models", instance.modelsErr))
		}
		if s.History != nil {
			wg.Go(func() { results[i] = s.syncInstance(ctx, e) })
		}
		for _, period := range upstream.Periods {
			if usage := instance.periods[period]; usage != nil && usage.err != nil {
				value := failure(e, "token-usage/daily", usage.err)
				if !slices.Contains(failures, value) {
					failures = append(failures, value)
				}
			}
		}
	}
	wg.Wait()
	for _, result := range results {
		if result != nil {
			failures = append(failures, *result)
		}
	}
	return failures, true
}

func (s *Service) eventEndpoint(ctx context.Context, name string) (discovery.Endpoint, bool) {
	if current := s.storedSnapshot(); current != nil {
		for _, instance := range current.instances {
			if instance.endpoint.Name == name {
				return instance.endpoint, true
			}
		}
	} else {
		endpoints, _ := s.Discovery.Discover(ctx)
		for _, endpoint := range discovery.Deduplicate(endpoints) {
			if endpoint.Name == name {
				return endpoint, true
			}
		}
	}
	return discovery.Endpoint{}, false
}

func (s *Service) Events(ctx context.Context, instanceName, period string, page, size int) (EventsResponse, int) {
	out := EventsResponse{Errors: []discovery.Failure{}}
	endpoint, found := s.eventEndpoint(ctx, instanceName)
	status := 404
	if !found {
		out.Errors = append(out.Errors, unavailable("instance", instanceName))
	} else if data, err := s.Upstream.Events(ctx, endpoint, period, page, size); err != nil {
		out.Errors = append(out.Errors, failure(endpoint, "token-usage/events", err))
		status = 502
	} else {
		out.Data = data
		status = 200
	}
	now := s.now()
	out.Meta = EventsMeta{Source: "proxy_live", FetchedAtMS: now.UnixMilli(), Timezone: timezone(now)}
	return out, status
}
