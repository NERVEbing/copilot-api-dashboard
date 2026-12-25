const $ = (id) => document.getElementById(id);
const appBaseURL = new URL(".", document.baseURI);
const escapeHTML = (value) => String(value ?? "—").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const numeric = (value) => typeof value === "number" && Number.isFinite(value);
const number = (value) => numeric(value) ? value.toLocaleString("en-US", { maximumFractionDigits: 3 }) : "—";
const percent = (value) => value > 0 && value < 0.05 ? "<0.1" : value.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const axis = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const tokens = (value) => numeric(value) ? compact.format(value) : "—";
const empty = (message) => `<p class="empty">${escapeHTML(message)}</p>`;
const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#icon-${name}"/></svg>`;
const periods = { today: "Today", this_week: "This week", last_7_days: "Last 7 days", this_month: "This month", last_30_days: "Last 30 days", lifetime: "Lifetime" };
const defaultPeriod = "last_30_days";
const themeKey = "copilot-api-dashboard:theme";
const themeNames = { auto: "Auto", light: "Light", dark: "Dark" };
const themes = Object.keys(themeNames);
// Families drawn in their brand color, matched by model name. Every other model shares the neutral color.
const modelFamilies = [
  { id: "gpt", name: "GPT", pattern: /^(gpt-|codex-|o\d)/i },
  { id: "claude", name: "Claude", pattern: /^claude-/i },
  { id: "gemini", name: "Gemini", pattern: /^gemini-/i },
];
const otherFamily = { id: "other", name: "Other" };
const state = { account: "", instance: "", liveInstance: null, period: defaultPeriod, page: 1, totalPages: 1, dashboardErrors: [], eventErrors: [], showAccountNames: false, supportedModelsOpen: true, supportedModelsQuery: "" };
let dashboardController;
let eventsController;
let refreshID = 0;
let chartDays = null;
let accountLabels = new Map();
let unrelatedTargets = new Set();
let liveRequests = new Map();
let shownEvents = "";
let currentSupportedModels = null;
let supportedModelsScope = "";
const copyTimers = new WeakMap();
const tableViews = new Map();
const sorts = { accounts: { column: 3, direction: -1 }, models: { column: 1, direction: -1 }, days: { column: 0, direction: 1 } };

function cacheHitRate(usage) {
  const counts = [usage?.input_tokens, usage?.cache_read_input_tokens, usage?.cache_creation_input_tokens];
  if (counts.some((value) => !numeric(value) || value < 0)) return null;
  const total = counts.reduce((sum, value) => sum + value, 0);
  return numeric(total) && total > 0 ? usage.cache_read_input_tokens / total * 100 : null;
}

function cacheHitRateText(usage) {
  const rate = cacheHitRate(usage);
  return rate === null ? "—" : `${escapeHTML(percent(rate))}%`;
}

function duration(value) {
  if (!numeric(value) || value < 0) return "—";
  return value < 1000 ? `${value.toFixed(0)} ms` : `${(value / 1000).toFixed(2)} s`;
}

function dateText(value, options) {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? String(value ?? "") : date.toLocaleDateString("en-US", { timeZone: "UTC", ...options });
}

function timeText(timestamp, options) {
  const date = new Date(numeric(timestamp) ? timestamp : NaN);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const day = date.toDateString() === now.toDateString() ? {} : { month: "short", day: "numeric", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) };
  return date.toLocaleString("en-US", { ...day, hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...options });
}

function planText(plan) {
  return plan ? plan.split("_").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ") : "—";
}

function requestOutcome(value) {
  switch (value) {
    case "completed": return '<span class="outcome">Completed</span>';
    case "cancelled": return '<span class="outcome warning">Cancelled</span>';
    case "error": return '<span class="outcome exhausted">Error</span>';
    default: return "—";
  }
}

function amountText(currency, amount, maximumFractionDigits) {
  const digits = { minimumFractionDigits: 2, maximumFractionDigits };
  try {
    return amount.toLocaleString("en-US", { style: "currency", currency, ...digits });
  } catch {
    return `${currency} ${amount.toLocaleString("en-US", digits)}`;
  }
}

function money(costs) {
  if (!Array.isArray(costs) || costs.length === 0) return "—";
  return costs.map((cost) => {
    if (!numeric(cost.total_cost_nanos)) return "—";
    const amount = cost.total_cost_nanos / 1e9;
    const subcent = amount > 0 && amount < 0.01;
    const display = subcent && amount < 0.000001 ? `<${amountText(cost.currency, 0.000001, 6)}` : amountText(cost.currency, amount, subcent ? 6 : 2);
    return `<span class="money">${escapeHTML(display)}</span>`;
  }).join("");
}

function costValue(costs) {
  return costs?.length === 1 && numeric(costs[0].total_cost_nanos) ? costs[0].total_cost_nanos : null;
}

// A column pairs its header with the value used for sorting and the markup of its cells.
const textColumn = (label, value, cell = (item) => escapeHTML(value(item))) => ({ label, value, cell, text: true });
const numberColumn = (label, value, format = number) => ({ label, value, cell: (item) => format(value(item)) });
const costColumn = (costs) => ({ label: "Est. cost", costs, value: (item) => costValue(costs(item)), cell: (item) => money(costs(item)) });
const cacheHitColumn = (usage) => ({ label: "Cache hit", value: (item) => cacheHitRate(usage(item)), cell: (item) => cacheHitRateText(usage(item)) });
const groupColumns = (group, columns) => columns.map((column) => ({ ...column, group }));
const tokenColumns = [["Input", "input_tokens"], ["Output", "output_tokens"], ["Cache read", "cache_read_input_tokens"], ["Cache write", "cache_creation_input_tokens"]].map(([label, key]) => numberColumn(label, (item) => item[key], tokens));

function headerCell(column, index, sortID, disabled) {
  const sort = sorts[sortID], active = sort && !disabled && sort.column === index;
  const ascending = sort?.direction === 1;
  const content = sort ? `<button type="button" class="sort" data-sort="${sortID}" data-column="${index}"${disabled ? ' disabled title="Cost sorting requires a single currency"' : ""}>${escapeHTML(column.label)}<span aria-hidden="true">${active ? ascending ? "↑" : "↓" : "↕"}</span></button>` : escapeHTML(column.label);
  return `<th scope="col"${column.text ? "" : ' class="number"'}${column.title ? ` title="${escapeHTML(column.title)}"` : ""}${sort ? ` aria-sort="${active ? ascending ? "ascending" : "descending" : "none"}"` : ""}>${content}</th>`;
}

// Neighboring columns of one group share a header above them.
function groupHeader(columns) {
  const groups = [];
  for (const { group } of columns) {
    if (groups.length && groups.at(-1).group === group) groups.at(-1).span++;
    else groups.push({ group, span: 1 });
  }
  if (groups.length < 2) return { colgroups: "", row: "" };
  return {
    colgroups: groups.map(({ span }) => `<colgroup span="${span}"></colgroup>`).join(""),
    row: `<tr>${groups.map(({ group, span }) => group ? `<th scope="colgroup" colspan="${span}"><span class="column-group">${group}</span></th>` : "<td></td>".repeat(span)).join("")}</tr>`,
  };
}

function table(label, columns, items, sortID, disabledColumn = -1) {
  const groups = groupHeader(columns);
  const head = columns.map((column, index) => headerCell(column, index, sortID, index === disabledColumn)).join("");
  const rows = items.map((item) => `<tr>${columns.map((column, index) => index
    ? `<td class="${column.text ? "text" : "number"}">${column.cell(item)}</td>`
    : `<th scope="row" class="text">${column.cell(item)}</th>`).join("")}</tr>`).join("");
  return `<div class="table-scroll"${sortID ? ` data-table="${sortID}"` : ""} tabindex="0" role="region" aria-label="${escapeHTML(`${label} table`)}"><table><caption class="sr-only">${escapeHTML(label)}</caption>${groups.colgroups}<thead>${groups.row}<tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function sortableTable(id, label, columns, items) {
  const cost = columns.findIndex((column) => column.costs);
  const currencies = new Set(cost < 0 ? [] : items.flatMap((item) => (columns[cost].costs(item) ?? []).map((value) => value.currency)));
  const disabledColumn = currencies.size === 1 ? -1 : cost;
  if (disabledColumn >= 0 && sorts[id].column === disabledColumn) sorts[id] = { column: 0, direction: 1 };
  const view = () => {
    const sort = sorts[id], value = columns[sort.column].value, name = columns[0].value;
    const missing = (entry) => entry == null || (typeof entry === "number" && Number.isNaN(entry));
    const compare = (a, b) => typeof a === "string" ? a.localeCompare(b, "en", { sensitivity: "base" }) : a === b ? 0 : a < b ? -1 : 1;
    const sorted = [...items].sort((a, b) => {
      const av = value(a), bv = value(b);
      if (missing(av) || missing(bv)) return Number(missing(av)) - Number(missing(bv)) || compare(name(a), name(b));
      return compare(av, bv) * sort.direction || compare(name(a), name(b));
    });
    return table(label, columns, sorted, id, disabledColumn);
  };
  tableViews.set(id, view);
  return view();
}

function redrawTable(id) {
  const container = document.querySelector(`[data-table="${id}"]`);
  if (!container) return;
  const scrollLeft = container.scrollLeft;
  const focused = document.activeElement, restoreFocus = container.contains(focused);
  const column = restoreFocus ? focused.closest("button[data-sort]")?.dataset.column : undefined;
  const href = restoreFocus ? focused.closest("a[data-scope-kind]")?.href : undefined;
  container.outerHTML = tableViews.get(id)();
  const replacement = document.querySelector(`[data-table="${id}"]`);
  replacement.scrollLeft = scrollLeft;
  if (restoreFocus) {
    let target = replacement;
    if (column != null) target = replacement.querySelector(`[data-column="${column}"]`) ?? target;
    else if (href) target = [...replacement.querySelectorAll("a[data-scope-kind]")].find((link) => link.href === href) ?? target;
    target.focus({ preventScroll: true });
  }
}

function validMeteredQuota(quota) {
  return quota?.unlimited === false && numeric(quota.entitlement) && quota.entitlement > 0;
}

function remainingValue(quota) {
  if (quota?.unlimited !== false || quota.entitlement === 0) return null;
  return numeric(quota.quota_remaining) && quota.quota_remaining >= 0 ? quota.quota_remaining : null;
}

function usedValue(quota) {
  if (quota?.unlimited === true) {
    return quota.has_quota !== false && numeric(quota.credits_used) && quota.credits_used >= 0 ? quota.credits_used : null;
  }
  if (!validMeteredQuota(quota)) return null;
  const remaining = remainingValue(quota);
  if (numeric(remaining)) return Math.max(0, quota.entitlement - remaining);
  const usedPercent = usedPercentValue(quota);
  return numeric(usedPercent) ? quota.entitlement * usedPercent / 100 : null;
}

function usedPercentValue(quota) {
  if (quota?.unlimited !== false || quota.entitlement === 0) return null;
  return numeric(quota.percent_remaining) ? 100 - Math.min(100, Math.max(0, quota.percent_remaining)) : null;
}

function quotaUsed(quota) {
  return number(usedValue(quota));
}

function quotaRemaining(quota) {
  if (quota?.unlimited === true) return "Unlimited";
  return number(remainingValue(quota));
}

function quotaTotal(quota) {
  if (quota?.unlimited === true) return "Unlimited";
  return validMeteredQuota(quota) ? number(quota.entitlement) : "—";
}

function usageLevel(usedPercent) {
  const rounded = Math.round(usedPercent * 10) / 10;
  return rounded >= 100 ? "exhausted" : rounded >= 90 ? "warning" : "";
}

function meter(value, label) {
  return `<progress value="${Math.min(100, Math.max(0, value))}" max="100" aria-label="${escapeHTML(label)}"></progress>`;
}

function meterCell(value, suffix, className = "") {
  if (!numeric(value)) return "—";
  const display = `${percent(value)}%`;
  return `<span class="meter-cell${className ? ` ${className}` : ""}">${meter(value, `${display} ${suffix}`)}<span>${escapeHTML(display)}</span></span>`;
}

function quotaUsage(quota) {
  if (quota?.unlimited === true) return "Unlimited";
  const usedPercent = usedPercentValue(quota);
  return numeric(usedPercent) ? meterCell(usedPercent, "used", usageLevel(usedPercent)) : "—";
}

function stat(label, value, notes = [], bar = "", level = "") {
  return `<div class="card stat${level ? ` ${level}` : ""}"><dt>${escapeHTML(label)}</dt><dd class="stat-value">${value}</dd>${bar ? `<dd>${bar}</dd>` : ""}${notes.length ? `<dd class="stat-notes">${notes.map((note) => `<span>${note}</span>`).join("")}</dd>` : ""}</div>`;
}

function quotaStat(label, quota) {
  const used = usedValue(quota), usedPercent = usedPercentValue(quota), remaining = remainingValue(quota);
  if (quota?.unlimited === true) return stat(label, "Unlimited", numeric(used) ? [`${number(used)} used`] : []);
  const notes = [];
  if (numeric(used)) notes.push(`${number(used)} of ${quotaTotal(quota)} used`);
  if (numeric(remaining)) notes.push(`${number(remaining)} remaining`);
  if (!numeric(usedPercent)) return stat(label, "—", notes.length ? notes : ["Not available"]);
  const display = `${percent(usedPercent)}%`;
  return stat(label, `${escapeHTML(display)}<small>used</small>`, notes, meter(usedPercent, `${label}: ${display} used`), usageLevel(usedPercent));
}

function renderQuotas(account) {
  return `<dl class="stats quotas">${[["premium_interactions", "Premium interactions"], ["chat", "Chat"], ["completions", "Completions"]].map(([key, label]) => quotaStat(label, account.quota_snapshots?.[key])).join("")}</dl>`;
}

function renderMetrics(totals) {
  const split = (parts) => totals ? parts.map(([label, value]) => `${label} ${tokens(value)}`) : [];
  $("metrics").innerHTML = [
    stat("Total tokens", tokens(totals?.total_tokens), split([["Input", totals?.input_tokens], ["Output", totals?.output_tokens]])),
    stat("Requests", number(totals?.request_count)),
    stat("Est. cost", money(totals?.costs), totals?.costs?.length ? ["Based on API pricing, not a bill"] : []),
    stat("Cache hit rate", cacheHitRateText(totals), split([["Read", totals?.cache_read_input_tokens], ["Write", totals?.cache_creation_input_tokens]])),
  ].join("");
}

function modelFamily(model) {
  const name = model.slice(model.lastIndexOf("/") + 1);
  return modelFamilies.find(({ pattern }) => pattern.test(name)) ?? otherFamily;
}

function familyDot(family) {
  return `<i class="dot family-${family.id}" aria-hidden="true"></i>`;
}

// The order is fixed so that every view stacks and lists the families alike.
function dayFamilies(day) {
  const totals = new Map();
  let rest = numeric(day.totals?.total_tokens) ? day.totals.total_tokens : 0;
  for (const model of day.by_model ?? []) {
    const family = modelFamily(model.model);
    if (family === otherFamily || !numeric(model.total_tokens)) continue;
    totals.set(family, (totals.get(family) ?? 0) + model.total_tokens);
    rest -= model.total_tokens;
  }
  if (rest > 0) totals.set(otherFamily, rest);
  return [...modelFamilies, otherFamily].filter((family) => totals.get(family) > 0).map((family) => ({ family, value: totals.get(family) }));
}

function trendTooltip(day) {
  const title = `<strong>${escapeHTML(dateText(day.date, { weekday: "short", month: "short", day: "numeric", year: "numeric" }))}</strong>`;
  if (day.recorded === false) return `${title}<p class="muted">No recorded usage</p>`;
  const row = (label, value) => `<div><dt>${label}</dt><dd>${value}</dd></div>`;
  return `${title}<dl>${row("Total tokens", tokens(day.totals?.total_tokens))}${dayFamilies(day).map(({ family, value }) => row(`${familyDot(family)}${family.name}`, tokens(value))).join("")}</dl><dl class="tooltip-rest">${row("Requests", number(day.totals?.request_count))}${row("Est. cost", money(day.totals?.costs))}</dl>`;
}

function trendIndexAt(position, start, end, count) {
  if (count <= 1 || end <= start) return 0;
  return Math.min(count - 1, Math.max(0, Math.floor((position - start) / (end - start) * count)));
}

function setupTrendInteraction(days, { width, left, right, band, barWidth }) {
  const plot = $("trend").querySelector(".chart-plot");
  if (!plot) return;
  const svg = plot.querySelector("svg"), hitArea = plot.querySelector(".chart-hit-area"), cursor = plot.querySelector(".chart-cursor"), tooltip = plot.querySelector(".chart-tooltip");
  let selected = -1;

  const hide = (reset = false) => {
    if (reset) selected = -1;
    cursor.setAttribute("visibility", "hidden");
    tooltip.hidden = true;
  };
  const show = (index) => {
    if (index === selected && !tooltip.hidden) return;
    selected = index;
    cursor.setAttribute("x", left + band * index);
    cursor.setAttribute("visibility", "visible");
    tooltip.innerHTML = trendTooltip(days[index]);
    tooltip.hidden = false;
    const center = left + band * (index + 0.5), reach = barWidth / 2 + 12, tooltipWidth = tooltip.offsetWidth;
    const beside = center + reach + tooltipWidth <= width ? center + reach : center - reach - tooltipWidth;
    tooltip.style.left = `${Math.max(0, Math.min(beside, width - tooltipWidth))}px`;
  };
  const showAtPointer = (event) => show(trendIndexAt(event.clientX - svg.getBoundingClientRect().left, left, width - right, days.length));

  hitArea.addEventListener("pointermove", showAtPointer);
  hitArea.addEventListener("pointerdown", (event) => {
    showAtPointer(event);
    if (event.pointerType !== "mouse") plot.focus({ preventScroll: true });
  });
  hitArea.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse") hide();
  });
  plot.addEventListener("focus", () => show(selected >= 0 ? selected : days.length - 1));
  plot.addEventListener("blur", () => hide(true));
  plot.addEventListener("keydown", (event) => {
    let index = selected >= 0 ? selected : days.length - 1;
    if (event.key === "ArrowLeft") index = Math.max(0, index - 1);
    else if (event.key === "ArrowRight") index = Math.min(days.length - 1, index + 1);
    else if (event.key === "Home") index = 0;
    else if (event.key === "End") index = days.length - 1;
    else if (event.key === "Escape") { hide(); return; }
    else return;
    event.preventDefault();
    show(index);
  });
}

function chartScale(max) {
  const rough = max / 4, power = 10 ** Math.floor(Math.log10(rough));
  const step = Math.max(1, [1, 2, 2.5, 5, 10].find((factor) => factor * power >= rough) * power);
  return { step, top: Math.ceil(max / step) * step };
}

function chartBar(family, x, y, width, height, rounded) {
  const radius = rounded ? Math.min(2, width / 4, height) : 0;
  return `<path class="family-${family.id}" d="M${x} ${y + height}V${y + radius}q0 ${-radius} ${radius} ${-radius}H${x + width - radius}q${radius} 0 ${radius} ${radius}V${y + height}z"/>`;
}

function trendChart(days, values, width) {
  const height = 260, left = 46, right = 2, top = 10, bottom = 28;
  const { step, top: max } = chartScale(Math.max(1, ...values));
  const band = (width - left - right) / days.length, barWidth = Math.max(1, Math.min(44, band * 0.7));
  const y = (value) => top + (1 - value / max) * (height - top - bottom);
  const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, index) => index * step)
    .map((value) => `<line class="grid" x1="${left}" x2="${width - right}" y1="${y(value)}" y2="${y(value)}"/><text x="${left - 10}" y="${y(value) + 4}" text-anchor="end">${escapeHTML(axis.format(value))}</text>`).join("");
  const years = new Set(days.map((day) => day.date.slice(0, 4))).size > 1;
  // Without room for evenly spaced labels, only the first and last day are labeled.
  const slots = Math.floor((width - left) / (years ? 130 : 72));
  const every = slots > 1 ? Math.ceil(days.length / slots) : Math.max(1, days.length - 1);
  const labels = days.map((day, index) => {
    if ((days.length - 1 - index) % every) return "";
    const edge = index === days.length - 1 && band < (years ? 80 : 44);
    return `<text x="${edge ? width - right : left + band * (index + 0.5)}" y="${height - 6}" text-anchor="${edge ? "end" : "middle"}">${escapeHTML(dateText(day.date, { month: "short", day: "numeric", ...(years ? { year: "numeric" } : {}) }))}</text>`;
  }).join("");
  const bars = days.map((day, index) => {
    const x = left + band * index + (band - barWidth) / 2, parts = dayFamilies(day);
    let sum = 0;
    return `<g class="chart-day">${parts.map(({ family, value }, part) => {
      const base = y(sum);
      sum += value;
      const last = part === parts.length - 1, size = base - y(sum), gap = !last && size > 3 ? 1 : 0;
      return chartBar(family, x, y(sum) + gap, barWidth, size - gap, last);
    }).join("")}</g>`;
  }).join("");
  const svg = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Tokens per day by model family. Exact values are available in the daily values table.">${ticks}<rect class="chart-cursor" y="${top}" width="${band}" height="${height - top - bottom}" visibility="hidden"/>${bars}${labels}<rect class="chart-hit-area" x="${left}" y="0" width="${width - left - right}" height="${height}"/></svg>`;
  return { svg, geometry: { width, left, right, band, barWidth } };
}

function renderTrend(days) {
  chartDays = days;
  const container = $("trend"), expanded = container.querySelector(".chart-details")?.open;
  if (!Array.isArray(days)) { container.innerHTML = empty("Usage is unavailable."); return; }
  const values = days.map((day) => numeric(day.totals?.total_tokens) ? day.totals.total_tokens : 0);
  if (!days.some((day, index) => values[index] || day.totals?.request_count)) { container.innerHTML = empty("No usage in this period."); return; }
  const { svg, geometry } = trendChart(days, values, Math.max(240, (container.clientWidth || 800) - 40));
  const used = new Set(days.flatMap(dayFamilies).map(({ family }) => family));
  const legend = [...modelFamilies, otherFamily].filter((family) => used.has(family)).map((family) => `<li>${familyDot(family)}${family.name}</li>`).join("");
  container.innerHTML = `<div class="chart${state.period === "today" ? " chart-today" : ""}"><div class="chart-plot" tabindex="0" role="group" aria-label="Daily tokens. Use Left and Right Arrow keys to inspect dates.">${svg}<div class="chart-tooltip" role="status" aria-atomic="true" hidden></div></div><ul class="legend">${legend}</ul></div>
    <details class="chart-details"${expanded ? " open" : ""}><summary>Daily values</summary>${sortableTable("days", "Daily values", [
      textColumn("Date", (day) => day.date, (day) => `${escapeHTML(dateText(day.date, { month: "short", day: "numeric", year: "numeric" }))}${day.recorded === false ? '<span class="cell-note">Not recorded</span>' : ""}`),
      numberColumn("Tokens", (day) => day.totals?.total_tokens, tokens),
      numberColumn("Requests", (day) => day.totals?.request_count),
      costColumn((day) => day.totals?.costs),
    ], days)}</details>`;
  setupTrendInteraction(days, geometry);
}

function renderModels(models) {
  if (!Array.isArray(models)) { $("models").innerHTML = empty("Usage is unavailable."); return; }
  if (!models.length) { $("models").innerHTML = empty("No usage in this period."); return; }
  const total = models.reduce((sum, model) => sum + (numeric(model.total_tokens) ? model.total_tokens : 0), 0);
  const share = (model) => total > 0 && numeric(model.total_tokens) ? model.total_tokens / total * 100 : null;
  $("models").innerHTML = sortableTable("models", "Model breakdown", [
    textColumn("Model", (model) => model.model, (model) => `<span class="model-name">${familyDot(modelFamily(model.model))}${escapeHTML(model.model)}</span>`),
    numberColumn("Tokens", (model) => model.total_tokens, tokens),
    { label: "Share", value: share, cell: (model) => meterCell(share(model), "of tokens", `family-${modelFamily(model.model).id}`) },
    numberColumn("Requests", (model) => model.request_count),
    costColumn((model) => model.costs),
    cacheHitColumn((model) => model),
    ...tokenColumns,
  ], models);
}

function updateSupportedModelsToggle() {
  const button = $("supported-models-toggle");
  button.setAttribute("aria-expanded", String(state.supportedModelsOpen));
  button.textContent = state.supportedModelsOpen ? "Hide" : "Show";
  $("supported-models").hidden = !state.supportedModelsOpen;
  $("supported-models-filter").hidden = !state.supportedModelsOpen || !currentSupportedModels?.length;
}

function renderSupportedModels(models) {
  currentSupportedModels = Array.isArray(models) ? models : null;
  updateSupportedModelsToggle();
  const note = $("supported-models-note"), list = $("supported-models");
  if (!currentSupportedModels) {
    note.textContent = "";
    list.innerHTML = empty("Supported models are unavailable.");
    return;
  }
  const unit = models.length === 1 ? "model" : "models";
  note.textContent = `${number(models.length)} ${unit}`;
  if (!models.length) {
    list.innerHTML = empty("No supported models reported.");
    return;
  }
  const ownerOf = (model) => (model.owned_by ?? "").trim();
  const query = state.supportedModelsQuery.trim().toLowerCase();
  const filtered = models.filter((model) => model.id.toLowerCase().includes(query) || ownerOf(model).toLowerCase().includes(query));
  if (query) note.textContent = `${number(filtered.length)} of ${number(models.length)} ${unit}`;
  if (!filtered.length) {
    list.innerHTML = empty("No models match the filter.");
    return;
  }
  const chips = (items) => `<div class="chips">${items.map((model) => {
    const id = escapeHTML(model.id);
    return `<button type="button" class="chip" data-copy-model="${id}" aria-label="Copy ${id}" title="Copy ${id}"><code>${id}</code>${icon("copy")}</button>`;
  }).join("")}</div>`;
  if (new Set(models.map(ownerOf)).size < 2) {
    list.innerHTML = chips(filtered);
    return;
  }
  const groups = new Map();
  for (const model of filtered) {
    const owner = ownerOf(model);
    if (!groups.has(owner)) groups.set(owner, []);
    groups.get(owner).push(model);
  }
  const owners = [...groups.keys()].filter(Boolean).sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
  if (groups.has("")) owners.push("");
  list.innerHTML = owners.map((owner) => `<div class="model-group"><h4>${escapeHTML(owner || "Other")}</h4>${chips(groups.get(owner))}</div>`).join("");
}

function showCopyResult(button, result) {
  if (result) button.dataset.copied = result;
  else delete button.dataset.copied;
  button.querySelector("use")?.setAttribute("href", `#icon-${result === "ok" ? "check" : result ? "alert" : "copy"}`);
}

async function copyModel(button) {
  const id = button.dataset.copyModel;
  let ok = false;
  const clipboard = globalThis.navigator?.clipboard;
  try {
    if (clipboard?.writeText) {
      await clipboard.writeText(id);
      ok = true;
    }
  } catch {
    // Use the selection-based fallback when clipboard access is denied.
  }
  if (!ok) {
    const textarea = document.createElement("textarea");
    textarea.readOnly = true;
    textarea.value = id;
    textarea.style.cssText = "position: fixed; top: 0; left: 0; opacity: 0; pointer-events: none;";
    document.body.append(textarea);
    textarea.select();
    try {
      ok = Boolean(document.execCommand?.("copy"));
    } catch {
      ok = false;
    } finally {
      textarea.remove();
      button.focus?.({ preventScroll: true });
    }
  }
  clearTimeout(copyTimers.get(button));
  showCopyResult(button, ok ? "ok" : "failed");
  $("announcement").textContent = ok ? `Copied ${id}.` : `Could not copy ${id}.`;
  copyTimers.set(button, setTimeout(() => {
    showCopyResult(button, "");
    copyTimers.delete(button);
  }, 1500));
}

function scopeLink(kind, value, html, className = "account-link") {
  const url = filterURL(kind === "account" ? value : "", kind === "instance" ? value : "", state.period);
  return `<a class="${className}" href="${escapeHTML(url)}" data-scope-kind="${kind}" data-scope-value="${escapeHTML(value)}">${html}</a>`;
}

function updateAccountLabels(accounts) {
  const counts = new Map();
  for (const a of accounts) {
    const name = a.display_name || a.login;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  accountLabels = new Map(accounts.filter((a) => a.display_name).map((a) => [
    a.login.toLowerCase(), counts.get(a.display_name) > 1 ? `${a.display_name} (${a.login})` : a.display_name,
  ]));
}

function accountLabel(login) {
  return state.showAccountNames && login ? accountLabels.get(login.toLowerCase()) ?? login : login;
}

function renderAccounts(accounts, unlinked) {
  const rows = [...accounts, ...unlinked];
  if (!rows.length) {
    $("accounts-note").textContent = "";
    $("accounts").innerHTML = empty(state.dashboardErrors.length ? "Accounts are unavailable." : "No GitHub accounts found. Configure endpoints or connect Copilot API containers to the dashboard network.");
    return;
  }
  $("accounts-note").textContent = `${number(accounts.length)} total`;
  const resets = new Set(accounts.map((a) => a.quota_reset_date).filter(Boolean));
  const cycle = resets.size === 1 ? `resets ${dateText([...resets][0], { month: "short", day: "numeric" })}` : "current billing cycle";
  const source = (name, label, note) => `${icon(name)}${label}<span class="muted">${escapeHTML(note)}</span>`;
  const premium = (row) => row.quota_snapshots?.premium_interactions;
  $("accounts").innerHTML = sortableTable("accounts", "Accounts", [
    textColumn("Account", (row) => row.login ? accountLabel(row.login) : row.name, (row) => row.login
      ? scopeLink("account", row.login, escapeHTML(accountLabel(row.login)))
      : `${scopeLink("instance", row.name, escapeHTML(row.name))}<span class="cell-note">Quota unavailable</span>`),
    ...groupColumns(source("github", "Reported by GitHub", `premium quota, ${cycle}`), [
      textColumn("Plan", (row) => row.copilot_plan, (row) => escapeHTML(planText(row.copilot_plan))),
      { label: "% used", value: (row) => usedPercentValue(premium(row)), cell: (row) => quotaUsage(premium(row)) },
      { label: "Used", value: (row) => usedValue(premium(row)), cell: (row) => quotaUsed(premium(row)) },
      { label: "Remaining", value: (row) => remainingValue(premium(row)), cell: (row) => quotaRemaining(premium(row)) },
      { label: "Total", value: (row) => validMeteredQuota(premium(row)) ? premium(row).entitlement : null, cell: (row) => quotaTotal(premium(row)) },
    ]),
    ...groupColumns(source("brand", "Counted by Copilot API", periods[state.period].toLowerCase()), [
      numberColumn("Tokens", (row) => row.totals?.total_tokens, tokens),
      numberColumn("Requests", (row) => row.totals?.request_count),
      costColumn((row) => row.totals?.costs),
      cacheHitColumn((row) => row.totals),
    ]),
  ], rows);
}

function renderIdentity(account, scoped) {
  $("identity").hidden = !scoped;
  if (!scoped) { $("identity").innerHTML = ""; return; }
  const back = scopeLink("all", "", `${icon("back")}All accounts`, "back-link");
  const title = account
    ? `<h2 id="identity-account" data-login="${escapeHTML(account.login)}">${escapeHTML(accountLabel(account.login))}</h2>${account.copilot_plan ? `<span class="badge">${escapeHTML(planText(account.copilot_plan))}</span>` : ""}`
    : `<h2>${escapeHTML(state.account || state.instance)}</h2>`;
  const reset = account?.quota_reset_date ? ` · Resets ${escapeHTML(dateText(account.quota_reset_date, { month: "short", day: "numeric", year: "numeric" }))}` : "";
  $("identity").innerHTML = `${back}<div class="identity-title">${title}</div>
    <div class="section-title">${icon("github")}<h2>GitHub quota</h2><span class="muted">Reported by GitHub for the current billing cycle${reset}</span></div>
    ${account ? renderQuotas(account) : `<div class="card">${empty("GitHub quota is unavailable for this account.")}</div>`}`;
}

function renderErrors() {
  const unique = [...new Map([...state.dashboardErrors, ...state.eventErrors].filter((e) => !unrelatedTargets.has(e.target)).map((e) => [JSON.stringify([e.target, e.operation, e.message]), e])).values()];
  $("errors").hidden = !unique.length;
  $("errors-summary").textContent = unique.length ? `Some data could not be loaded (${number(unique.length)})` : "";
  $("errors-list").innerHTML = unique.length ? table("Data source errors", [
    textColumn("Source", (e) => e.target), textColumn("Operation", (e) => e.operation), textColumn("Error", (e) => e.message),
  ], unique) : "";
  return unique.length;
}

function updateScopeOptions(accounts, unlinked) {
  $("scope").replaceChildren(new Option("All accounts", ""),
    ...accounts.map((a) => new Option(a.login, `account:${a.login}`)),
    ...unlinked.map((p) => new Option(p.name, `instance:${p.name}`)));
  selectScopeOption();
}

function renderDashboard(data, trend) {
  const accounts = data?.github_accounts ?? [], instances = data?.proxy_instances ?? [];
  if (data?.scope?.account) state.account = data.scope.account;
  // Endpoints that cannot report their GitHub login stay reachable under their own name.
  const unlinked = instances.filter((p) => !p.active_login);
  updateScopeOptions(accounts, unlinked);
  updateAccountLabels(accounts);

  const scoped = Boolean(state.account || state.instance);
  const selected = instances.find((p) => p.name === state.instance);
  const login = (state.account || selected?.active_login || "").toLowerCase();
  const account = login ? accounts.find((a) => a.login.toLowerCase() === login) : undefined;
  const sources = selected ? [selected.name] : account?.instances ?? [];
  // An endpoint that cannot report its login may belong to the selected account, so its errors stay visible.
  const unrelated = instances.filter((p) => !sources.includes(p.name) && (selected || p.active_login));
  unrelatedTargets = new Set(sources.length ? unrelated.map((p) => p.name) : []);
  renderIdentity(account, scoped);
  $("accounts-section").hidden = scoped;
  if (!scoped) renderAccounts(accounts, unlinked);
  const updated = timeText(data?.meta?.snapshot_at_ms);
  $("updated").textContent = updated ? `Updated ${updated}` : "";

  const usage = data?.telemetry, chart = trend?.telemetry ?? usage;
  renderMetrics(usage?.totals);
  $("trend-note").textContent = `Tokens by model family · ${periods[chart?.period ?? state.period]}`;
  renderTrend(chart?.days);
  renderModels(usage?.by_model);

  liveRequests = new Map(instances.map((p) => [p.name, p.totals?.request_count]));
  if (!sources.includes(state.liveInstance)) state.liveInstance = sources[0] ?? null;
  $("supported-models-section").hidden = !sources.length;
  $("events-section").hidden = !sources.length;
  $("events-source").hidden = sources.length < 2;
  $("events-source").replaceChildren(...sources.map((name) => new Option(name, name)));
  $("events-source").value = state.liveInstance ?? "";
  const modelsScope = JSON.stringify([state.account, state.instance]);
  if (modelsScope !== supportedModelsScope) {
    supportedModelsScope = modelsScope;
    state.supportedModelsOpen = true;
    state.supportedModelsQuery = "";
    $("supported-models-filter").value = "";
  }
  if (sources.length) renderSupportedModels(data?.proxy_models);
  else currentSupportedModels = null;
}

function resetEvents(message = "") {
  shownEvents = "";
  $("events").innerHTML = message ? empty(message) : "";
  $("events-note").textContent = "";
  $("page-label").textContent = "";
  $("previous").disabled = true;
  $("next").disabled = true;
}

function eventsNote(total) {
  const counted = liveRequests.get(state.liveInstance), text = `${number(total)} ${total === 1 ? "request" : "requests"}`;
  if (!numeric(counted) || total === counted) return text;
  return `${text} · ${total > counted ? `${number(total - counted)} since the last update` : "older requests are no longer listed"}`;
}

function renderEvents(data) {
  if (!data) { resetEvents("Request events are unavailable."); return; }
  shownEvents = JSON.stringify([state.liveInstance, state.period]);
  state.page = data.page;
  state.totalPages = data.total_pages;
  $("events-note").textContent = eventsNote(data.total);
  $("page-label").textContent = `Page ${number(data.page)} of ${number(Math.max(1, data.total_pages))}`;
  $("previous").disabled = data.page <= 1;
  $("next").disabled = data.page >= data.total_pages;
  $("events").innerHTML = data.items.length ? table("Request events", [
    textColumn("Time", (e) => e.created_at_ms, (e) => `<time title="${escapeHTML(e.created_at_utc)}">${escapeHTML(timeText(e.created_at_ms, { second: "2-digit" }) || "—")}</time>`),
    textColumn("Model", (e) => e.model),
    textColumn("Source", (e) => e.provider_name || e.source || "—"),
    textColumn("Endpoint", (e) => e.endpoint),
    { ...textColumn("Outcome", (e) => e.request_outcome, (e) => requestOutcome(e.request_outcome)), title: "HTTP/body completion. Completed does not certify model success." },
    numberColumn("Duration", (e) => e.duration_ms, duration),
    numberColumn("Tokens", (e) => e.total_tokens, tokens),
    costColumn((e) => e.cost ? [e.cost] : null),
    ...tokenColumns,
  ], data.items) : empty("No request events in this period.");
}

async function request(path, query, signal, method = "GET") {
  const target = (path.endsWith("/events") ? state.liveInstance : state.instance || state.account) || "Dashboard";
  const operation = path.split("/").pop();
  try {
    const url = new URL(path, appBaseURL);
    url.search = query.toString();
    const response = await fetch(url, { method, signal, cache: "no-store", credentials: "omit" });
    let body;
    try { body = await response.json(); } catch {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      return { data: null, errors: [{ target, operation, message: `Invalid JSON response (HTTP ${response.status})` }] };
    }
    if (!body || !Array.isArray(body.errors) || !("data" in body)) return { data: null, errors: [{ target, operation, message: `Invalid response (HTTP ${response.status})` }] };
    if (!response.ok && !body.errors.length) return { data: null, errors: [{ target, operation, message: `Request returned HTTP ${response.status}` }] };
    return body;
  } catch (error) {
    if (signal.aborted) throw error;
    return { data: null, errors: [{ target, operation, message: "Network request failed" }] };
  }
}

async function loadEvents() {
  if (state.liveInstance === null) return;
  eventsController?.abort();
  const controller = new AbortController();
  eventsController = controller;
  const id = refreshID;
  setEventsLoading(true);
  try {
    const result = await request("api/v1/events", new URLSearchParams({ instance: state.liveInstance, period: state.period, page: state.page, page_size: 20 }), controller.signal);
    if (id !== refreshID || controller.signal.aborted) return;
    state.eventErrors = result.errors;
    renderEvents(result.data);
    renderErrors();
    $("announcement").textContent = result.data ? `Events page ${result.data.page} loaded.` : "Events request failed.";
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    if (id === refreshID && !controller.signal.aborted) setEventsLoading(false);
  }
}

function setEventsLoading(loading) {
  $("events").setAttribute("aria-busy", String(loading));
  $("reload-events").setAttribute("aria-disabled", String(loading));
}

function setSyncing(syncing) {
  $("refresh-label").textContent = syncing ? "Refreshing…" : "Refresh";
  $("refresh").setAttribute("aria-disabled", String(syncing));
}

async function refresh(sync = false) {
  dashboardController?.abort();
  eventsController?.abort();
  const controller = new AbortController();
  dashboardController = controller;
  const id = ++refreshID;
  state.page = 1;
  $("content").setAttribute("aria-busy", "true");
  setEventsLoading(true);
  $("previous").disabled = true;
  $("next").disabled = true;
  setSyncing(sync);
  $("announcement").textContent = sync ? "Refreshing usage…" : "Loading usage…";
  const scope = scopeQuery(state.account, state.instance);
  const load = (period) => request("api/v1/dashboard", new URLSearchParams([["period", period], ...scope]), controller.signal);
  try {
    let syncErrors = [];
    if (sync) {
      const syncResult = await request("api/v1/sync", scope, controller.signal, "POST");
      if (id !== refreshID || controller.signal.aborted) return;
      syncErrors = syncResult.errors;
    }
    // A single day has no trend, so Today is charted against the last seven days.
    const [result, trend] = await Promise.all([load(state.period), state.period === "today" ? load("last_7_days") : null]);
    if (id !== refreshID || controller.signal.aborted) return;
    state.dashboardErrors = [...syncErrors, ...result.errors, ...(trend?.errors ?? [])];
    state.eventErrors = [];
    tableViews.clear();
    renderDashboard(result.data, trend?.data);
    const urlAccount = new URLSearchParams(location.search).get("account");
    if (urlAccount && urlAccount !== state.account && urlAccount.toLowerCase() === state.account.toLowerCase()) {
      const url = new URL(location.href);
      url.searchParams.set("account", state.account);
      history.replaceState(null, "", url.href);
    }
    $("announcement").textContent = renderErrors() ? "Usage loaded. Some data could not be loaded." : "Usage loaded.";
    if (state.liveInstance !== null) {
      if (shownEvents !== JSON.stringify([state.liveInstance, state.period])) resetEvents("Loading events…");
      void loadEvents();
    } else {
      resetEvents();
      setEventsLoading(false);
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    if (id === refreshID && !controller.signal.aborted) {
      $("content").setAttribute("aria-busy", "false");
      setSyncing(false);
    }
  }
}

function scopeQuery(account, instance) {
  const query = new URLSearchParams();
  if (account) query.set("account", account);
  if (instance) query.set("instance", instance);
  return query;
}

function filterURL(account, instance, period) {
  const url = new URL(location.href);
  const query = scopeQuery(account, instance);
  if (period !== defaultPeriod) query.set("period", period);
  url.search = query.toString();
  url.hash = "";
  return url.href;
}

function selectScopeOption() {
  const select = $("scope");
  const value = state.account ? `account:${state.account}` : state.instance ? `instance:${state.instance}` : "";
  if (value && ![...select.options].some((option) => option.value === value)) select.add(new Option(state.account || state.instance, value));
  select.value = value;
}

function locationFilters() {
  const query = new URLSearchParams(location.search);
  const period = query.get("period") ?? defaultPeriod;
  const conflict = query.has("account") && query.has("instance");
  const validPeriod = Object.hasOwn(periods, period);
  return {
    account: conflict ? "" : query.get("account") ?? "",
    instance: conflict ? "" : query.get("instance") ?? "",
    period: validPeriod ? period : defaultPeriod,
    normalize: conflict || !validPeriod,
  };
}

function applyFilters({ account, instance, period }) {
  state.account = account;
  state.instance = instance;
  state.period = period;
  selectScopeOption();
  for (const input of $("period").elements) input.checked = input.value === period;
}

function selectFilters(account, instance, period) {
  if (account.toLowerCase() === state.account.toLowerCase() && instance === state.instance && period === state.period) return;
  applyFilters({ account, instance, period });
  history.pushState(null, "", filterURL(account, instance, period));
  void refresh();
}

function readLocation() {
  const filters = locationFilters();
  if (filters.normalize) history.replaceState(null, "", filterURL(filters.account, filters.instance, filters.period));
  return filters;
}

function currentTheme() {
  return document.documentElement.dataset.theme ?? "auto";
}

function nextTheme(theme) {
  return themes[(themes.indexOf(theme) + 1) % themes.length];
}

function labelTheme(theme) {
  $("theme").title = `${themeNames[theme]} theme (click for ${themeNames[nextTheme(theme)]})`;
}

function setTheme(theme) {
  if (theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  labelTheme(theme);
  $("announcement").textContent = `${themeNames[theme]} theme.`;
  try {
    if (theme === "auto") localStorage.removeItem(themeKey);
    else localStorage.setItem(themeKey, theme);
  } catch {
    // Storage can be unavailable; the choice then lasts until the page reloads.
  }
}

$("refresh").addEventListener("click", () => {
  if ($("refresh").getAttribute("aria-disabled") !== "true") void refresh(true);
});
$("scope").addEventListener("change", () => {
  const value = $("scope").value;
  selectFilters(value.startsWith("account:") ? value.slice(8) : "", value.startsWith("instance:") ? value.slice(9) : "", state.period);
});
$("period").addEventListener("change", (event) => selectFilters(state.account, state.instance, event.target.value));
$("supported-models-toggle").addEventListener("click", () => {
  state.supportedModelsOpen = !state.supportedModelsOpen;
  updateSupportedModelsToggle();
});
$("supported-models-filter").addEventListener("input", () => {
  state.supportedModelsQuery = $("supported-models-filter").value;
  renderSupportedModels(currentSupportedModels);
});
labelTheme(currentTheme());
$("theme").addEventListener("click", () => setTheme(nextTheme(currentTheme())));
window.addEventListener("popstate", () => {
  const filters = readLocation();
  if (filters.account.toLowerCase() === state.account.toLowerCase() && filters.instance === state.instance && filters.period === state.period) return;
  applyFilters(filters);
  void refresh();
});
function reloadEvents() {
  state.page = 1;
  void loadEvents();
}
$("events-source").addEventListener("change", () => {
  state.liveInstance = $("events-source").value;
  resetEvents("Loading events…");
  reloadEvents();
});
$("reload-events").addEventListener("click", () => {
  if ($("reload-events").getAttribute("aria-disabled") !== "true") reloadEvents();
});
$("previous").addEventListener("click", () => { if (state.page > 1) { state.page--; void loadEvents(); } });
$("next").addEventListener("click", () => { if (state.page < state.totalPages) { state.page++; void loadEvents(); } });
document.addEventListener("keydown", (event) => {
  if (!["d", "D"].includes(event.key) || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.repeat || event.isComposing) return;
  if (event.target?.isContentEditable || event.target?.closest?.("input:not([type=radio]), textarea, select")) return;
  if (!accountLabels.size) return;
  event.preventDefault();
  state.showAccountNames = !state.showAccountNames;
  if (!$("accounts-section").hidden && tableViews.has("accounts")) redrawTable("accounts");
  const identity = document.getElementById("identity-account");
  if (identity?.dataset?.login) identity.textContent = accountLabel(identity.dataset.login);
  $("announcement").textContent = state.showAccountNames ? "Account display names shown." : "Account logins shown.";
});
$("content").addEventListener("click", (event) => {
  const copy = event.target.closest("button[data-copy-model]");
  if (copy) {
    void copyModel(copy);
    return;
  }
  const button = event.target.closest("button[data-sort]");
  if (button) {
    if (button.disabled) return;
    const id = button.dataset.sort, column = Number(button.dataset.column), sort = sorts[id];
    sort.direction = sort.column === column ? -sort.direction : 1;
    sort.column = column;
    redrawTable(id);
    return;
  }
  // Account rows open like their link, except while text in the row is being selected.
  const direct = event.target.closest("a[data-scope-kind]");
  const link = direct ?? (String(getSelection()) ? null : event.target.closest("tr")?.querySelector("a[data-scope-kind]"));
  if (link && !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    const { scopeKind, scopeValue } = link.dataset;
    selectFilters(scopeKind === "account" ? scopeValue : "", scopeKind === "instance" ? scopeValue : "", state.period);
    $("content").focus({ preventScroll: true });
    scrollTo({ top: 0 });
  }
});
let chartWidth = 0;
new ResizeObserver(([entry]) => {
  const width = Math.round(entry.contentRect.width);
  if (width !== chartWidth) { chartWidth = width; if (chartDays) renderTrend(chartDays); }
}).observe($("trend"));
applyFilters(readLocation());
void refresh();
