const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");

const indexHTML = readFileSync(`${__dirname}/index.html`, "utf8");
const headScript = indexHTML.match(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/i)[1];

function app(baseURI = "http://localhost/", fetchImpl = () => new Promise(() => {}), storage = new Map(), browser = {}) {
  const elements = new Map();
  const node = (properties = {}) => {
    const listeners = new Map(), attributes = new Map();
    let innerHTML = "", innerHTMLWrites = 0;
    return Object.assign({
      hidden: true, style: {}, isConnected: true, offsetWidth: 210,
      addEventListener(type, listener) { listeners.set(type, listener); },
      dispatch(type, event = {}) {
        const dispatched = { target: this, preventDefault() { this.defaultPrevented = true; }, pointerType: "mouse", clientX: 0, button: 0, ...event };
        listeners.get(type)?.(dispatched);
        return dispatched;
      },
      closest(selector) {
        if (selector === "a[data-scope-kind]" && this.dataset?.scopeKind) return this;
        if (selector === "button[data-sort]" && this.dataset?.sort) return this;
        if (selector === "button[data-copy-model]" && this.dataset?.copyModel !== undefined) return this;
        return null;
      },
      focus() { document.activeElement = this; },
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute(name) { return attributes.get(name); },
      get innerHTML() { return innerHTML; },
      set innerHTML(value) { innerHTML = value; innerHTMLWrites++; },
      get innerHTMLWrites() { return innerHTMLWrites; },
    }, properties);
  };
  const cursor = node(), tooltip = node(), hitArea = node();
  const svg = node({ getBoundingClientRect() { return { left: 0 }; } });
  const plot = node({
    hidden: false,
    querySelector(selector) { return ({ svg, ".chart-hit-area": hitArea, ".chart-cursor": cursor, ".chart-tooltip": tooltip })[selector] ?? null; },
    focus() { this.dispatch("focus"); },
  });
  const radioGroup = (values) => {
    const elements = values.map((value) => ({ value, checked: false }));
    return Object.defineProperty(node({ elements }), "value", {
      get: () => elements.find((input) => input.checked)?.value,
      set(value) { for (const input of elements) input.checked = input.value === value; },
    });
  };
  elements.set("period", radioGroup([...indexHTML.matchAll(/name="period" value="([^"]+)"/g)].map((match) => match[1])));
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, node({
      innerHTML: "", textContent: "", hidden: false, clientWidth: 800, options: [],
      querySelector(selector) { return id === "trend" && selector === ".chart-plot" && this.innerHTML.includes('class="chart-plot"') ? plot : null; },
      replaceChildren(...options) { this.options = options; },
      add(option) { this.options = [...this.options, option]; },
    }));
    return elements.get(id);
  };
  const tables = new Map(["accounts", "days", "models"].map((id) => {
    const buttons = Array.from({ length: 10 }, (_, column) => node({ dataset: { sort: id, column: String(column) } }));
    const table = node({
      scrollLeft: 0,
      contains(target) { return target === this || buttons.includes(target); },
      querySelector(selector) { return buttons[Number(selector.match(/data-column="(\d+)"/)?.[1])]; },
    });
    Object.defineProperty(table, "outerHTML", { set(value) {
      element(id).innerHTML = value;
      if (table.contains(document.activeElement)) document.activeElement = null;
      table.scrollLeft = 0;
    } });
    return [id, table];
  }));
  const accountTable = tables.get("accounts");
  const body = { children: [], append(child) { child.isConnected = true; this.children.push(child); } };
  const document = node({
    baseURI, getElementById: element, activeElement: null, documentElement: { dataset: {} },
    querySelector(selector) { return tables.get(selector.match(/^\[data-table="([^"]+)"\]$/)?.[1]) ?? null; },
    body, execCommand: browser.execCommand,
    createElement(tagName) {
      return node({ tagName, isConnected: false, select() { this.selected = true; this.focus(); }, remove() {
        body.children.splice(body.children.indexOf(this), 1);
        this.isConnected = false;
      } });
    },
  });
  const location = new URL(baseURI);
  const historyCalls = [], scrolled = [];
  const navigate = (method) => (_state, _title, url) => { historyCalls.push([method, String(url)]); location.href = new URL(url, location.href).href; };
  const windowListeners = new Map();
  const context = vm.createContext({
    document, location,
    history: { pushState: navigate("push"), replaceState: navigate("replace") },
    window: { addEventListener(type, listener) { windowListeners.set(type, listener); } },
    getSelection: () => browser.selection ?? "", scrollTo({ top }) { scrolled.push(top); },
    ResizeObserver: class { observe() {} },
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    AbortController, URL, URLSearchParams, Intl,
    navigator: browser.navigator, setTimeout: browser.setTimeout ?? setTimeout, clearTimeout: browser.clearTimeout ?? clearTimeout,
    fetch: fetchImpl,
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: (key) => storage.delete(key) },
  });
  vm.runInContext(headScript, context);
  vm.runInContext(readFileSync(`${__dirname}/app.js`, "utf8"), context);
  return { run: (code) => vm.runInContext(code, context), element, document, accountTable, chart: { plot, svg, hitArea, cursor, tooltip }, location, historyCalls, scrolled, popstate: () => windowListeners.get("popstate")() };
}

const modelNames = (html) => [...html.matchAll(/class="model-name"><i [^>]*><\/i>([^<]+)/g)].map((match) => match[1]);
const accountNames = (html) => [...html.matchAll(/data-scope-kind="account"[^>]*>([^<]+)/g)].map((match) => match[1]);

test("API URLs follow the document base path", () => {
  const { run } = app("https://example.test/copilot-dashboard/");
  assert.equal(run("new URL('api/v1/dashboard', appBaseURL).pathname"), "/copilot-dashboard/api/v1/dashboard");
});

test("manual refresh syncs before reading while ordinary refresh only reads", async () => {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ method: options.method, path: url.pathname });
    const data = url.pathname.endsWith("/dashboard") ? dashboardFixture(url, []) : { synced: true };
    return { ok: true, status: 200, json: async () => ({ data, errors: [] }) };
  };
  const { run } = app("http://localhost/", fetch);
  await new Promise((resolve) => setImmediate(resolve));
  calls.length = 0;
  await run("refresh(true)");
  assert.deepEqual(calls, [
    { method: "POST", path: "/api/v1/sync" },
    { method: "GET", path: "/api/v1/dashboard" },
  ]);
  calls.length = 0;
  await run("refresh()");
  assert.deepEqual(calls, [{ method: "GET", path: "/api/v1/dashboard" }]);
});

test("compact tokens handle unit boundaries", () => {
  const { run } = app();
  for (const [value, expected] of [[0, "0"], [999, "999"], [1247, "1.25K"], [219212271, "219.21M"], [1000000000, "1B"], [999999, "1M"]]) {
    assert.equal(run(`tokens(${value})`), expected);
  }
  assert.equal(run("tokens(null)"), "—");
  assert.equal(run("number(12345)"), "12,345");
  assert.equal(run("percent(79.746)"), "79.7");
  assert.equal(run("percent(28)"), "28.0");
  assert.equal(run("percent(0.04)"), "<0.1");
  assert.equal(run("percent(0)"), "0.0");
});

test("money formats amounts and distinguishes subcent from zero", () => {
  const { run } = app();
  const money = (value) => run(`money([{currency:'USD',total_cost_nanos:${value}}])`);
  assert.equal(money(1170124278240), '<span class="money">$1,170.12</span>');
  assert.equal(money(3250000), '<span class="money">$0.00325</span>');
  assert.equal(money(10000000), '<span class="money">$0.01</span>');
  assert.equal(money(1), '<span class="money">&lt;$0.000001</span>');
  assert.equal(money(0), '<span class="money">$0.00</span>');
  assert.equal(run("money([])"), "—");
  assert.equal(run("money(null)"), "—");
  assert.equal(run("money([{currency:'EUR',total_cost_nanos:2e9},{currency:'<img>',total_cost_nanos:3e9}])"), '<span class="money">€2.00</span><span class="money">&lt;img&gt; 3.00</span>');
});

test("cache hit rate includes cache creation and distinguishes missing from zero", () => {
  const { run } = app();
  for (const [usage, expected] of [
    [{ input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 10 }, "15.4%"],
    [{ input_tokens: 0, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 }, "100.0%"],
    [{ input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, "0.0%"],
    [{ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, "—"],
    [null, "—"], [{}, "—"],
    [{ input_tokens: 10, cache_read_input_tokens: 2 }, "—"],
    [{ input_tokens: null, cache_read_input_tokens: 2, cache_creation_input_tokens: 0 }, "—"],
    [{ input_tokens: -1, cache_read_input_tokens: 2, cache_creation_input_tokens: 0 }, "—"],
    [{ input_tokens: 10, cache_read_input_tokens: "2", cache_creation_input_tokens: 0 }, "—"],
  ]) assert.equal(run(`cacheHitRateText(${JSON.stringify(usage)})`), expected);
  assert.equal(run("cacheHitRateText({input_tokens:Infinity,cache_read_input_tokens:2,cache_creation_input_tokens:0})"), "—");
  assert.equal(run("cacheHitRateText({input_tokens:NaN,cache_read_input_tokens:2,cache_creation_input_tokens:0})"), "—");
  assert.equal(run("cacheHitRateText({input_tokens:Number.MAX_VALUE,cache_read_input_tokens:Number.MAX_VALUE,cache_creation_input_tokens:0})"), "—");
});

test("usage summary shows the same four stats for all accounts and a single account", () => {
  const { run, element } = app();
  const html = () => element("metrics").innerHTML;
  run("renderDashboard({telemetry:{totals:{total_tokens:113,input_tokens:91,output_tokens:3,cache_read_input_tokens:19,cache_creation_input_tokens:0}}})");
  assert.ok(html().includes("17.3%"));
  for (const note of ["Input 91", "Output 3", "Read 19", "Write 0"]) assert.ok(html().includes(`<span>${note}</span>`));
  assert.equal((html().match(/class="card stat"/g) ?? []).length, 4);
  run("state.account='small';renderDashboard({telemetry:{totals:{input_tokens:1,cache_read_input_tokens:9,cache_creation_input_tokens:0}}})");
  assert.ok(html().includes("90.0%"));
  assert.equal((html().match(/class="card stat"/g) ?? []).length, 4);
});

test("cache column sorts unrounded rates and keeps missing rates last", () => {
  const { run, element } = app();
  run(`const cacheModels = [
    {model:'missing'},
    {model:'alpha',input_tokens:9999,cache_read_input_tokens:11,cache_creation_input_tokens:0},
    {model:'zeta',input_tokens:9999,cache_read_input_tokens:10,cache_creation_input_tokens:0},
    {model:'zero',input_tokens:10,cache_read_input_tokens:0,cache_creation_input_tokens:0}
  ]; sorts.models={column:5,direction:1};renderModels(cacheModels);`);
  const names = () => modelNames(element("models").innerHTML);
  assert.deepEqual(names(), ["zero", "zeta", "alpha", "missing"]);
  assert.equal((element("models").innerHTML.match(/>0\.1%<\/td>/g) ?? []).length, 2);
  run("sorts.models.direction=-1;renderModels(cacheModels)");
  assert.deepEqual(names(), ["alpha", "zeta", "zero", "missing"]);
});

test("event duration distinguishes missing and zero and follows upstream units", () => {
  const { run } = app();
  for (const [value, expected] of [[0, "0 ms"], [12.5, "13 ms"], [999, "999 ms"], [1000, "1.00 s"], [1234.5, "1.23 s"], [null, "—"], [-1, "—"], ["5", "—"]]) {
    assert.equal(run(`duration(${JSON.stringify(value)})`), expected);
  }
  for (const expression of ["undefined", "NaN", "Infinity", "-Infinity"]) assert.equal(run(`duration(${expression})`), "—");
});

test("events show HTTP completion outcomes and retain timing through pagination", () => {
  const { run, element } = app();
  const items = [
    { model: "completed", duration_ms: 1234.5, request_outcome: "completed" },
    { model: "cancelled", duration_ms: 0, request_outcome: "cancelled" },
    { model: "error", duration_ms: 12.5, request_outcome: "error" },
    { model: "historical", duration_ms: null, request_outcome: null },
    { model: "unknown", request_outcome: "<img src=x onerror=alert(1)>" },
  ];
  run(`renderEvents(${JSON.stringify({ page: 2, total_pages: 3, total: 45, items })})`);
  const html = element("events").innerHTML;
  assert.ok(html.includes("HTTP/body completion. Completed does not certify model success."));
  assert.ok(html.includes('<td class="number">1.23 s</td>'));
  assert.ok(html.includes('<td class="number">0 ms</td>'));
  assert.ok(html.includes('<td class="number">13 ms</td>'));
  for (const outcome of ['outcome">Completed', 'outcome warning">Cancelled', 'outcome exhausted">Error']) assert.equal(html.split(`<td class="text"><span class="${outcome}</span></td>`).length, 2);
  assert.ok(!html.includes("<img"));
  assert.equal(element("events-note").textContent, "45 requests");
  assert.equal(element("page-label").textContent, "Page 2 of 3");
  assert.equal(element("previous").disabled, false);
  assert.equal(element("next").disabled, false);
});

test("numeric sorting uses original values, keeps missing last, and does not mutate input", () => {
  const { run, element } = app();
  run(`const models = [
    {model:'missing',total_tokens:null}, {model:'lower',total_tokens:1246},
    {model:'higher',total_tokens:1247}, {model:'zero',total_tokens:0}
  ]; renderModels(models);`);
  const names = () => modelNames(element("models").innerHTML);
  assert.deepEqual(names(), ["higher", "lower", "zero", "missing"]);
  run("sorts.models.direction = 1; renderModels(models)");
  assert.deepEqual(names(), ["zero", "lower", "higher", "missing"]);
  assert.equal(run("models[0].model"), "missing");
  assert.ok(element("models").innerHTML.includes('aria-sort="ascending"'));
});

test("accounts sort by used values descending by default and display quota usage", () => {
  const { run, element } = app();
  run(`const accounts = [
    {login:'Missing'},
    {login:'Unlimited',quota_snapshots:{premium_interactions:{unlimited:true,credits_used:26129}}},
    {login:'ZeroQuota',quota_snapshots:{premium_interactions:{unlimited:false,quota_remaining:0,entitlement:0,percent_remaining:0}}},
    {login:'AbsoluteHigh',quota_snapshots:{premium_interactions:{unlimited:false,credits_used:5000,quota_remaining:800,entitlement:1000}}},
    {login:'PercentHigh',quota_snapshots:{premium_interactions:{unlimited:false,credits_used:90,quota_remaining:10,entitlement:100,percent_remaining:10}}},
    {login:'RemainingLow',quota_snapshots:{premium_interactions:{unlimited:false,has_quota:false,credits_used:1,quota_remaining:1,entitlement:300}}}
  ]; renderAccounts(accounts, []);`);
  const html = element("accounts").innerHTML;
  assert.deepEqual(accountNames(html), ["Unlimited", "RemainingLow", "AbsoluteHigh", "PercentHigh", "Missing", "ZeroQuota"]);
  assert.ok(html.includes('<progress value="90" max="100" aria-label="90.0% used"></progress><span>90.0%</span>'));
  assert.ok(html.includes('<td class="number">Unlimited</td><td class="number">26,129</td>'));
  assert.ok(run("quotaUsage({unlimited:false,entitlement:100,quota_remaining:0,percent_remaining:0})").startsWith('<span class="meter-cell exhausted"><progress value="100"'));
  assert.equal(run("usedPercentValue({unlimited:false,entitlement:0,quota_remaining:0,percent_remaining:0})"), null);
  assert.equal(run("quotaUsage({unlimited:false,entitlement:0,quota_remaining:0,percent_remaining:0})"), "—");
});

test("accounts combine quota with the usage of the selected period", () => {
  const { run, element } = app();
  run(`state.period = 'last_7_days'; renderAccounts([
    {login:'busy',copilot_plan:'individual_pro',quota_reset_date:'2026-10-01',totals:{total_tokens:2500000,request_count:1200,input_tokens:10,cache_read_input_tokens:90,cache_creation_input_tokens:0,costs:[{currency:'USD',total_cost_nanos:4200000000}]}},
    {login:'idle',quota_reset_date:'2026-10-01'}
  ], []); sorts.accounts = {column:6,direction:-1}; redrawTable('accounts');`);
  const html = element("accounts").innerHTML;
  assert.deepEqual(accountNames(html), ["busy", "idle"]);
  assert.ok(html.includes("Individual Pro"));
  assert.ok(html.includes('<td class="number">2.5M</td><td class="number">1,200</td><td class="number"><span class="money">$4.20</span></td><td class="number">90.0%</td>'));
});

test("quota and usage are labeled with the source that reports them", () => {
  const { run, element } = app();
  const render = (...resets) => run(`state.period = 'last_7_days'; renderAccounts(${JSON.stringify(resets.map((quota_reset_date, index) => ({ login: `account-${index}`, quota_reset_date })))}, [])`);
  const groups = () => [...element("accounts").innerHTML.matchAll(/<th scope="colgroup" colspan="(\d)">.*?#icon-(\w+)".*?<\/svg>([^<]+)<span class="muted">([^<]+)</g)].map((match) => match.slice(1));
  render("2026-10-01", "2026-10-01");
  assert.deepEqual(groups(), [["5", "github", "Reported by GitHub", "premium quota, resets Oct 1"], ["4", "brand", "Counted by Copilot API", "last 7 days"]]);
  assert.deepEqual([...element("accounts").innerHTML.matchAll(/data-column="\d"[^>]*>([^<]+)/g)].map((match) => match[1]),
    ["Account", "Plan", "% used", "Used", "Remaining", "Total", "Tokens", "Requests", "Est. cost", "Cache hit"]);
  render("2026-10-01", "2026-10-15");
  assert.equal(groups()[0][3], "premium quota, current billing cycle");
  run("state.account = 'account-0'; renderDashboard({github_accounts:[{login:'account-0',quota_reset_date:'2026-10-01',instances:[]}]})");
  assert.match(element("identity").innerHTML, /#icon-github".*?GitHub quota<\/h2><span class="muted">Reported by GitHub for the current billing cycle · Resets Oct 1, 2026</);
});

test("d toggles account labels while preserving sorting, focus, scroll, and requests", () => {
  const calls = [];
  const { run, element, document, accountTable } = app("http://localhost/", (...args) => { calls.push(args); return new Promise(() => {}); });
  run(`renderDashboard({github_accounts:[
    {login:'account-a',display_name:'Zulu'}, {login:'account-b',display_name:'Alpha'}, {login:'unmapped'}
  ]}); sorts.accounts = {column:0,direction:1}; redrawTable('accounts'); state.page = 2;`);
  const names = () => accountNames(element("accounts").innerHTML);
  assert.deepEqual(names(), ["account-a", "account-b", "unmapped"]);
  const originalOptions = element("scope").options;
  const otherViews = ["identity", "metrics", "trend", "models", "events"].map((id) => element(id).innerHTML);
  accountTable.scrollLeft = 120;
  const focused = accountTable.querySelector('[data-column="0"]');
  focused.focus();
  const requestCount = calls.length;
  assert.equal(document.dispatch("keydown", { key: "d" }).defaultPrevented, true);
  assert.deepEqual(names(), ["Alpha", "unmapped", "Zulu"]);
  assert.equal(document.activeElement, focused);
  assert.equal(accountTable.scrollLeft, 120);
  assert.equal(run("sorts.accounts.column"), 0);
  assert.equal(run("sorts.accounts.direction"), 1);
  assert.equal(run("state.page"), 2);
  assert.equal(run("state.account"), "");
  assert.equal(calls.length, requestCount);
  assert.equal(element("scope").options, originalOptions);
  assert.deepEqual(["identity", "metrics", "trend", "models", "events"].map((id) => element(id).innerHTML), otherViews);
  document.dispatch("keydown", { key: "d" });
  assert.deepEqual(names(), ["account-a", "account-b", "unmapped"]);
});

test("display mode survives refresh, toggles identity, and keeps logins in queries", async () => {
  const { fetch, calls } = controllableFetch([{ login: "account-a", display_name: "Alice", instances: ["Proxy-A"] }]);
  const { run, element, document } = app("http://localhost/", fetch);
  await new Promise(setImmediate);
  document.dispatch("keydown", { key: "d" });
  await run("refresh(true)");
  assert.match(element("accounts").innerHTML, />Alice<\/a>/);
  element("scope").value = "account:account-a";
  element("scope").dispatch("change");
  await new Promise(setImmediate);
  assert.equal(element("accounts-section").hidden, true);
  assert.match(element("identity").innerHTML, /data-login="account-a">Alice<\/h2>/);
  assert.deepEqual(element("scope").options.map((option) => [option.text, option.value]), [["All accounts", ""], ["account-a", "account:account-a"]]);
  assert.deepEqual(calls.slice(-2), [
    "GET dashboard period=last_30_days&account=account-a",
    "GET events instance=Proxy-A&period=last_30_days&page=1&page_size=20",
  ]);
  element("identity-account").dataset = { login: "account-a" };
  document.dispatch("keydown", { key: "d" });
  assert.equal(run("state.showAccountNames"), false);
  assert.equal(element("identity-account").textContent, "account-a");
  document.dispatch("keydown", { key: "d" });
  assert.equal(element("identity-account").textContent, "Alice");
});

test("account shortcut ignores editing, modifiers, composition, repeats, unavailable mappings, and loading", () => {
  const { run, element, document } = app();
  run("renderDashboard({github_accounts:[{login:'account-a',display_name:'Alice'}]})");
  for (const event of [
    { key: "x" }, { ctrlKey: true }, { metaKey: true }, { altKey: true },
    { repeat: true }, { isComposing: true }, { defaultPrevented: true },
    { target: { isContentEditable: true } },
    ...["input", "textarea", "select"].map((tag) => ({ target: { closest(selector) { return selector.split(", ").some((part) => part.startsWith(tag)) ? this : null; } } })),
  ]) {
    const before = element("accounts").innerHTML;
    document.dispatch("keydown", { key: "d", ...event });
    assert.equal(element("accounts").innerHTML, before);
    assert.equal(run("state.showAccountNames"), false);
  }
  const periodButton = { closest: (selector) => selector.split(", ").includes("input") ? periodButton : null };
  for (const shown of [true, false]) {
    document.dispatch("keydown", { key: "d", target: periodButton });
    assert.equal(run("state.showAccountNames"), shown);
  }
  run("renderDashboard({github_accounts:[{login:'unmapped'}]})");
  document.dispatch("keydown", { key: "d" });
  assert.equal(run("state.showAccountNames"), false);
});

test("display names disambiguate duplicate labels and escape HTML", () => {
  const { run, element, document } = app();
  run(`renderDashboard({github_accounts:[
    {login:'account-a',display_name:'Alice'}, {login:'account-b',display_name:'Alice'},
    {login:'Alice'}, {login:'account-c',display_name:'<img src=x onerror=alert(1)>'}
  ]})`);
  document.dispatch("keydown", { key: "D" });
  const html = element("accounts").innerHTML;
  assert.deepEqual(accountNames(html).slice(1), ["Alice", "Alice (account-a)", "Alice (account-b)"]);
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(!html.includes("<img"));
});

test("quota cards treat zero entitlement as unavailable", () => {
  const { run } = app();
  const html = run("renderQuotas({quota_snapshots:{premium_interactions:{unlimited:false,quota_remaining:0,entitlement:0,percent_remaining:0}}})");
  assert.equal((html.match(/<progress /g) ?? []).length, 0);
  assert.equal((html.match(/<dd class="stat-value">—<\/dd><dd class="stat-notes"><span>Not available<\/span><\/dd>/g) ?? []).length, 3);
});

test("quota cards preserve metered, unlimited, and exhausted states", () => {
  const { run } = app();
  const html = run(`renderQuotas({quota_snapshots:{
    chat:{unlimited:false,credits_used:50,quota_remaining:150,entitlement:200,percent_remaining:75},
    completions:{unlimited:true},
    premium_interactions:{unlimited:false,quota_remaining:0,entitlement:100,percent_remaining:0}
  }})`);
  assert.ok(html.includes('aria-label="Chat: 25.0% used"'));
  assert.ok(html.includes("<span>50 of 200 used</span><span>150 remaining</span>"));
  assert.ok(html.includes('<dt>Completions</dt><dd class="stat-value">Unlimited</dd></div>'));
  assert.ok(html.includes('<div class="card stat exhausted"><dt>Premium interactions</dt>'));
  assert.ok(html.includes("<span>100 of 100 used</span><span>0 remaining</span>"));
});

test("cost sorting permits a single currency and resets when currencies become incomparable", () => {
  const { run, element } = app();
  run(`const models = [
    {model:'A',costs:[{currency:'USD',total_cost_nanos:200}]},
    {model:'B',costs:[{currency:'USD',total_cost_nanos:100}]}
  ]; sorts.models = {column:4,direction:1}; renderModels(models);`);
  assert.deepEqual(modelNames(element("models").innerHTML), ["B", "A"]);
  run("models[1].costs[0].currency = 'EUR'; renderModels(models)");
  assert.ok(element("models").innerHTML.includes('disabled title="Cost sorting requires a single currency"'));
  assert.equal(run("sorts.models.column"), 0);
});

test("account quota absolute values remain independently sortable", () => {
  const { run, element } = app();
  run(`const accounts = [
    {login:'Missing'},
    {login:'Unlimited',quota_snapshots:{premium_interactions:{unlimited:true}}},
    {login:'ZeroQuota',quota_snapshots:{premium_interactions:{unlimited:false,quota_remaining:0,entitlement:0,percent_remaining:0}}},
    {login:'AbsoluteHigh',quota_snapshots:{premium_interactions:{unlimited:false,credits_used:5000,remaining:0,quota_remaining:800,entitlement:1000,percent_remaining:80}}},
    {login:'PercentHigh',quota_snapshots:{premium_interactions:{unlimited:false,credits_used:90,remaining:700,quota_remaining:10,entitlement:100,percent_remaining:10}}},
    {login:'RemainingLow',quota_snapshots:{premium_interactions:{unlimited:false,credits_used:1,remaining:50,quota_remaining:1,entitlement:300,percent_remaining:0.3}}}
  ]; sorts.accounts = {column:3,direction:-1}; renderAccounts(accounts, []);`);
  const names = () => accountNames(element("accounts").innerHTML);
  assert.deepEqual(names(), ["RemainingLow", "AbsoluteHigh", "PercentHigh", "Missing", "Unlimited", "ZeroQuota"]);
  run("sorts.accounts = {column:2,direction:-1}; renderAccounts(accounts, [])");
  assert.deepEqual(names(), ["RemainingLow", "PercentHigh", "AbsoluteHigh", "Missing", "Unlimited", "ZeroQuota"]);
  run("sorts.accounts = {column:4,direction:1}; renderAccounts(accounts, [])");
  assert.deepEqual(names(), ["RemainingLow", "PercentHigh", "AbsoluteHigh", "Missing", "Unlimited", "ZeroQuota"]);
  run("sorts.accounts = {column:5,direction:-1}; renderAccounts(accounts, [])");
  assert.deepEqual(names(), ["AbsoluteHigh", "RemainingLow", "PercentHigh", "Missing", "Unlimited", "ZeroQuota"]);
  assert.ok(element("accounts").innerHTML.includes('>1,000</td>'));
  assert.equal(run("quotaTotal(accounts[1].quota_snapshots.premium_interactions)"), "Unlimited");
  assert.equal(run("quotaUsed(accounts[2].quota_snapshots.premium_interactions)"), "—");
  assert.equal(run("quotaRemaining(accounts[2].quota_snapshots.premium_interactions)"), "—");
  assert.equal(run("quotaTotal(accounts[2].quota_snapshots.premium_interactions)"), "—");
  assert.equal(run("quotaTotal(null)"), "—");
});

test("unlimited quotas display available credits independently of an entitlement", () => {
  const { run } = app();
  assert.equal(run("usedValue({unlimited:true,entitlement:0,remaining:0,credits_used:26129})"), 26129);
  assert.equal(run("quotaUsed({unlimited:true,entitlement:0,remaining:0,credits_used:26129})"), "26,129");
  assert.equal(run("usedValue({unlimited:true,has_quota:true,credits_used:0})"), 0);
  for (const fields of ["", "credits_used:null", "credits_used:-1", "has_quota:false,credits_used:500"]) {
    assert.equal(run(`usedValue({unlimited:true,${fields}})`), null);
    assert.equal(run(`quotaUsed({unlimited:true,${fields}})`), "—");
  }
  assert.equal(run("usedPercentValue({unlimited:true,credits_used:26129,percent_remaining:100})"), null);
});

test("metered quotas use the allowance basis in account rows and detail cards", () => {
  const { run, element } = app();
  run(`const quota = {unlimited:false,has_quota:false,credits_used:14517,entitlement:13000,remaining:807,quota_remaining:807.7,percent_remaining:6.2};
    const account = {login:'Capped',quota_snapshots:{premium_interactions:quota}};
    renderAccounts([account], []);`);
  assert.equal(run("usedValue(quota)"), 12192.3);
  assert.equal(run("usedPercentValue(quota)"), 93.8);
  assert.equal(run("quotaRemaining(quota)"), "807.7");
  assert.ok(element("accounts").innerHTML.includes('<td class="number">12,192.3</td><td class="number">807.7</td><td class="number">13,000</td>'));
  assert.ok(run("renderQuotas(account)").includes("Premium interactions: 93.8% used"));
  assert.ok(run("renderQuotas(account)").includes("<span>12,192.3 of 13,000 used</span><span>807.7 remaining</span>"));
});

test("partial metered quotas preserve known values and distinguish missing from zero", () => {
  const { run } = app();
  const cases = [
    { quota: { percent_remaining: 25 }, used: null, percent: 75, remaining: null, total: "—" },
    { quota: { entitlement: 400, percent_remaining: 25 }, used: 300, percent: 75, remaining: null, total: "400" },
    { quota: { quota_remaining: 100, percent_remaining: 25 }, used: null, percent: 75, remaining: 100, total: "—" },
    { quota: { entitlement: 400, quota_remaining: 100 }, used: 300, percent: null, remaining: 100, total: "400" },
    { quota: { entitlement: 400, quota_remaining: null, percent_remaining: null }, used: null, percent: null, remaining: null, total: "400" },
    { quota: { entitlement: 0, quota_remaining: 0, percent_remaining: 0 }, used: null, percent: null, remaining: null, total: "—" },
    { quota: { entitlement: 400, quota_remaining: 0, percent_remaining: 0 }, used: 400, percent: 100, remaining: 0, total: "400" },
    { quota: { entitlement: 400, quota_remaining: 400, percent_remaining: 100 }, used: 0, percent: 0, remaining: 400, total: "400" },
    { quota: { entitlement: 400, quota_remaining: 500, percent_remaining: 100 }, used: 0, percent: 0, remaining: 500, total: "400" },
  ];
  for (const { quota, ...expected } of cases) {
    const input = JSON.stringify({ unlimited: false, ...quota });
    const actual = JSON.parse(run(`JSON.stringify({used:usedValue(${input}),percent:usedPercentValue(${input}),remaining:remainingValue(${input}),total:quotaTotal(${input})})`));
    assert.deepEqual(actual, expected, input);
  }
  assert.equal(run("usedPercentValue({unlimited:false,percent_remaining:-4.2})"), 100);
  assert.equal(run("usedPercentValue({unlimited:false,percent_remaining:105})"), 0);
});

test("table sorting leaves the chart chronological", () => {
  const { run, element } = app();
  run(`const days = [{date:'2026-09-08',totals:{total_tokens:100}}, {date:'2026-09-09',totals:{total_tokens:200}}]; renderTrend(days);`);
  const chart = element("trend").innerHTML.split("</svg>")[0];
  run("sorts.days = {column:1,direction:-1}; renderTrend(days)");
  const html = element("trend").innerHTML;
  assert.equal(html.split("</svg>")[0], chart);
  assert.ok(html.indexOf('class="text">Sep 9, 2026') < html.indexOf('class="text">Sep 8, 2026'));
});

test("daily usage distinguishes unavailable, empty, and unrecorded days", () => {
  const { run, element } = app();
  run("renderTrend(null)");
  assert.match(element("trend").innerHTML, /Usage is unavailable\./);
  run("renderTrend([{date:'2026-09-08',recorded:false,totals:{total_tokens:0}}])");
  assert.match(element("trend").innerHTML, /No usage in this period\./);
  run("renderTrend([{date:'2026-09-08',totals:{total_tokens:0,request_count:35,costs:[]}}])");
  assert.match(element("trend").innerHTML, /<svg .*<td class="number">0<\/td><td class="number">35<\/td>/s);
  assert.doesNotMatch(element("trend").innerHTML, /NaN/);
  run(`renderTrend([
    {date:'2026-09-08',recorded:false,totals:{total_tokens:0,request_count:0,costs:[]}},
    {date:'2026-09-09',recorded:true,totals:{total_tokens:200,request_count:1,costs:[]}}
  ])`);
  assert.ok(element("trend").innerHTML.includes('Sep 8, 2026<span class="cell-note">Not recorded</span></th><td class="number">0</td><td class="number">0</td>'));
  assert.ok(run("trendTooltip({date:'2026-09-08',recorded:false,totals:{total_tokens:0}})").includes("No recorded usage"));
});

test("model families match by name, with or without a provider prefix", () => {
  const { run } = app();
  for (const [family, models] of Object.entries({
    gpt: ["gpt-6.2-sol", "GPT-5.4", "codex-auto-review", "o4-mini", "o3", "openai/gpt-6-luna"],
    claude: ["claude-opus-5.6", "anthropic/claude-haiku-5.5"],
    gemini: ["gemini-4-neon", "openrouter/google/gemini-helium"],
    other: ["grok-4.7", "kimi-k3.1-pro", "mai-code-2", "deepseek/deepseek-v4", "olmo-3", "my-gpt-clone", ""],
  })) for (const model of models) assert.equal(run(`modelFamily(${JSON.stringify(model)}).id`), family, model);
});

test("daily usage stacks model families in the colors of the model breakdown", () => {
  const { run, element } = app();
  const models = Object.entries({ "kimi-k3.1-pro": 50, "gemini-4-neon": 300, "claude-opus-5.6": 700, "gpt-6-luna": 100, "grok-4.7": 250, "claude-haiku-5.5": 200, "gpt-6.2-sol": 800 }).map(([model, total_tokens]) => ({ model, total_tokens }));
  run(`renderDashboard(${JSON.stringify({ telemetry: { by_model: models, days: [
    { date: "2026-09-08", recorded: true, totals: { total_tokens: 90 }, by_model: [{ model: "gemini-4-neon", total_tokens: 90 }] },
    { date: "2026-09-09", recorded: true, totals: { total_tokens: 2400, request_count: 42, costs: [{ currency: "USD", total_cost_nanos: 1250000000 }] }, by_model: models },
  ] } })})`);
  const trend = element("trend").innerHTML;
  assert.deepEqual([...trend.matchAll(/<path class="family-(\w+)"/g)].map((match) => match[1]), ["gemini", "gpt", "claude", "gemini", "other"]);
  assert.deepEqual([...trend.split('class="legend">')[1].split("</ul>")[0].matchAll(/family-(\w+)"[^>]*><\/i>([^<]+)/g)].map((match) => `${match[1]} ${match[2]}`),
    ["gpt GPT", "claude Claude", "gemini Gemini", "other Other"]);
  const breakdown = element("models").innerHTML;
  assert.deepEqual([...breakdown.matchAll(/class="dot family-(\w+)" aria-hidden="true"><\/i>([^<]+).*?class="meter-cell family-(\w+)"/g)].map((match) => `${match[2]} ${match[1]} ${match[3]}`),
    ["gpt-6.2-sol gpt gpt", "claude-opus-5.6 claude claude", "gemini-4-neon gemini gemini", "grok-4.7 other other", "claude-haiku-5.5 claude claude", "gpt-6-luna gpt gpt", "kimi-k3.1-pro other other"]);
  assert.ok(breakdown.includes('aria-label="33.3% of tokens"'));
  const tooltip = run("trendTooltip(chartDays[1])");
  for (const text of ["Wed, Sep 9, 2026", "Total tokens</dt><dd>2.4K", "GPT</dt><dd>900", "Claude</dt><dd>900", "Gemini</dt><dd>300", "Other</dt><dd>300", "Requests</dt><dd>42", "$1.25"]) assert.ok(tooltip.includes(text), text);
});

test("daily usage scales to round ticks and labels days without overlap", () => {
  const { run, element } = app();
  for (const [max, step, top] of [[135_400_000, 50_000_000, 150_000_000], [80, 20, 80], [9_100, 2_500, 10_000], [1, 1, 1]]) {
    assert.deepEqual(JSON.parse(run(`JSON.stringify(chartScale(${max}))`)), { step, top });
  }
  for (const [cardWidth, count, last, minimum] of [[800, 30, "Sep 30", 6], [800, 366, "Sep 30, 2026", 4], [800, 2500, "Sep 30, 2026", 4], [286, 366, "Sep 30, 2026", 2], [286, 2500, "Sep 30, 2026", 2]]) {
    element("trend").clientWidth = cardWidth;
    const days = Array.from({ length: count }, (_, index) => ({ date: new Date(Date.UTC(2026, 8, 30 - count + 1 + index)).toISOString().slice(0, 10), totals: { total_tokens: 100 + index } }));
    run(`renderTrend(${JSON.stringify(days)})`);
    const labels = [...element("trend").innerHTML.matchAll(/<text x="([\d.]+)" y="[\d.]+" text-anchor="(middle|end)">([A-Z][^<]+)</g)].map(([, x, anchor, text]) => {
      const width = text.length * 6.5, right = Number(x) + (anchor === "end" ? 0 : width / 2);
      return { text, left: right - width, right };
    });
    assert.equal(labels.at(-1).text, last);
    assert.ok(labels.length >= minimum, `${count} days in ${cardWidth}px: ${labels.length} labels`);
    for (let index = 1; index < labels.length; index++) assert.ok(labels[index].left - labels[index - 1].right >= 6, `${count} days in ${cardWidth}px: ${labels[index - 1].text} | ${labels[index].text}`);
  }
});

const threeDays = `renderTrend([
    {date:'2026-09-08',recorded:true,totals:{total_tokens:100,request_count:1,costs:[]}},
    {date:'2026-09-09',recorded:true,totals:{total_tokens:200,request_count:2,costs:[]}},
    {date:'2026-09-10',recorded:true,totals:{total_tokens:300,request_count:3,costs:[]}}
  ])`;

test("daily usage interaction updates only on date changes and preserves keyboard position after Escape", () => {
  const { run, chart } = app();
  run(threeDays);
  chart.hitArea.dispatch("pointermove", { clientX: 400 });
  assert.ok(chart.tooltip.innerHTML.includes("Sep 9, 2026"));
  assert.equal(chart.cursor.getAttribute("visibility"), "visible");
  const writes = chart.tooltip.innerHTMLWrites;
  chart.hitArea.dispatch("pointermove", { clientX: 410 });
  assert.equal(chart.tooltip.innerHTMLWrites, writes);
  chart.plot.dispatch("keydown", { key: "Escape" });
  assert.equal(chart.tooltip.hidden, true);
  assert.equal(chart.cursor.getAttribute("visibility"), "hidden");
  chart.plot.dispatch("keydown", { key: "ArrowRight" });
  assert.ok(chart.tooltip.innerHTML.includes("Sep 10, 2026"));
});

test("touch selects the tapped date before focus and pointer events are limited to the hit area", () => {
  const { run, chart } = app();
  run(threeDays);
  chart.plot.dispatch("pointermove", { clientX: 700 });
  assert.equal(chart.tooltip.hidden, true);
  chart.hitArea.dispatch("pointerdown", { pointerType: "touch", clientX: 50 });
  assert.ok(chart.tooltip.innerHTML.includes("Sep 8, 2026"));
  assert.equal(chart.tooltip.innerHTMLWrites, 1);
});

test("daily usage tooltip sits beside the selected day and stays inside the plot", () => {
  const { run, chart } = app();
  run(threeDays);
  const place = (clientX) => {
    chart.hitArea.dispatch("pointermove", { clientX });
    return Number.parseFloat(chart.tooltip.style.left);
  };
  const width = 760, { offsetWidth } = chart.tooltip;
  assert.ok(place(100) > 100);
  const left = place(700);
  assert.ok(left >= 0 && left + offsetWidth < 700 && left + offsetWidth <= width);
});

test("Today is charted against the last seven days", async () => {
  const calls = [];
  const fetch = async (url) => {
    const period = url.searchParams.get("period");
    calls.push(period);
    const day = (date, total_tokens) => ({ date, recorded: true, totals: { total_tokens } });
    const telemetry = period === "today"
      ? { period, totals: { total_tokens: 5 }, by_model: [{ model: "today-model", total_tokens: 5 }], days: [day("2026-09-09", 5)] }
      : { period, totals: { total_tokens: 12 }, by_model: [{ model: "week-model", total_tokens: 7 }, { model: "today-model", total_tokens: 5 }], days: [day("2026-09-08", 7), day("2026-09-09", 5)] };
    return { ok: true, status: 200, json: async () => ({ data: { telemetry }, errors: period === "today" ? [] : [{ target: "a", operation: "usage", message: "week failed" }] }) };
  };
  const { element } = app("http://localhost/?period=today", fetch);
  await new Promise(setImmediate);
  assert.deepEqual(calls, ["today", "last_7_days"]);
  assert.match(element("trend").innerHTML, /class="chart chart-today"/);
  assert.equal(element("trend").innerHTML.match(/class="chart-day"/g).length, 2);
  assert.equal(element("trend-note").textContent, "Tokens by model family · Last 7 days");
  assert.ok(element("metrics").innerHTML.includes('<dd class="stat-value">5</dd>'));
  assert.deepEqual(modelNames(element("models").innerHTML), ["today-model"]);
  assert.match(element("errors-list").innerHTML, /week failed/);
});

test("filters follow the page URL and browser history", async () => {
  const calls = [];
  const fetch = async (url) => {
    calls.push(`${url.pathname}?${url.searchParams}`);
    const data = url.pathname.endsWith("/dashboard") ? dashboardFixture(url) : { page: 1, total_pages: 1, total: 0, items: [] };
    return { ok: true, status: 200, json: async () => ({ data, errors: [] }) };
  };
  const { element, historyCalls, location, popstate } = app("http://localhost/copilot/?account=account-a&period=last_7_days", fetch);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[0], "/copilot/api/v1/dashboard?period=last_7_days&account=account-a");
  assert.equal(element("scope").value, "account:account-a");
  assert.equal(element("period").value, "last_7_days");
  assert.deepEqual(historyCalls, []);
  element("period").value = "last_30_days";
  element("period").dispatch("change");
  element("scope").value = "";
  element("scope").dispatch("change");
  assert.deepEqual(historyCalls, [["push", "http://localhost/copilot/?account=account-a"], ["push", "http://localhost/copilot/"]]);
  await new Promise((resolve) => setImmediate(resolve));
  calls.length = 0;
  location.href = "http://localhost/copilot/?period=today";
  popstate();
  location.hash = "errors-section";
  popstate();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["/copilot/api/v1/dashboard?period=today", "/copilot/api/v1/dashboard?period=last_7_days"]);
  assert.equal(element("period").value, "today");
});

test("invalid URL periods fall back to the default without adding history", () => {
  const calls = [];
  const { element, historyCalls } = app("http://localhost/?period=yesterday&account=account-a", (url) => { calls.push(url.searchParams.get("period")); return new Promise(() => {}); });
  assert.deepEqual(historyCalls, [["replace", "http://localhost/?account=account-a"]]);
  assert.equal(element("period").value, "last_30_days");
  assert.deepEqual(calls, ["last_30_days"]);
});

function dashboardFixture(url, accounts = ["account-a"], models) {
  const github_accounts = accounts.map((a) => typeof a === "string" ? { login: a, instances: [a] } : a);
  const proxy_instances = github_accounts.flatMap((a) => a.instances.map((name) => ({ name, active_login: a.login, reachable: true, totals: { request_count: 45 } })));
  const account = github_accounts.find((a) => a.login.toLowerCase() === url.searchParams.get("account")?.toLowerCase());
  const instance = url.searchParams.get("instance");
  return {
    github_accounts, proxy_instances, proxy_models: account || instance ? models : null,
    scope: { kind: instance ? "instance" : account ? "account" : "all", account: account?.login, instance },
    telemetry: { totals: { total_tokens: 1234 } },
  };
}

function controllableFetch(accounts = ["account-a"], models) {
  const pending = new Set(), calls = [];
  const fetch = async (url, options) => {
    const route = url.pathname.split("/").pop();
    calls.push(`${options.method} ${route} ${url.searchParams}`);
    if (pending.has(route)) return new Promise(() => {});
    const data = route === "dashboard" ? dashboardFixture(url, accounts, models)
      : route === "events" ? { page: Number(url.searchParams.get("page")), total_pages: 3, total: 45, items: [{ model: `${url.searchParams.get("instance")}-p${url.searchParams.get("page")}` }] } : { synced: true };
    return { ok: true, status: 200, json: async () => ({ data, errors: [] }) };
  };
  return { fetch, pending, calls };
}

test("refresh keeps the current view, locks paging, and ignores repeat syncs while loading", async () => {
  const { fetch, pending, calls } = controllableFetch();
  const { run, element } = app("http://localhost/?account=account-a", fetch);
  await new Promise((resolve) => setImmediate(resolve));
  const metrics = element("metrics").innerHTML, events = element("events").innerHTML;
  assert.ok(events.includes("account-a-p1"));
  pending.add("sync").add("dashboard").add("events");
  element("refresh").dispatch("click");
  assert.equal(element("metrics").innerHTML, metrics);
  assert.equal(element("events").innerHTML, events);
  assert.equal(element("content").getAttribute("aria-busy"), "true");
  assert.equal(element("next").disabled, true);
  assert.equal(element("refresh-label").textContent, "Refreshing…");
  assert.equal(element("refresh").getAttribute("aria-disabled"), "true");
  const requests = calls.length;
  element("refresh").dispatch("click");
  assert.equal(calls.length, requests);
  run("void refresh()");
  assert.equal(element("refresh-label").textContent, "Refresh");
  assert.equal(element("refresh").getAttribute("aria-disabled"), "false");
});

test("event pages keep the current table and pager while the next page loads", async () => {
  const { fetch, pending } = controllableFetch();
  const { run, element } = app("http://localhost/?account=account-a", fetch);
  await new Promise((resolve) => setImmediate(resolve));
  const events = element("events").innerHTML;
  pending.add("events");
  element("next").dispatch("click");
  assert.equal(run("state.page"), 2);
  assert.equal(element("events").innerHTML, events);
  assert.equal(element("events").getAttribute("aria-busy"), "true");
  assert.equal(element("next").disabled, false);
});

test("events are replaced only when the account or period changes", async () => {
  const { fetch, pending } = controllableFetch(["account-a", "account-b"]);
  const { element } = app("http://localhost/?account=account-a", fetch);
  await new Promise((resolve) => setImmediate(resolve));
  const events = element("events").innerHTML;
  pending.add("events");
  element("refresh").dispatch("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(element("events").innerHTML, events);
  element("scope").value = "account:account-b";
  element("scope").dispatch("change");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(element("events").innerHTML.includes("Loading events…"));
  assert.ok(!element("events").innerHTML.includes("account-a-p1"));
});

test("account URLs adopt the canonical login so in-page links do not reload", async () => {
  const { fetch, calls } = controllableFetch();
  const { element, historyCalls, location, popstate } = app("http://localhost/?account=ACCOUNT-A#content", fetch);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(historyCalls, [["replace", "http://localhost/?account=account-a#content"]]);
  calls.length = 0;
  location.hash = "errors-section";
  popstate();
  location.href = "http://localhost/?account=ACCOUNT-A";
  popstate();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, []);
  assert.deepEqual(element("scope").options.map((option) => option.value), ["", "account:account-a"]);
});

test("clicking anywhere in an account row opens it unless text is selected or a new tab is requested", () => {
  for (const [selection, event, search] of [["", {}, "?account=Alice"], ["67,680", {}, ""], ["", { metaKey: true }, ""], ["", { button: 1 }, ""]]) {
    const { element, document, location, scrolled } = app("http://localhost/", undefined, undefined, { selection });
    const link = { dataset: { scopeKind: "account", scopeValue: "Alice" } };
    const row = { querySelector: () => link }, cell = { closest: (selector) => selector === "tr" ? row : null };
    element("content").dispatch("click", { target: cell, ...event });
    assert.equal(location.search, search);
    assert.equal(document.activeElement, search ? element("content") : null);
    assert.deepEqual(scrolled, search ? [0] : []);
  }
});

test("supported models are expanded by default for a single account and hidden for all accounts", async () => {
  const { fetch } = controllableFetch(["Alice"], [{ id: "model-a" }]);
  const { element, run } = app("http://localhost/?account=Alice", fetch);
  await new Promise(setImmediate);
  const toggle = element("supported-models-toggle"), body = element("supported-models");
  assert.equal(element("supported-models-section").hidden, false);
  assert.equal(element("supported-models-note").textContent, "1 model");
  assert.equal(body.hidden, false);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(toggle.textContent, "Hide");
  toggle.dispatch("click");
  assert.equal(body.hidden, true);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(toggle.textContent, "Show");
  toggle.dispatch("click");
  assert.equal(body.hidden, false);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(toggle.textContent, "Hide");
  element("scope").value = "";
  element("scope").dispatch("change");
  await new Promise(setImmediate);
  assert.equal(element("supported-models-section").hidden, true);
  assert.equal(run("currentSupportedModels"), null);
});

test("supported models keep the collapsed state and filter for the same account", async () => {
  const models = [{ id: "model-a" }, { id: "model-b" }];
  const { fetch } = controllableFetch(["Alice"], models);
  const { element, location, popstate } = app("http://localhost/?account=Alice", fetch);
  await new Promise(setImmediate);
  const filter = element("supported-models-filter");
  filter.value = "MoDeL-A";
  filter.dispatch("input");
  element("supported-models-toggle").dispatch("click");
  const assertPreserved = () => {
    assert.equal(element("supported-models").hidden, true);
    assert.equal(element("supported-models-toggle").getAttribute("aria-expanded"), "false");
    assert.equal(filter.value, "MoDeL-A");
    assert.equal(element("supported-models-note").textContent, "1 of 2 models");
    assert.doesNotMatch(element("supported-models").innerHTML, /model-b/);
  };
  element("period").value = "today";
  element("period").dispatch("change");
  await new Promise(setImmediate);
  assertPreserved();
  element("refresh").dispatch("click");
  await new Promise(setImmediate);
  assertPreserved();
  location.search = "?account=ALICE&period=lifetime";
  popstate();
  await new Promise(setImmediate);
  assert.equal(location.search, "?account=Alice&period=lifetime");
  assertPreserved();
});

test("supported models reset the toggle state and filter when navigation changes the account", async () => {
  const { fetch } = controllableFetch(["Alice", "Bob"], [{ id: "model-a" }, { id: "model-b" }]);
  const { element, location, popstate } = app("http://localhost/?account=Alice", fetch);
  await new Promise(setImmediate);
  const filter = element("supported-models-filter"), toggle = element("supported-models-toggle");
  const collapseAndFilter = () => {
    filter.value = "model-a";
    filter.dispatch("input");
    toggle.dispatch("click");
    assert.equal(element("supported-models").hidden, true);
    assert.equal(element("supported-models-note").textContent, "1 of 2 models");
  };
  const assertReset = () => {
    assert.equal(element("supported-models").hidden, false);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(toggle.textContent, "Hide");
    assert.equal(filter.value, "");
    assert.equal(element("supported-models-note").textContent, "2 models");
    assert.match(element("supported-models").innerHTML, /model-b/);
  };
  collapseAndFilter();
  element("scope").value = "account:Bob";
  element("scope").dispatch("change");
  await new Promise(setImmediate);
  assertReset();
  collapseAndFilter();
  location.search = "?account=Alice";
  popstate();
  await new Promise(setImmediate);
  assertReset();
});

test("supported models filter by ID and actual owner and group by the full catalog", () => {
  const { run, element } = app();
  run(`renderSupportedModels([
    { id: 'unlabeled', owned_by: ' ' }, { id: 'vendor/four', owned_by: 'Zeta' },
    { id: 'vendor/three', owned_by: 'Other' }, { id: 'alpha-two', owned_by: ' alpha ' },
  ])`);
  const html = () => element("supported-models").innerHTML;
  const headings = () => [...html().matchAll(/<h4>([^<]+)<\/h4>/g)].map((match) => match[1]);
  assert.deepEqual(headings(), ["alpha", "Other", "Zeta", "Other"]);
  assert.ok(html().indexOf("vendor/three") < html().indexOf("vendor/four"));
  assert.ok(html().indexOf("vendor/four") < html().indexOf("unlabeled"));
  const filter = element("supported-models-filter");
  filter.value = "  OtHeR  ";
  filter.dispatch("input");
  assert.deepEqual(headings(), ["Other"]);
  assert.match(html(), /vendor\/three/);
  assert.doesNotMatch(html(), /unlabeled/);
  assert.equal(element("supported-models-note").textContent, "1 of 4 models");
  filter.value = "VENDOR/FOUR";
  filter.dispatch("input");
  assert.deepEqual(headings(), ["Zeta"]);
  assert.match(html(), /vendor\/four/);
  filter.value = "missing";
  filter.dispatch("input");
  assert.equal(element("supported-models-note").textContent, "0 of 4 models");
  assert.match(html(), /No models match the filter\./);
});

test("supported models show a flat list for one owner and escape text and copy attributes", () => {
  const { run, element } = app();
  const id = `provider/<tag a="x">&'`;
  const escaped = "provider/&lt;tag a=&quot;x&quot;&gt;&amp;&#39;";
  const html = () => element("supported-models").innerHTML;
  run(`renderSupportedModels(${JSON.stringify([{ id, owned_by: "vendor" }, { id: "model-b", owned_by: "vendor" }])})`);
  assert.match(html(), /^<div class="chips">/);
  assert.doesNotMatch(html(), /model-group/);
  assert.ok(html().includes(`<code>${escaped}</code>`));
  assert.ok(html().includes(`data-copy-model="${escaped}" aria-label="Copy ${escaped}"`));
  run(`renderSupportedModels(${JSON.stringify([{ id, owned_by: '<tag "owner">' }, { id: "model-b" }])})`);
  assert.ok(html().includes("&lt;tag &quot;owner&quot;&gt;</h4>"));
  assert.doesNotMatch(html(), /<tag/);
});

test("supported models distinguish an unavailable catalog from an empty one", () => {
  const { run, element } = app();
  const note = element("supported-models-note"), filter = element("supported-models-filter"), list = element("supported-models");
  run(`state.supportedModelsQuery = "model"; renderSupportedModels([{ id: "model-a" }])`);
  assert.equal(filter.hidden, false);
  assert.equal(note.textContent, "1 of 1 model");
  for (const unavailable of ["null", "undefined"]) {
    run(`renderSupportedModels(${unavailable})`);
    assert.equal(note.textContent, "");
    assert.equal(filter.hidden, true);
    assert.match(list.innerHTML, /Supported models are unavailable\./);
  }
  run("renderSupportedModels([])");
  assert.equal(note.textContent, "0 models");
  assert.equal(filter.hidden, true);
  assert.match(list.innerHTML, /No supported models reported\./);
});

function modelCopyHarness(browser) {
  const timers = new Map();
  let nextTimer = 0;
  const { element, document } = app(undefined, undefined, undefined, {
    ...browser,
    setTimeout(callback, delay) {
      assert.equal(delay, 1500);
      timers.set(++nextTimer, callback);
      return nextTimer;
    },
    clearTimeout(timer) { timers.delete(timer); },
  });
  const button = element("test-copy-button");
  const icon = element("test-copy-icon");
  button.dataset = { copyModel: "provider/model-a" };
  button.querySelector = () => icon;
  return { button, icon, document, timers, element, click: () => element("content").dispatch("click", { target: button }) };
}

test("copying a supported model announces success and restores the icon after the latest copy", async () => {
  const copied = [];
  const { button, icon, click, element, timers } = modelCopyHarness({ navigator: { clipboard: { async writeText(id) { copied.push(id); } } } });
  click();
  await new Promise(setImmediate);
  assert.equal(button.dataset.copied, "ok");
  assert.equal(icon.getAttribute("href"), "#icon-check");
  assert.equal(element("announcement").textContent, "Copied provider/model-a.");
  assert.deepEqual([...timers.keys()], [1]);
  click();
  await new Promise(setImmediate);
  assert.deepEqual(copied, ["provider/model-a", "provider/model-a"]);
  assert.deepEqual([...timers.keys()], [2]);
  timers.get(2)();
  assert.equal(button.dataset.copied, undefined);
  assert.equal(icon.getAttribute("href"), "#icon-copy");
});

test("copy fallback runs when clipboard access is missing or rejected and restores focus", async () => {
  for (const mode of ["missing", "rejected", "failed", "threw"]) {
    const navigator = mode === "missing" ? undefined : { clipboard: { async writeText() { throw new Error("denied"); } } };
    const commands = [];
    const { button, click, document, element, timers } = modelCopyHarness({ navigator, execCommand(command) {
      commands.push([command, document.body.children[0]]);
      if (mode === "threw") throw new Error("copy unavailable");
      return mode !== "failed";
    } });
    click();
    await new Promise(setImmediate);
    assert.equal(commands.length, 1);
    const [[command, textarea]] = commands;
    assert.equal(command, "copy");
    assert.equal(textarea.tagName, "textarea");
    assert.equal(textarea.readOnly, true);
    assert.equal(textarea.value, "provider/model-a");
    assert.equal(textarea.selected, true);
    assert.equal(document.body.children.length, 0);
    assert.equal(document.activeElement, button);
    const failed = mode === "failed" || mode === "threw";
    assert.equal(button.dataset.copied, failed ? "failed" : "ok");
    assert.equal(element("announcement").textContent, `${failed ? "Could not copy" : "Copied"} provider/model-a.`);
    timers.get(1)();
    assert.equal(button.dataset.copied, undefined);
  }
});

test("quota cards lead with premium interactions, omit bars for unlimited quotas, and warn from 90%", () => {
  const { run } = app();
  let html = run(`renderQuotas({quota_snapshots:{
    chat:{unlimited:true}, completions:{unlimited:true},
    premium_interactions:{unlimited:false,entitlement:300,quota_remaining:30,percent_remaining:10}
  }})`);
  assert.ok(html.indexOf("Premium interactions") < html.indexOf("Chat"));
  assert.equal((html.match(/<progress /g) ?? []).length, 1);
  assert.ok(html.includes('<div class="card stat warning"><dt>Premium interactions</dt><dd class="stat-value">90.0%<small>used</small></dd>'));
  html = run("renderQuotas({quota_snapshots:{premium_interactions:{unlimited:true,credits_used:120}}})");
  assert.ok(html.includes("<span>120 used</span>"));
  assert.equal((html.match(/<progress /g) ?? []).length, 0);
  assert.equal(run("usageLevel(89.94)"), "");
  assert.equal(run("usageLevel(89.96)"), "warning");
  assert.equal(run("usageLevel(100)"), "exhausted");
  assert.ok(run("quotaUsage({unlimited:false,entitlement:100,quota_remaining:10,percent_remaining:10})").startsWith('<span class="meter-cell warning">'));
});

test("data source errors are deduplicated and limited to the selected account", () => {
  const { run, element } = app();
  run(`const usage = { github_accounts: [{login:'Alice',instances:['a']}, {login:'Bob',instances:['b']}], proxy_instances: [{name:'a',active_login:'Alice'}, {name:'b',active_login:'Bob'}, {name:'c',active_login:null}, {name:'d',active_login:null}] };
    state.dashboardErrors = [
      {target:'a',operation:'usage',message:'HTTP 500'}, {target:'a',operation:'usage',message:'HTTP 500'},
      {target:'b',operation:'token-usage',message:'timeout'}, {target:'c',operation:'usage',message:'c failed'}, {target:'d',operation:'usage',message:'d failed'}, {target:'docker',operation:'discovery',message:'denied'}
    ]; renderDashboard(usage); renderErrors()`);
  assert.equal(element("errors").hidden, false);
  const messages = () => [...element("errors-list").innerHTML.matchAll(/<td class="text">([^<]+)<\/td><\/tr>/g)].map((match) => match[1]);
  assert.equal(element("errors-summary").textContent, "Some data could not be loaded (5)");
  run("state.account = 'Alice'; renderDashboard(usage); renderErrors()");
  assert.deepEqual(messages(), ["HTTP 500", "c failed", "d failed", "denied"]);
  run("state.account = ''; state.instance = 'c'; renderDashboard(usage); renderErrors()");
  assert.deepEqual(messages(), ["c failed", "denied"]);
  run("state.dashboardErrors = []; renderErrors()");
  assert.equal(element("errors").hidden, true);
});

test("an empty account list explains discovery unless data sources failed", () => {
  const { run, element } = app();
  run("renderDashboard({github_accounts:[]})");
  assert.ok(element("accounts").innerHTML.includes("Configure endpoints"));
  run("state.dashboardErrors = [{target:'a',operation:'usage',message:'x'}]; renderDashboard({github_accounts:[]})");
  assert.ok(element("accounts").innerHTML.includes("Accounts are unavailable."));
});

test("the last update shows a time and adds the date for older data", () => {
  const { run, element } = app();
  const updated = (value) => { run(`renderDashboard({meta:{snapshot_at_ms:${value}}})`); return element("updated").textContent; };
  assert.match(updated(Date.now()), /^Updated \d\d:\d\d$/);
  assert.match(updated(new Date(2020, 0, 2, 3, 4).getTime()), /^Updated Jan 2, 2020, 03:04$/);
  assert.equal(updated("undefined"), "");
});

test("theme button cycles auto, light, and dark, and the head script restores the choice on reload", () => {
  const storage = new Map([["copilot-api-dashboard:theme", "sepia"]]);
  const first = app(undefined, undefined, storage);
  const theme = () => first.document.documentElement.dataset.theme;
  assert.equal(theme(), undefined);
  assert.equal(first.element("theme").title, "Auto theme (click for Light)");
  first.element("theme").dispatch("click");
  assert.equal(theme(), "light");
  first.element("theme").dispatch("click");
  assert.equal(theme(), "dark");
  assert.equal(first.element("theme").title, "Dark theme (click for Auto)");
  assert.equal(first.element("announcement").textContent, "Dark theme.");
  const reloaded = app(undefined, undefined, storage);
  assert.equal(reloaded.document.documentElement.dataset.theme, "dark");
  assert.equal(reloaded.element("theme").title, "Dark theme (click for Auto)");
  reloaded.element("theme").dispatch("click");
  assert.equal(reloaded.document.documentElement.dataset.theme, undefined);
  assert.equal(reloaded.element("theme").title, "Auto theme (click for Light)");
  assert.equal(storage.size, 0);
});

test("theme changes still apply when browser storage is unavailable", () => {
  const blocked = { get() { throw new Error("blocked"); }, set() { throw new Error("blocked"); }, delete() { throw new Error("blocked"); } };
  const { element, document } = app(undefined, undefined, blocked);
  assert.equal(element("theme").title, "Auto theme (click for Light)");
  element("theme").dispatch("click");
  assert.equal(document.documentElement.dataset.theme, "light");
});

test("a conflicting bookmark resets to All and preserves the period", () => {
  const { calls, fetch } = controllableFetch();
  const { element, historyCalls } = app("http://localhost/copilot/?account=&instance=Proxy-A&period=today", fetch);
  assert.deepEqual(historyCalls, [["replace", "http://localhost/copilot/?period=today"]]);
  assert.deepEqual(calls, ["GET dashboard period=today", "GET dashboard period=last_7_days"]);
  assert.equal(element("scope").value, "");
  assert.equal(element("period").value, "today");
});

test("an account served by several endpoints combines them and lets request events switch between them", async () => {
  const { fetch, calls } = controllableFetch([{ login: "Alice", instances: ["Proxy One", "proxy:two"] }], [{ id: "model-a" }]);
  const { element, location } = app("http://localhost/?account=Alice&period=this_week", fetch);
  await new Promise(setImmediate);
  const source = element("events-source");
  assert.equal(source.hidden, false);
  assert.deepEqual(source.options.map((option) => option.value), ["Proxy One", "proxy:two"]);
  assert.match(element("supported-models").innerHTML, /model-a/);
  assert.match(element("events").innerHTML, /Proxy One-p1/);
  element("next").dispatch("click");
  await new Promise(setImmediate);
  source.value = "proxy:two";
  source.dispatch("change");
  assert.match(element("events").innerHTML, /Loading events…/);
  await new Promise(setImmediate);
  assert.match(element("events").innerHTML, /proxy:two-p1/);
  element("refresh").dispatch("click");
  await new Promise(setImmediate);
  assert.equal(source.value, "proxy:two");
  assert.equal(location.search, "?account=Alice&period=this_week");
  assert.deepEqual(calls, [
    "GET dashboard period=this_week&account=Alice",
    "GET events instance=Proxy+One&period=this_week&page=1&page_size=20",
    "GET events instance=Proxy+One&period=this_week&page=2&page_size=20",
    "GET events instance=proxy%3Atwo&period=this_week&page=1&page_size=20",
    "POST sync account=Alice",
    "GET dashboard period=this_week&account=Alice",
    "GET events instance=proxy%3Atwo&period=this_week&page=1&page_size=20",
  ]);
});

test("endpoints that cannot report a GitHub account stay listed and selectable", () => {
  const { run, element } = app();
  run(`const usage = { github_accounts: [{login:'Alice',instances:['a']}], proxy_instances: [
      { name: 'a', active_login: 'Alice' }, { name: 'Offline', active_login: null, totals: null }, { name: 'Unlinked', active_login: null, totals: { total_tokens: 42 } }
    ], telemetry: { totals: { total_tokens: 42 } }, proxy_models: [{ id: 'model-local' }] };
    renderDashboard(usage);`);
  assert.match(element("accounts").innerHTML, /data-scope-kind="instance" data-scope-value="Offline">Offline<\/a><span class="cell-note">Quota unavailable/);
  assert.match(element("accounts").innerHTML, /data-scope-value="Unlinked".*?<td class="number">42<\/td>/);
  assert.deepEqual(element("scope").options.map((option) => option.value), ["", "account:Alice", "instance:Offline", "instance:Unlinked"]);
  run("state.instance = 'Unlinked'; renderDashboard(usage);");
  assert.match(element("identity").innerHTML, /GitHub quota is unavailable/);
  assert.match(element("metrics").innerHTML, /42/);
  assert.match(element("supported-models").innerHTML, /model-local/);
  assert.equal(element("events-section").hidden, false);
  assert.equal(element("events-source").hidden, true);
  run("usage.github_accounts[0].instances.push('a2'); state.instance = 'a'; renderDashboard(usage);");
  assert.match(element("identity").innerHTML, /data-login="Alice"/);
  assert.deepEqual(element("events-source").options.map((option) => option.value), ["a"]);
  assert.equal(run("state.liveInstance"), "a");
});

test("text from the API and the URL is escaped wherever it is rendered", () => {
  const { run, element } = app();
  const evil = `<img src=x onerror="alert(1)">`;
  const usage = {
    github_accounts: [{ login: evil, copilot_plan: evil, quota_reset_date: evil, instances: ["a"] }],
    proxy_instances: [{ name: "a", active_login: evil }, { name: evil, active_login: null }],
    proxy_models: [{ id: evil, owned_by: evil }, { id: "b", owned_by: "c" }],
    telemetry: { totals: { costs: [{ currency: evil, total_cost_nanos: 1 }] }, by_model: [{ model: evil, total_tokens: 1 }], days: [{ date: evil, totals: { total_tokens: 1 } }] },
  };
  const event = Object.fromEntries(["model", "source", "endpoint", "created_at_utc", "request_outcome"].map((key) => [key, evil]));
  const escaped = (...ids) => {
    for (const id of ids) {
      assert.ok(element(id).innerHTML.includes("&lt;img"), id);
      assert.doesNotMatch(element(id).innerHTML, /<img|onerror="/, id);
    }
  };
  run(`const usage = ${JSON.stringify(usage)}; state.dashboardErrors = ${JSON.stringify([{ target: evil, operation: evil, message: evil }])};
    renderDashboard(usage); renderErrors(); renderEvents(${JSON.stringify({ page: 1, total_pages: 1, total: 1, items: [event] })})`);
  escaped("accounts", "metrics", "trend", "models", "errors-list", "events");
  assert.doesNotMatch(run("trendTooltip(chartDays[0])"), /<img/);
  run("state.account = usage.github_accounts[0].login; renderDashboard(usage)");
  escaped("identity", "supported-models");
  run("state.account = usage.github_accounts[0].login + ' from the URL'; renderDashboard(null)");
  escaped("identity");
});

test("events display provider or source and explain counts that differ from the summary", () => {
  const { run, element } = app();
  run(`const events = { page: 1, total_pages: 1, total: 3, items: [
    { provider_name: 'Third Party', source: 'ignored' }, { provider_name: '', source: 'CLI' }, {}
  ] };
  state.liveInstance = 'a'; liveRequests.set('a', 5); renderEvents(events);`);
  assert.match(element("events").innerHTML, /<td class="text">Third Party<\/td>/);
  assert.match(element("events").innerHTML, /<td class="text">CLI<\/td>/);
  assert.doesNotMatch(element("events").innerHTML, /ignored/);
  const note = (counted) => { run(`liveRequests.set('a', ${counted}); renderEvents(events)`); return element("events-note").textContent; };
  assert.equal(note(5), "3 requests · older requests are no longer listed");
  assert.equal(note(2), "3 requests · 1 since the last update");
  assert.equal(note(3), "3 requests");
  assert.equal(note(null), "3 requests");
});
