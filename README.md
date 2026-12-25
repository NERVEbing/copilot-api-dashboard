# Copilot API Dashboard

A read-only dashboard for [Copilot API](https://github.com/caozhiyuan/copilot-api) instances. Track GitHub Copilot billing-cycle quotas by account, explore local tokens and requests by proxy instance, and inspect an instance's model catalog and live request events.

[Docker](#docker) · [Binary](#binary) · [Configuration](#configuration) · [Using the dashboard](#using-the-dashboard) · [API](#api) · [Development](#development)

> [!WARNING]
> The dashboard has no authentication. Docker discovery requires access to the Docker socket. Expose the dashboard only on a trusted network or behind an authenticating proxy.

## Docker

For automatic discovery, the dashboard and Copilot API containers must share a Docker network. The examples use `service`; create it if needed:

```sh
docker network create service
```

Run the published image (`linux/amd64`):

```sh
docker run -d --name copilot-api-dashboard \
  --network service \
  -p 127.0.0.1:9000:9000 \
  -e TZ=Asia/Shanghai \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  ghcr.io/nervebing/copilot-api-dashboard:latest
```

Open <http://127.0.0.1:9000>. Set `TZ` to the time zone used by your Copilot API instances. Running containers of `ghcr.io/caozhiyuan/copilot-api:latest` are discovered automatically; see [Endpoints](#endpoints) for other image tags or remote instances.

To build a local image from a source checkout:

```sh
docker compose up -d --build
```

The [Compose file](docker-compose.yml) uses the `service` network. Change `networks.copilot.name` and `TZ` to match your setup.

## Binary

Build the executable from a source checkout with Go 1.26+:

```sh
go build -o bin/dashboard ./cmd/dashboard
```

The executable includes the web UI and runs without Go or Node.js. YAML endpoints work without Docker.

Create `config/endpoints.yaml` with an address reachable from the host:

```yaml
endpoints:
  - name: copilot-api
    url: http://127.0.0.1:4141
    api_key_env: COPILOT_API_KEY
```

Set the endpoint URL and supply your instance's API key:

```sh
export COPILOT_API_KEY='replace-with-your-api-key'
TZ=Asia/Shanghai \
COPILOT_API_DASHBOARD_LISTEN_ADDR=127.0.0.1:9000 \
./bin/dashboard
```

Open <http://127.0.0.1:9000>.

## Configuration

### Endpoints

Docker discovery reads `/var/run/docker.sock`, matches `COPILOT_API_DASHBOARD_DOCKER_IMAGE` exactly, and connects to `http://<container-name>:4141`. It reads the API key only from the container's `COPILOT_API_KEY` environment variable. The dashboard must be able to resolve and reach those container names.

If an instance stores its key in a configuration file, uses a different address, or isolates per-key usage (`auth.isolateApiKeyUsage`), add a YAML endpoint. Copy [`config/endpoints.example.yaml`](config/endpoints.example.yaml) to `config/endpoints.yaml` and edit it. Use either `api_key_env` or `api_key`; omit both for an unauthenticated endpoint. When `auth.isolateApiKeyUsage` is enabled on Copilot API, regular API keys cannot read `/usage` and receive only per-key token usage; point the YAML endpoint at the instance's `/admin` path (for example `http://<host>:4141/admin`) with its `auth.adminApiKey`. A YAML entry takes precedence over a discovered container with the same exact name or normalized URL. Instance names are case-sensitive. YAML names must be nonempty, have no surrounding whitespace or embedded tabs or line breaks, and be at most 256 bytes.

Unless `COPILOT_API_DASHBOARD_ENDPOINTS_FILE` is set, the dashboard uses `config/endpoints.yaml` from its working directory if present, otherwise `/config/endpoints.yaml`. A missing endpoint file is skipped.

For Docker, mount the file at `/config/endpoints.yaml` and pass each variable referenced by `api_key_env` into the container. In Compose, uncomment the endpoint file mount and the required environment variables.

### Account display names

Copy [`config/account-aliases.example.yaml`](config/account-aliases.example.yaml) to `config/account-aliases.yaml` and map complete account logins to names. Matching is case-insensitive.

The dashboard looks for `config/account-aliases.yaml`, then `/config/account-aliases.yaml`. If neither file exists, it uses account logins. Set `COPILOT_API_DASHBOARD_ACCOUNT_ALIASES_FILE` to choose another path or to an empty string to disable names. For Docker, mount the file at `/config/account-aliases.yaml`.

The file is read at startup; restart after editing it. Invalid aliases or an explicitly configured missing file prevent startup. Press `d` to toggle display names in the GitHub Accounts table, the Proxy Instances table, and the account identity bar. Account selection and URLs use the GitHub login.

### Data refresh

The dashboard collects `/usage` and `/models` once per discovered endpoint in each snapshot. In memory-only mode, the same round collects local daily usage for all six periods. Snapshots run at startup, every `COPILOT_API_DASHBOARD_SYNC_INTERVAL`, and on **Refresh**. Endpoint file and container changes appear after the next refresh, and the top bar shows the snapshot time and sync interval.

The GitHub account list groups successful quota reads by case-insensitive login. When several instances report one login, the account uses the first quota response in discovery order (YAML before Docker, then normalized URL and name). Each instance contributes its own telemetry. If `/usage` fails, the instance stays selectable with any available telemetry, models, and live events.

### Usage history

By default, telemetry comes from the in-memory snapshot. Set `COPILOT_API_DASHBOARD_PERSISTENCE_ENABLED=true` to archive daily tokens, requests, model usage, and estimated costs in SQLite. For the binary, set `COPILOT_API_DASHBOARD_DATABASE_PATH` to a writable path such as `./data/dashboard.sqlite`. For Docker, mount `/data`. In Compose, uncomment the persistence settings and the data volume mount.

SQLite schema v3 stores history per proxy instance, identified by exact name or normalized URL. Retaining either identifier preserves history across discovery changes, provided they resolve to the same stored source. History follows the instance when its active GitHub login changes. Each sync reads the instance's lifetime telemetry, including when its quota request fails. The archive preserves recorded days when the proxy drops or truncates them through retention pruning.

Existing databases with a nonzero schema version other than 3 are rejected at startup. Configure a new database path for schema v3.

### Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `TZ` | System time zone (`UTC` in the image) | Match the Copilot API time zone |
| `COPILOT_API_DASHBOARD_LISTEN_ADDR` | `:9000` | HTTP listen address |
| `COPILOT_API_DASHBOARD_BASE_PATH` | `/` | URL path prefix, such as `/dashboard` |
| `COPILOT_API_DASHBOARD_ENDPOINTS_FILE` | Auto-detected | See [Endpoints](#endpoints) |
| `COPILOT_API_DASHBOARD_ACCOUNT_ALIASES_FILE` | Auto-detected | See [Account display names](#account-display-names) |
| `COPILOT_API_DASHBOARD_DOCKER_IMAGE` | `ghcr.io/caozhiyuan/copilot-api:latest` | Exact image name and tag for discovery |
| `COPILOT_API_DASHBOARD_REQUEST_TIMEOUT` | `5s` | Timeout for each Copilot API or Docker request |
| `COPILOT_API_DASHBOARD_MAX_CONCURRENCY` | `32` | Maximum concurrent Copilot API requests |
| `COPILOT_API_DASHBOARD_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error` |
| `COPILOT_API_DASHBOARD_PERSISTENCE_ENABLED` | `false` | Store daily usage history in SQLite |
| `COPILOT_API_DASHBOARD_DATABASE_PATH` | `/data/dashboard.sqlite` | SQLite database file |
| `COPILOT_API_DASHBOARD_SYNC_INTERVAL` | `10m` | Snapshot and history sync interval; see [Data refresh](#data-refresh) |

With `COPILOT_API_DASHBOARD_BASE_PATH=/dashboard`, open `/dashboard/` and configure your reverse proxy to preserve that prefix.

## Using the dashboard

- **Official GitHub Quotas** shows the account's plan, quota counters, and reset date for the current billing cycle. The telemetry period does not affect quotas.
- **Proxy Local Telemetry** shows traffic routed through the discovered proxies for the selected period. Costs are estimates calculated from proxy pricing configuration. Cache hit rate divides cache-read tokens by the sum of input, cache-read, and cache-creation tokens. Combined scopes sum those counters before dividing.
- **Live from Proxy** shows the model catalog and request logs for one instance. Select a bound instance when an account has several. **Reload** fetches the first page of events directly from that proxy. Live logs can contain requests newer than the telemetry snapshot or fewer requests than the archive because of proxy retention. The dashboard displays a notice when the counts differ.

The **Scope** selector supports All, GitHub Accounts, and Proxy Instances. Bookmark `?account=<login>&period=<period>` or `?instance=<name>&period=<period>`. Request outcomes describe HTTP response completion. A completed response can still contain a model error.

## API

All paths are relative to the configured base path.

| Method and path | Query parameters | Response |
| --- | --- | --- |
| `GET /api/v1/dashboard` | Optional `period` and at most one of `account` or `instance` | Scope and snapshot metadata, full GitHub account and proxy instance lists, scoped telemetry, and a model catalog when one instance is selected |
| `GET /api/v1/events` | Required `instance`, optional `period`, `page` (default 1), and `page_size` (default 20, max 100) | Live events, fetch metadata, and errors for the requested instance |
| `POST /api/v1/sync` | At most one of `account` or `instance` | Refreshes the snapshot and, with persistence enabled, archives telemetry for the selected scope |

Periods are `today`, `this_week`, `last_7_days`, `this_month`, `last_30_days` (default), and `lifetime`. Account lookups are case-insensitive and instance lookups are case-sensitive. Invalid parameters return HTTP 400. A scope missing from discovery returns HTTP 404.

## Development

Run commands from the repository root. Go 1.26+, Make, and golangci-lint v2 are required for `make check`; Node.js is needed only for frontend tests.

Configure `config/endpoints.yaml` and export its API key as shown under [Binary](#binary).

```sh
TZ=Asia/Shanghai COPILOT_API_DASHBOARD_LISTEN_ADDR=127.0.0.1:9000 make run
make check                  # Go format check, lint, tests, and build
go test -race ./...
node --test web/app.test.cjs # frontend tests (separate from make check)
```

The web UI is embedded from `web/` and has no frontend build step. Restart `make run` after editing those files.

## License

[MIT](LICENSE)
