package httpserver

import (
	"encoding/json"
	"io/fs"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/NERVEbing/copilot-api-dashboard/internal/dashboard"
	"github.com/NERVEbing/copilot-api-dashboard/internal/discovery"
	"github.com/NERVEbing/copilot-api-dashboard/internal/upstream"
	"github.com/NERVEbing/copilot-api-dashboard/web"
)

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func invalid(w http.ResponseWriter, message string) {
	writeJSON(w, 400, struct {
		Data   any                 `json:"data"`
		Errors []discovery.Failure `json:"errors"`
	}{Errors: []discovery.Failure{{Target: "request", Operation: "validation", Message: message}}})
}

type parameters struct {
	period, account, instance string
	page, size                int
}

func parseParams(r *http.Request, withPeriod, events bool) (parameters, string) {
	p := parameters{period: "last_30_days", page: 1, size: 20}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return p, "invalid query string"
	}
	for key, values := range q {
		if len(values) != 1 {
			return p, "query parameters must occur once"
		}
		switch key {
		case "instance":
		case "account":
			if events {
				return p, "unknown query parameter"
			}
		case "period":
			if !withPeriod {
				return p, "unknown query parameter"
			}
		case "page", "page_size":
			if !events {
				return p, "unknown query parameter"
			}
		default:
			return p, "unknown query parameter"
		}
	}
	if q.Has("account") && q.Has("instance") {
		return p, "account and instance are mutually exclusive"
	}
	p.account, p.instance = q.Get("account"), q.Get("instance")
	if q.Has("account") && !discovery.ValidName(p.account) {
		return p, "invalid account"
	}
	if (q.Has("instance") || events) && !discovery.ValidName(p.instance) {
		return p, "invalid instance"
	}
	if q.Has("period") {
		p.period = q.Get("period")
		if !upstream.ValidPeriod(p.period) {
			return p, "invalid period"
		}
	}
	for key, dst := range map[string]*int{"page": &p.page, "page_size": &p.size} {
		if !q.Has(key) {
			continue
		}
		value := q.Get(key)
		if value == "" || strings.IndexFunc(value, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
			return p, "invalid pagination"
		}
		n, err := strconv.Atoi(value)
		if err != nil || n < 1 || (key == "page_size" && n > 100) {
			return p, "invalid pagination"
		}
		*dst = n
	}
	return p, ""
}

func New(service *dashboard.Service, basePath string) http.Handler {
	assets := map[string]struct {
		body        []byte
		contentType string
	}{}
	for path, contentType := range map[string]string{"/": "text/html; charset=utf-8", "/app.js": "text/javascript; charset=utf-8", "/styles.css": "text/css; charset=utf-8"} {
		name := strings.TrimPrefix(path, "/")
		if name == "" {
			name = "index.html"
		}
		body, err := fs.ReadFile(web.Files, name)
		if err != nil {
			panic("missing embedded asset: " + name)
		}
		assets[path] = struct {
			body        []byte
			contentType string
		}{body, contentType}
	}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		requestPath := r.URL.Path
		if basePath != "/" {
			if requestPath == basePath {
				target := basePath + "/"
				if r.URL.RawQuery != "" {
					target += "?" + r.URL.RawQuery
				}
				http.Redirect(w, r, target, http.StatusPermanentRedirect)
				return
			}
			if !strings.HasPrefix(requestPath, basePath+"/") {
				http.NotFound(w, r)
				return
			}
			requestPath = strings.TrimPrefix(requestPath, basePath)
		}
		_, asset := assets[requestPath]
		known := asset || requestPath == "/healthz" || requestPath == "/api/v1/dashboard" || requestPath == "/api/v1/events" || requestPath == "/api/v1/sync"
		if !known {
			http.NotFound(w, r)
			return
		}
		if requestPath == "/api/v1/sync" {
			if r.Method != http.MethodPost {
				w.Header().Set("Allow", "POST")
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
				return
			}
			p, err := parseParams(r, false, false)
			if err != "" {
				invalid(w, err)
				return
			}
			failures, found := service.Sync(r.Context(), p.account, p.instance)
			status := http.StatusOK
			if !found {
				status = http.StatusNotFound
			}
			writeJSON(w, status, struct {
				Data   map[string]bool     `json:"data"`
				Errors []discovery.Failure `json:"errors"`
			}{Data: map[string]bool{"synced": len(failures) == 0}, Errors: failures})
			return
		}
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if a, ok := assets[requestPath]; ok {
			w.Header().Set("Content-Type", a.contentType)
			_, _ = w.Write(a.body)
			return
		}
		if requestPath == "/healthz" {
			writeJSON(w, 200, map[string]bool{"ok": true})
			return
		}
		p, err := parseParams(r, true, requestPath == "/api/v1/events")
		if err != "" {
			invalid(w, err)
			return
		}
		if requestPath == "/api/v1/events" {
			result, status := service.Events(r.Context(), p.instance, p.period, p.page, p.size)
			writeJSON(w, status, result)
			return
		}
		result, found := service.Dashboard(r.Context(), p.period, p.account, p.instance)
		status := 200
		if !found {
			status = 404
		}
		writeJSON(w, status, result)
	})
	return http.NewCrossOriginProtection().Handler(handler)
}
