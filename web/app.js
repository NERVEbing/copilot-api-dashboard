const $ = (id) => document.getElementById(id);
const appBaseURL = new URL(".", document.baseURI);
const escapeHTML = (value) => String(value ?? "—").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const numeric = (value) => typeof value === "number" && Number.isFinite(value);
const number = (value) => numeric(value) ? value.toLocaleString("en-US", { maximumFractionDigits: 3 }) : "—";
const percent = (value) => value.toLocaleString("en-US", { maximumFractionDigits: 1 });
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
function tokens(value) {
  return numeric(value) ? escapeHTML(compact.format(value)) : "—";
}
const empty = (message = "—") => `<p class="empty">${escapeHTML(message)}</p>`;
const periods = { today: "Today", this_week: "This week", last_7_days: "Last 7 days", this_month: "This month", last_30_days: "Last 30 days", lifetime: "Lifetime" };
const defaultPeriod = "last_30_days";
const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
const themeKey = "copilot-api-dashboard:theme";
const themeNames = { auto: "Auto", light: "Light", dark: "Dark" };
const themes = Object.keys(themeNames);
const state = { account: "", instance: "", liveInstance: null, period: defaultPeriod, page: 1, totalPages: 1, dashboardErrors: [], eventErrors: [], showAccountNames: false, supportedModelsOpen: true, supportedModelsQuery: "" };
let dashboardController;
let eventsController;
let refreshID = 0;
let chartDays = null;
let accountLabels = new Map();
let liveTotals = null;
let shownEvents = "";
let currentSupportedModels = null;
let lastModelInstance = "";
const copyTimers = new WeakMap();
const tableViews = new Map();
const sorts = { accounts: { column: 3, direction: -1 }, instances: { column: 0, direction: 1 }, models: { column: 6, direction: -1 }, days: { column: 0, direction: 1 } };

function cacheHitRate(usage) {
  const counts = [usage?.input_tokens, usage?.cache_read_input_tokens, usage?.cache_creation_input_tokens];
  if (counts.some((value) => !numeric(value) || value < 0)) return null;
  const total = counts.reduce((sum, value) => sum + value, 0);
  return numeric(total) && total > 0 ? usage.cache_read_input_tokens / total * 100 : null;
}

function cacheHitRateText(usage) {
  const rate = cacheHitRate(usage);
  return rate === null ? "—" : `${percent(rate)}%`;
}

function duration(value) {
  if (!numeric(value) || value < 0) return "—";
  return value < 1000 ? `${value.toFixed(0)} ms` : `${(value / 1000).toFixed(2)} s`;
}

function requestOutcome(value) {
  switch (value) {
    case "completed": return "Completed";
    case "cancelled": return '<span class="outcome outcome-cancelled">Cancelled</span>';
    case "error": return '<span class="outcome outcome-error">Error</span>';
    default: return "—";
  }
}

function money(costs) {
  if (!Array.isArray(costs) || costs.length === 0) return "—";
  return costs.map((cost) => {
    if (!numeric(cost.total_cost_nanos)) return "—";
    const amount = cost.total_cost_nanos / 1e9;
    const subcent = amount > 0 && amount < 0.01;
    const display = subcent && amount < 0.000001 ? "<0.000001" : amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: subcent ? 6 : 2 });
    return `<span class="money">${escapeHTML(`${cost.currency} ${display}`)}</span>`;
  }).join("");
}

function headerCell(label, index, sortID, disabled, className = "", attributes = "") {
  const sort = sorts[sortID];
  const active = sort && !disabled && sort.column === index;
  const content = sort ? `<button type="button" class="sort" data-sort="${sortID}" data-column="${index}"${disabled ? ' disabled title="Cost sorting requires a single currency"' : ""}>${escapeHTML(label)} <span aria-hidden="true">${disabled ? "" : active ? sort.direction === 1 ? "↑" : "↓" : "↕"}</span></button>` : escapeHTML(label);
  return `<th scope="col"${attributes}${sort ? ` aria-sort="${active ? sort.direction === 1 ? "ascending" : "descending" : "none"}"` : ""}${className ? ` class="${className}"` : ""}>${content}</th>`;
}

function table(label, headers, rows, sortID, disabledColumn = -1) {
  const cells = headers.map((header, index) => headerCell(header, index, sortID, index === disabledColumn, index && !["Model", "Plan", "Endpoint", "Source", "Outcome", "Target", "Operation", "Error", "Reset Date", "Proxy Instances", "Status", "Active Account"].includes(header) ? "number" : "", header === "Outcome" ? ' title="HTTP/body completion. Completed does not certify model success."' : "")).join("");
  return `<div class="table-scroll"${sortID ? ` data-table="${sortID}"` : ""} tabindex="0" role="region" aria-label="${escapeHTML(`${label} table`)}"><table><caption class="sr-only">${escapeHTML(label)}</caption><thead><tr>${cells}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
}

function sortableTable(id, label, headers, items, getters, renderRow, costColumn) {
  const currencies = costColumn && new Set(items.flatMap((item) => (costColumn.costs(item) ?? []).map((cost) => cost.currency)));
  const disabledColumn = currencies && currencies.size !== 1 ? costColumn.index : -1;
  if (sorts[id].column === disabledColumn) sorts[id] = { column: 0, direction: 1 };
  const view = () => {
    const sort = sorts[id];
    const column = sort.column;
    const missing = (value) => value == null || (typeof value === "number" && Number.isNaN(value));
    const compare = (a, b) => typeof a === "string" ? a.localeCompare(b, "en", { sensitivity: "base" }) : a === b ? 0 : a < b ? -1 : 1;
    const sorted = [...items].sort((a, b) => {
      const av = getters[column](a), bv = getters[column](b);
      if (missing(av) || missing(bv)) return Number(missing(av)) - Number(missing(bv)) || compare(getters[0](a), getters[0](b));
      return compare(av, bv) * sort.direction || compare(getters[0](a), getters[0](b));
    });
    return table(label, headers, sorted.map(renderRow), id, disabledColumn);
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

function costValue(costs) {
  return costs?.length === 1 && numeric(costs[0].total_cost_nanos) ? costs[0].total_cost_nanos : null;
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

function metric(label, value, note = "") {
  return `<article class="metric"><div class="metric-label">${escapeHTML(label)}</div><div class="metric-value">${value}</div>${note ? `<p class="metric-note muted">${note}</p>` : ""}</article>`;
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

function quotaUsage(quota) {
  if (quota?.unlimited === true) return '<span class="unlimited">Unlimited</span>';
  const usedPercent = usedPercentValue(quota);
  if (!numeric(usedPercent)) return "—";
  const rounded = Math.round(usedPercent * 10) / 10;
  const display = `${percent(rounded)}%`;
  const progress = Math.min(100, Math.max(0, rounded));
  const level = usageLevel(rounded);
  return `<span class="quota-usage${level ? ` ${level}` : ""}"><progress value="${progress}" max="100" aria-label="${display} used"></progress><span class="quota-usage-value">${display}</span></span>`;
}

function renderQuotas(account) {
  $("quotas").innerHTML = [["premium_interactions", "Premium interactions"], ["chat", "Chat"], ["completions", "Completions"]].map(([key, label]) => {
    const q = account?.quota_snapshots?.[key];
    if (q?.unlimited === true) {
      return `<article class="quota"><div class="quota-top"><h3>${label}</h3><span class="unlimited">Unlimited</span></div>${numeric(usedValue(q)) ? `<div class="quota-values"><span>${quotaUsed(q)} used</span></div>` : ""}</article>`;
    }
    const usedPercent = usedPercentValue(q);
    const level = numeric(usedPercent) ? usageLevel(usedPercent) : "";
    return `<article class="quota"><div class="quota-top"><h3>${label}</h3><span class="${level || "muted"}">${numeric(usedPercent) ? `${percent(usedPercent)}% used` : "—"}</span></div>
      ${numeric(usedPercent) ? `<progress${level ? ` class="${level}"` : ""} value="${Math.min(100, Math.max(0, usedPercent))}" max="100" aria-label="${label}: ${percent(usedPercent)}% used"></progress>` : empty()}
      <div class="quota-values"><span>${quotaUsed(q)} used / ${quotaTotal(q)}</span><span>${quotaRemaining(q)} remaining</span></div></article>`;
  }).join("");
}

function renderMetrics(totals) {
  const scoped = Boolean(state.account || state.instance);
  $("metrics").classList.toggle("single", scoped);
  const split = [["Input tokens", "In", totals?.input_tokens], ["Output tokens", "Out", totals?.output_tokens],
    ["Cache read", "Cache R", totals?.cache_read_input_tokens], ["Cache creation", "Cache W", totals?.cache_creation_input_tokens]];
  const detail = !scoped && totals ? split.map(([, label, value]) => `${label} ${tokens(value)}`).join(" · ") : "";
  const values = [metric("Total tokens", tokens(totals?.total_tokens), detail), metric("Proxy requests", number(totals?.request_count)),
    metric("Est. API cost", money(totals?.costs), "Estimated from proxy pricing config."), metric("Cache hit rate", cacheHitRateText(totals))];
  if (scoped) values.push(...split.map(([label, , value]) => metric(label, tokens(value))));
  $("metrics").innerHTML = values.join("");
}

function trendTooltip(day) {
  if (day.recorded === false) return `<strong>${escapeHTML(day.date)}</strong><span class="chart-tooltip-empty">No recorded usage</span>`;
  return `<strong>${escapeHTML(day.date)}</strong><dl><div><dt>Total tokens</dt><dd>${tokens(day.totals?.total_tokens)}</dd></div><div><dt>Proxy Requests</dt><dd>${number(day.totals?.request_count)}</dd></div><div><dt>Est. API Cost</dt><dd>${money(day.totals?.costs)}</dd></div></dl>`;
}

function trendIndexAt(position, start, end, count) {
  if (count <= 1 || end <= start) return 0;
  return Math.round((Math.min(end, Math.max(start, position)) - start) / (end - start) * (count - 1));
}

function setupTrendInteraction(days, geometry) {
  const plot = $("trend").querySelector(".chart-plot");
  if (!plot) return;
  const svg = plot.querySelector("svg"), hitArea = plot.querySelector(".chart-hit-area"), guide = plot.querySelector(".chart-guide"), active = plot.querySelector(".chart-active"), tooltip = plot.querySelector(".chart-tooltip");
  const { width, height, left, right, x, y, values } = geometry;
  let selected = -1;

  const hide = (reset = false) => {
    if (reset) selected = -1;
    guide.hidden = true;
    active.hidden = true;
    tooltip.hidden = true;
  };
  const show = (index) => {
    if (index < 0 || index >= days.length) return;
    if (index === selected && !tooltip.hidden) return;
    selected = index;
    const pointX = x(index), pointY = y(values[index]);
    guide.setAttribute("x1", pointX);
    guide.setAttribute("x2", pointX);
    active.setAttribute("cx", pointX);
    active.setAttribute("cy", pointY);
    guide.hidden = false;
    active.hidden = false;
    tooltip.innerHTML = trendTooltip(days[index]);
    tooltip.hidden = false;

    const bounds = svg.getBoundingClientRect(), plotBounds = plot.getBoundingClientRect();
    const scale = Math.min(bounds.width / width, bounds.height / height);
    const offsetX = (bounds.width - width * scale) / 2, offsetY = (bounds.height - height * scale) / 2;
    const tooltipWidth = tooltip.offsetWidth, tooltipHeight = tooltip.offsetHeight;
    const screenX = bounds.left - plotBounds.left + offsetX + pointX * scale;
    const screenY = bounds.top - plotBounds.top + offsetY + pointY * scale;
    const inset = 8, gap = 12;
    const minLeft = inset, maxLeft = Math.max(minLeft, plotBounds.width - tooltipWidth - inset);
    const minTop = inset, maxTop = Math.max(minTop, plotBounds.height - tooltipHeight - inset);
    const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
    let tooltipLeft = clamp(screenX - tooltipWidth / 2, minLeft, maxLeft);
    let tooltipTop;
    const above = screenY - tooltipHeight - gap, below = screenY + gap;
    if (above >= minTop) tooltipTop = above;
    else if (below <= maxTop) tooltipTop = below;
    else {
      const besideLeft = screenX - tooltipWidth - gap, besideRight = screenX + gap;
      if (besideLeft >= minLeft) tooltipLeft = besideLeft;
      else if (besideRight <= maxLeft) tooltipLeft = besideRight;
      tooltipTop = clamp(screenY - tooltipHeight / 2, minTop, maxTop);
    }
    tooltip.style.left = `${tooltipLeft}px`;
    tooltip.style.top = `${tooltipTop}px`;
  };
  const showAtPointer = (event) => {
    const bounds = svg.getBoundingClientRect();
    const scale = Math.min(bounds.width / width, bounds.height / height);
    const offsetX = (bounds.width - width * scale) / 2;
    const position = (event.clientX - bounds.left - offsetX) / scale;
    show(trendIndexAt(position, left, width - right, days.length));
  };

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

function renderTrend(days) {
  chartDays = days;
  $("trend-section").hidden = state.period === "today";
  if (state.period === "today") { $("trend").innerHTML = ""; return; }
  const expanded = $("trend").querySelector(".chart-details")?.open;
  if (!Array.isArray(days)) { $("trend").innerHTML = empty(); return; }
  if (!days.length) { $("trend").innerHTML = empty("No daily usage for this period."); return; }
  const width = Math.max(280, $("trend").clientWidth - 32), height = 200, left = 50, right = 12, top = 12, bottom = 32;
  const values = days.map((day) => numeric(day.totals?.total_tokens) ? day.totals.total_tokens : 0);
  const max = Math.max(1, ...values);
  const x = (i) => days.length === 1 ? (width + left - right) / 2 : left + i * (width - left - right) / (days.length - 1);
  const y = (value) => height - bottom - value / max * (height - top - bottom);
  const points = values.map((value, i) => `${x(i)},${y(value)}`).join(" ");
  const ticks = [0, max / 2, max].map((value) => `<line class="grid" x1="${left}" x2="${width - right}" y1="${y(value)}" y2="${y(value)}"/><text x="${left - 10}" y="${y(value) + 4}" text-anchor="end">${escapeHTML(new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value))}</text>`).join("");
  const labelIndexes = width < 450 ? [0, days.length - 1] : [0, Math.floor((days.length - 1) / 2), days.length - 1];
  const labels = [...new Set(labelIndexes)].map((i) => `<text x="${x(i)}" y="${height - 7}" text-anchor="${days.length === 1 ? "middle" : i === 0 ? "start" : i === days.length - 1 ? "end" : "middle"}">${escapeHTML(days[i].date)}</text>`).join("");
  const padded = days.some((day) => day.recorded === false);
  const dots = days.length <= 31 ? values.map((value, i) => `<circle class="chart-point" cx="${x(i)}" cy="${y(value)}" r="3"/>`).join("") : "";
  $("trend").innerHTML = `<div class="chart"><div class="chart-plot" tabindex="0" role="group" aria-label="Daily total tokens. Use Left and Right Arrow keys to inspect dates."><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Daily total tokens. Daily breakdown is available in the daily values table.">${ticks}<polygon class="area" points="${x(0)},${y(0)} ${points} ${x(days.length - 1)},${y(0)}"/><polyline class="line" points="${points}"/>${dots}<line class="chart-guide" y1="${top}" y2="${height - bottom}" hidden/><circle class="chart-active" r="5" hidden/>${labels}<rect class="chart-hit-area" x="${left}" y="${top}" width="${width - left - right}" height="${height - top - bottom}"/></svg><div id="trend-tooltip" class="chart-tooltip" role="status" aria-atomic="true" hidden></div></div>${padded ? '<p class="chart-note">Dates without recorded usage are shown as zero.</p>' : ""}</div>
    <details class="chart-details"${expanded ? " open" : ""}><summary>Daily values</summary>${sortableTable("days", "Daily values", ["Date", "Tokens", "Proxy Requests", "Est. API Cost"], days,
      [(d) => d.date, (d) => d.totals?.total_tokens, (d) => d.totals?.request_count, (d) => costValue(d.totals?.costs)],
      (day) => `<tr><td>${escapeHTML(day.date)}${day.recorded === false ? ' <span class="not-recorded">Not recorded</span>' : ""}</td><td class="number">${tokens(day.totals?.total_tokens)}</td><td class="number">${number(day.totals?.request_count)}</td><td class="number">${money(day.totals?.costs)}</td></tr>`, { index: 3, costs: (d) => d.totals?.costs })}</details>`;
  setupTrendInteraction(days, { width, height, left, right, x, y, values });
}

function renderModels(models) {
  if (!Array.isArray(models)) { $("models").innerHTML = empty(); return; }
  if (!models.length) { $("models").innerHTML = empty("No model usage for this period."); return; }
  $("models").innerHTML = sortableTable("models", "Model breakdown", ["Model", "Input", "Output", "Cache read", "Cache creation", "Cache hit rate", "Tokens", "Proxy Requests", "Est. API Cost"], models,
    [(m) => m.model, ...["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].map((key) => (m) => m[key]), cacheHitRate, (m) => m.total_tokens, (m) => m.request_count, (m) => costValue(m.costs)],
    (m) => `<tr><td class="text-cell">${escapeHTML(m.model)}</td>${[m.input_tokens, m.output_tokens, m.cache_read_input_tokens, m.cache_creation_input_tokens].map((v) => `<td class="number">${tokens(v)}</td>`).join("")}<td class="number">${cacheHitRateText(m)}</td><td class="number">${tokens(m.total_tokens)}</td><td class="number">${number(m.request_count)}</td><td class="number">${money(m.costs)}</td></tr>`, { index: 8, costs: (m) => m.costs });
}

function updateSupportedModelsToggle() {
  const button = $("supported-models-toggle");
  button.setAttribute("aria-expanded", String(state.supportedModelsOpen));
  button.textContent = state.supportedModelsOpen ? "Hide" : "Show";
  $("supported-models-body").hidden = !state.supportedModelsOpen;
}

function renderSupportedModels(models) {
  currentSupportedModels = Array.isArray(models) ? models : null;
  updateSupportedModelsToggle();
  const count = $("supported-models-count"), toolbar = $("supported-models-toolbar");
  const match = $("supported-models-match"), list = $("supported-models");
  if (!currentSupportedModels) {
    count.textContent = "Unavailable";
    toolbar.hidden = true;
    match.textContent = "";
    list.innerHTML = empty("Proxy models unavailable.");
    return;
  }
  count.textContent = `${number(models.length)} ${models.length === 1 ? "model" : "models"}`;
  if (models.length === 0) {
    toolbar.hidden = true;
    match.textContent = "";
    list.innerHTML = empty("No models reported by this proxy.");
    return;
  }
  toolbar.hidden = false;
  const ownerOf = (m) => (m?.owned_by ?? "").trim();
  const q = state.supportedModelsQuery.trim().toLowerCase();
  const filtered = models.filter((m) => m.id.toLowerCase().includes(q) || ownerOf(m).toLowerCase().includes(q));
  match.textContent = q ? `Showing ${number(filtered.length)} of ${number(models.length)}` : "";
  if (filtered.length === 0) {
    list.innerHTML = empty("No models match the current filter.");
    return;
  }
  const grid = (items) => `<div class="model-grid">${items.map((m) => {
    const id = escapeHTML(m.id);
    return `<div class="model-card"><code>${id}</code><button type="button" class="copy-model" data-copy-model="${id}" aria-label="Copy ${id}">Copy</button></div>`;
  }).join("")}</div>`;
  const allOwners = new Set(models.map(ownerOf));
  if (allOwners.size < 2) {
    list.innerHTML = grid(filtered);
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
  list.innerHTML = owners.map((owner) => `<div class="model-group"><h3 class="model-group-title">${escapeHTML(owner || "Other")}</h3>${grid(groups.get(owner))}</div>`).join("");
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
  button.textContent = ok ? "Copied" : "Failed";
  $("announcement").textContent = ok ? `Copied ${id}.` : `Could not copy ${id}.`;
  copyTimers.set(button, setTimeout(() => {
    if (button.isConnected) button.textContent = "Copy";
    copyTimers.delete(button);
  }, 1500));
}

function scopeLink(kind, value, label, pill = false) {
  const url = filterURL(kind === "account" ? value : "", kind === "instance" ? value : "", state.period);
  return `<a class="${pill ? "instance-pill" : "scope-link"}" href="${escapeHTML(url)}" data-scope-kind="${kind}" data-scope-value="${escapeHTML(value)}">${escapeHTML(label)}</a>`;
}

function instancePills(names) {
  return names?.length ? `<span class="instance-pills">${names.map((name) => scopeLink("instance", name, name, true)).join("")}</span>` : "—";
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

function renderAccounts(accounts) {
  if (!accounts.length) {
    $("accounts").innerHTML = empty(state.dashboardErrors.length ? "GitHub quotas unavailable." : "No GitHub accounts found. Configure endpoints or connect Copilot API containers to the dashboard network.");
    return;
  }
  const premium = (a) => a.quota_snapshots?.premium_interactions;
  $("accounts").innerHTML = sortableTable("accounts", "GitHub Accounts", ["Account", "Plan", "Premium Usage", "Premium Used", "Premium Remaining", "Premium Total", "Reset Date", "Proxy Instances"], accounts,
    [(a) => accountLabel(a.login), (a) => a.copilot_plan, (a) => usedPercentValue(premium(a)), (a) => usedValue(premium(a)), (a) => remainingValue(premium(a)), (a) => validMeteredQuota(premium(a)) ? premium(a).entitlement : null, (a) => a.quota_reset_date, (a) => a.instances?.join(" ")],
    (a) => `<tr><td class="text-cell">${scopeLink("account", a.login, accountLabel(a.login))}</td><td>${escapeHTML(a.copilot_plan)}</td><td class="number">${quotaUsage(premium(a))}</td><td class="number">${quotaUsed(premium(a))}</td><td class="number">${quotaRemaining(premium(a))}</td><td class="number">${quotaTotal(premium(a))}</td><td>${escapeHTML(a.quota_reset_date)}</td><td>${instancePills(a.instances)}</td></tr>`);
}

function renderInstances(instances) {
  if (!instances.length) {
    $("instances").innerHTML = empty("No proxy instances discovered.");
    return;
  }
  $("instances").innerHTML = sortableTable("instances", "Proxy Instances", ["Instance", "Status", "Active Account", "Tokens", "Proxy Requests", "Cache Hit Rate", "Est. API Cost"], instances,
    [(p) => p.name, (p) => Number(p.reachable), (p) => accountLabel(p.active_login), (p) => p.totals?.total_tokens, (p) => p.totals?.request_count, (p) => cacheHitRate(p.totals), (p) => costValue(p.totals?.costs)],
    (p) => {
      const account = p.active_login ? scopeLink("account", p.active_login, accountLabel(p.active_login)) : "—";
      return `<tr><td class="text-cell">${scopeLink("instance", p.name, p.name)}</td><td><span class="badge${p.reachable ? "" : " unavailable"}">${p.reachable ? "Available" : "Unavailable"}</span></td><td class="text-cell">${account}</td><td class="number">${tokens(p.totals?.total_tokens)}</td><td class="number">${number(p.totals?.request_count)}</td><td class="number">${cacheHitRateText(p.totals)}</td><td class="number">${money(p.totals?.costs)}</td></tr>`;
    }, { index: 6, costs: (p) => p.totals?.costs });
}

function renderErrors() {
  const unique = new Map([...state.dashboardErrors, ...state.eventErrors].map((e) => [JSON.stringify([e.target, e.operation, e.message]), e]));
  $("errors-section").hidden = unique.size === 0;
  $("errors-alert").hidden = unique.size === 0;
  $("errors-alert").innerHTML = unique.size ? `<span>${number(unique.size)} data source ${unique.size === 1 ? "error" : "errors"}.</span> <a href="#errors-section">View details</a>` : "";
  $("errors").innerHTML = unique.size ? table("Data source errors", ["Target", "Operation", "Error"], [...unique.values()].map((e) => `<tr><td>${escapeHTML(e.target)}</td><td>${escapeHTML(e.operation)}</td><td>${escapeHTML(e.message)}</td></tr>`)) : "";
}

function updateScopeOptions(accounts, instances) {
  const options = [new Option("All", "")];
  for (const [kind, label, names] of [
    ["account", "GitHub Accounts", accounts.map((a) => a.login)],
    ["instance", "Proxy Instances", instances.map((p) => p.name)],
  ]) {
    const group = document.createElement("optgroup");
    group.label = label;
    for (const name of names) group.append(new Option(name, `${kind}:${name}`));
    options.push(group);
  }
  $("scope").replaceChildren(...options);
  selectScopeOption();
}

function clockText(timestamp) {
  if (!numeric(timestamp)) return "";
  return new Date(timestamp).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
}

function intervalText(ms) {
  for (const [unit, size] of [["h", 3_600_000], ["m", 60_000], ["s", 1000]]) {
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${ms}ms`;
}

function renderMeta(meta) {
  const time = clockText(meta?.snapshot_at_ms);
  $("snapshot-status").textContent = meta ? [
    time ? `Snapshot ${time}` : "Snapshot unavailable",
    numeric(meta.sync_interval_ms) ? `Auto-sync ${intervalText(meta.sync_interval_ms)}` : "Auto-sync off",
  ].join(" · ") : "";
  $("telemetry-source").hidden = !meta;
  $("telemetry-source").textContent = meta?.telemetry_source === "dashboard_sqlite" ? "Dashboard SQLite Archive" : "Proxy Local DB";
  $("telemetry-timezone").hidden = !meta?.timezone;
  $("telemetry-timezone").textContent = meta?.timezone ? `TZ ${meta.timezone}` : "";
}

function renderDashboard(data) {
  const accounts = data?.github_accounts ?? [], instances = data?.proxy_instances ?? [];
  const scope = data?.scope;
  if (scope?.account) state.account = scope.account;
  updateScopeOptions(accounts, instances);
  updateAccountLabels(accounts);

  const scoped = Boolean(state.account || state.instance);
  const selected = instances.find((p) => p.name === state.instance);
  const login = state.account || selected?.active_login;
  const account = login && accounts.find((a) => a.login.toLowerCase() === login.toLowerCase());
  $("identity").hidden = !scoped;
  $("quotas").hidden = !account;
  $("accounts-section").hidden = scoped;
  $("identity").innerHTML = account
    ? `<h3 id="identity-account" data-login="${escapeHTML(account.login)}">${escapeHTML(accountLabel(account.login))}</h3><span class="muted">Plan ${escapeHTML(account.copilot_plan)} · Quota resets ${escapeHTML(account.quota_reset_date)}</span>${instancePills(account.instances)}`
    : scoped ? empty("GitHub quotas unavailable for this selection.") : "";
  if (account) renderQuotas(account);
  else $("quotas").innerHTML = "";
  if (!scoped) renderAccounts(accounts);

  const bound = new Set(account?.instances ?? []);
  $("instances-section").hidden = scoped && !(state.account && bound.size > 1);
  if (!$("instances-section").hidden) renderInstances(scoped ? instances.filter((p) => bound.has(p.name)) : instances);
  renderMeta(data?.meta);
  renderMetrics(data?.telemetry?.totals);
  renderTrend(data?.telemetry?.days);
  renderModels(data?.telemetry?.by_model);

  state.liveInstance = scope?.live_instance ?? null;
  const live = state.liveInstance !== null;
  const choose = !live && Boolean(state.account) && bound.size > 1;
  liveTotals = live ? instances.find((p) => p.name === state.liveInstance)?.totals ?? null : null;
  $("live-section").hidden = !live && !choose;
  $("live-instance").hidden = !live;
  $("live-instance").textContent = state.liveInstance ?? "";
  $("live-selector").hidden = !choose;
  $("live-selector").innerHTML = choose ? `<p>Select an instance to view its models and request events.</p>${instancePills(account.instances)}` : "";
  $("supported-models-section").hidden = !live;
  $("events-section").hidden = !live;
  $("events-period").textContent = `Period: ${periods[state.period]}`;
  if (state.liveInstance !== lastModelInstance) {
    lastModelInstance = state.liveInstance;
    state.supportedModelsOpen = true;
    state.supportedModelsQuery = "";
    $("supported-models-filter").value = "";
  }
  if (live) renderSupportedModels(data?.proxy_models);
  else currentSupportedModels = null;
}

function resetEvents(message) {
  shownEvents = "";
  $("events").innerHTML = empty(message);
  $("events-count").textContent = "";
  $("events-fetched").textContent = "";
  $("events-mismatch").textContent = "";
  $("events-mismatch").hidden = true;
  $("page-label").textContent = "";
  $("previous").disabled = true;
  $("next").disabled = true;
}

function renderEvents(data, meta) {
  if (!data) { resetEvents("Request events unavailable."); return; }
  shownEvents = JSON.stringify([state.liveInstance, state.period]);
  state.page = data.page;
  state.totalPages = data.total_pages;
  $("events-count").textContent = `${number(data.total)} requests${timeZone ? ` · Times in ${timeZone}` : ""}`;
  const fetched = clockText(meta?.fetched_at_ms);
  $("events-fetched").textContent = fetched ? `Fetched ${fetched}` : "";
  const expected = liveTotals?.request_count;
  const mismatch = numeric(expected) && data.total !== expected;
  $("events-mismatch").hidden = !mismatch;
  $("events-mismatch").textContent = mismatch
    ? `Live logs contain ${number(data.total)} requests. Telemetry shows ${number(expected)}. ${data.total > expected
      ? "The snapshot may lag behind live logs. Click Refresh to update telemetry."
      : "The proxy may have pruned earlier events from its live logs."}`
    : "";
  $("page-label").textContent = `Page ${number(data.page)} of ${number(Math.max(1, data.total_pages))}`;
  $("previous").disabled = data.page <= 1;
  $("next").disabled = data.page >= data.total_pages;
  $("events").innerHTML = data.items.length ? table("Request Events", ["Time", "Model", "Source", "Endpoint", "Input", "Output", "Cache read", "Cache creation", "Duration", "Tokens", "Est. API Cost", "Outcome"], data.items.map((e) => {
    const date = new Date(e.created_at_ms);
    const time = Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("en-US");
    return `<tr><td title="${escapeHTML(e.created_at_utc)}">${escapeHTML(time)}</td><td class="text-cell">${escapeHTML(e.model)}</td><td>${escapeHTML(e.provider_name || e.source || "—")}</td><td>${escapeHTML(e.endpoint)}</td>${[e.input_tokens, e.output_tokens, e.cache_read_input_tokens, e.cache_creation_input_tokens].map((v) => `<td class="number">${tokens(v)}</td>`).join("")}<td class="number">${duration(e.duration_ms)}</td><td class="number">${tokens(e.total_tokens)}</td><td class="number">${money(e.cost ? [e.cost] : null)}</td><td>${requestOutcome(e.request_outcome)}</td></tr>`;
  })) : empty("No request events for this period.");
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
    renderEvents(result.data, result.meta);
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
  $("refresh").textContent = syncing ? "Syncing…" : "Refresh";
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
  $("announcement").textContent = sync ? "Syncing usage…" : "Loading usage…";
  const query = new URLSearchParams({ period: state.period });
  if (state.account) query.set("account", state.account);
  if (state.instance) query.set("instance", state.instance);
  try {
    let syncErrors = [];
    if (sync) {
      const syncQuery = scopeQuery(state.account, state.instance);
      const syncResult = await request("api/v1/sync", syncQuery, controller.signal, "POST");
      if (id !== refreshID || controller.signal.aborted) return;
      syncErrors = syncResult.errors;
    }
    const result = await request("api/v1/dashboard", query, controller.signal);
    if (id !== refreshID || controller.signal.aborted) return;
    state.dashboardErrors = [...syncErrors, ...result.errors];
    state.eventErrors = [];
    tableViews.clear();
    renderDashboard(result.data);
    const urlAccount = new URLSearchParams(location.search).get("account");
    if (urlAccount && urlAccount !== state.account && urlAccount.toLowerCase() === state.account.toLowerCase()) {
      const url = new URL(location.href);
      url.searchParams.set("account", state.account);
      history.replaceState(null, "", url.href);
    }
    renderErrors();
    $("announcement").textContent = state.dashboardErrors.length ? "Usage loaded with data source errors listed below." : "Usage loaded.";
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
  $("period").value = period;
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

$("controls").addEventListener("submit", (event) => {
  event.preventDefault();
  if ($("refresh").getAttribute("aria-disabled") !== "true") void refresh(true);
});
$("scope").addEventListener("change", () => {
  const value = $("scope").value;
  selectFilters(value.startsWith("account:") ? value.slice(8) : "", value.startsWith("instance:") ? value.slice(9) : "", state.period);
});
$("period").addEventListener("change", () => selectFilters(state.account, state.instance, $("period").value));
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
$("reload-events").addEventListener("click", () => {
  if ($("reload-events").getAttribute("aria-disabled") !== "true") {
    state.page = 1;
    void loadEvents();
  }
});
$("previous").addEventListener("click", () => { if (state.page > 1) { state.page--; void loadEvents(); } });
$("next").addEventListener("click", () => { if (state.page < state.totalPages) { state.page++; void loadEvents(); } });
document.addEventListener("keydown", (event) => {
  if (!["d", "D"].includes(event.key) || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.repeat || event.isComposing) return;
  if (event.target?.isContentEditable || event.target?.closest?.("input, textarea, select")) return;
  if (!accountLabels.size) return;
  event.preventDefault();
  state.showAccountNames = !state.showAccountNames;
  for (const id of ["accounts", "instances"]) {
    if (!$(`${id}-section`).hidden && tableViews.has(id)) redrawTable(id);
  }
  const identity = document.getElementById("identity-account");
  if (identity?.dataset?.login) identity.textContent = accountLabel(identity.dataset.login);
  $("announcement").textContent = state.showAccountNames ? "Account display names shown." : "Account logins shown.";
});
$("content").addEventListener("click", (event) => {
  const link = event.target.closest("a[data-scope-kind]");
  if (link && !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    const { scopeKind, scopeValue } = link.dataset;
    selectFilters(scopeKind === "account" ? scopeValue : "", scopeKind === "instance" ? scopeValue : "", state.period);
    $("scope").focus({ preventScroll: true });
    return;
  }
  const copy = event.target.closest("button[data-copy-model]");
  if (copy) {
    void copyModel(copy);
    return;
  }
  const button = event.target.closest("button[data-sort]");
  if (!button || button.disabled) return;
  const id = button.dataset.sort, column = Number(button.dataset.column), sort = sorts[id];
  sort.direction = sort.column === column ? -sort.direction : 1;
  sort.column = column;
  redrawTable(id);
});
let chartWidth = 0;
new ResizeObserver(([entry]) => {
  const width = Math.round(entry.contentRect.width);
  if (width !== chartWidth) { chartWidth = width; if (chartDays) renderTrend(chartDays); }
}).observe($("trend"));
applyFilters(readLocation());
void refresh();
