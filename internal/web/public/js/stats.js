var currentPeriod = 'weekly';
var _volumeChart = null;
var _selectedVolumeExercise = null;

// Chart theming lives in common.js (pumpThemeCharts, also run on
// DOMContentLoaded). Apply it now too: a deep-linked tab builds its chart
// while the page is still parsing, before that event fires.
if (typeof pumpThemeCharts === 'function') pumpThemeCharts();

// fd formats a "YYYY-MM-DD" for display ("Nov 24", or "Nov 24, 2025" outside
// the current year) via common.js fmtDate — no ISO dates in the UI.
function fd(ymd) {
    if (typeof fmtDate === 'function') return fmtDate(ymd);
    if (!ymd) return '';
    const d = parseDateStr(ymd);
    const opts = { month: 'short', day: 'numeric' };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
    return d.toLocaleDateString(undefined, opts);
}

// ─── Real-date x axis ─────────────────────────────────────────────────────────
// A category axis spaces every logged day evenly, so a three-month layoff drew
// as wide as one rest day. These charts use a linear axis of whole days since
// the first point instead (no date adapter needed). Dates are parsed as local
// midnight and the difference rounded, so a DST shift can't move a point.

function dayOffset(ymd, baseYmd) {
    return Math.round((parseDateStr(ymd) - parseDateStr(baseYmd)) / 86400000);
}

function ymdPlusDays(baseYmd, n) {
    const b = parseDateStr(baseYmd);
    return localDateStr(new Date(b.getFullYear(), b.getMonth(), b.getDate() + n));
}

// Linear x-scale options for sorted YYYY-MM-DD `dates`. `pad` (in days) keeps
// end bars or points off the plot edge. Ticks are the first and last day plus
// calendar-ish steps between (day, week, fortnight, month, quarter...), each
// labelled with fd(); autoSkipPadding stops wide "Aug 27, 2024" labels touching.
function dateAxis(dates, pad) {
    const base = dates[0];
    const span = dates.length ? dayOffset(dates[dates.length - 1], base) : 0;
    const p = pad || 0;
    const step = span <= 7 ? 1 : ([1, 2, 7, 14, 30, 61, 91, 182, 365, 730].find(n => span / n <= 5) || Math.ceil(span / 5));
    const vals = [];
    for (let v = 0; v <= span; v += step) vals.push(v);
    // Close on the last day, dropping an interior tick that would crowd it.
    if (vals[vals.length - 1] !== span) {
        if (span - vals[vals.length - 1] < step / 2 && vals.length > 1) vals.pop();
        vals.push(span);
    }
    return {
        type: 'linear',
        min: span === 0 ? -1 : -p,
        max: span === 0 ? 1 : span + p,
        grid: { display: false },
        afterBuildTicks(scale) { scale.ticks = vals.map(v => ({ value: v })); },
        // A week or less labels every day (tilted when they don't fit).
        ticks: {
            autoSkip: span > 7,
            autoSkipPadding: 16,
            maxRotation: span > 7 ? 0 : 50,
            callback(v) { return fd(ymdPlusDays(base, v)); },
        },
    };
}

// Bar width for a real-date axis: ~65% of a day's width (the y axis and its
// title take ~90px of the canvas), clamped so a long range still shows
// visible bars and a short one doesn't draw slabs; consecutive days keep a gap.
// dayBarsPlugin sizes a date-axis bar chart's bars from the real plot width
// once it's laid out (the canvas can be measured while its tab is hidden),
// and again on resize.
function dayBarsPlugin(dates, pad) {
    const span = dates.length ? dayOffset(dates[dates.length - 1], dates[0]) : 0;
    return {
        id: 'dayBars',
        afterLayout(chart) {
            const w = chart.chartArea ? chart.chartArea.right - chart.chartArea.left : 0;
            if (!w) return;
            const t = Math.max(3, Math.min(28, Math.floor(w / (span + 2 * (pad || 0) || 2) * 0.65)));
            let changed = false;
            chart.data.datasets.forEach(ds => { if (ds.barThickness !== t) { ds.barThickness = t; changed = true; } });
            if (changed) chart.update('none');
        },
    };
}

function dayBarThickness(canvas, dates, pad) {
    const span = dates.length ? dayOffset(dates[dates.length - 1], dates[0]) : 0;
    const plotPx = Math.max(100, (canvas.clientWidth || canvas.parentElement.clientWidth || 600) - 90);
    const perDay = plotPx / (span + 2 * (pad || 0) || 2);
    return Math.max(3, Math.min(28, Math.floor(perDay * 0.65)));
}

// Segment style for a line on a real-date axis: a stretch with no session for
// longer than `days` is drawn dotted, so a layoff reads as missing data, not as
// a steady climb or fall.
function gapDash(days, dash) {
    return c => (c.p1.parsed.x - c.p0.parsed.x > days ? [2, 5] : dash);
}

// Rolling windows ending today, counted inclusive of today: "last 7 days" is
// today plus the six before it, the same window as the workout page's 7-day
// strip and the Health page. One table so every tab agrees on the bounds.
var PERIOD_DAYS = { weekly: 7, monthly: 30, annual: 365 };
var PERIOD_PHRASE = { weekly: 'the last 7 days', monthly: 'the last 30 days', ytd: 'this year so far', annual: 'the last 365 days', alltime: 'all time' };
var PERIOD_ORDER = ['weekly', 'monthly', 'ytd', 'annual', 'alltime'];

// periodDays is a range's length in days, today included: Year to date runs
// from Jan 1. (0 for All time.)
function periodDays(period) {
    if (period === 'ytd') {
        const t = new Date();
        return Math.round((new Date(t.getFullYear(), t.getMonth(), t.getDate()) - new Date(t.getFullYear(), 0, 1)) / 86400000) + 1;
    }
    return PERIOD_DAYS[period] || 0;
}

// widerPeriods lists the ranges longer than `period`, shortest first (Year
// to date is shorter than 30 days in January).
function widerPeriods(period) {
    const n = periodDays(period);
    return PERIOD_ORDER.filter(p => p === 'alltime' ? period !== 'alltime' : periodDays(p) > n)
        .sort((a, b) => (periodDays(a) || Infinity) - (periodDays(b) || Infinity));
}

// namesByRecency returns exercise names sorted most-recently-trained first.
function namesByRecency(sets, keep) {
    const last = {};
    sets.forEach(s => {
        if (keep && !keep(s)) return;
        if (!last[s.Name] || s.Date > last[s.Name]) last[s.Name] = s.Date;
    });
    return Object.keys(last).sort((a, b) => last[b].localeCompare(last[a]) || a.localeCompare(b));
}

// fillExerciseSelect populates a native <select> (type-ahead searchable, a
// standard control on every platform) with a "Recent" group — the five most
// recently trained — followed by every exercise grouped by muscle group.
// `names` must already be ordered most recent first.
function fillExerciseSelect(sel, names, exMap, selected) {
    sel.innerHTML = '';
    const mk = name => {
        const o = document.createElement('option');
        o.value = name; o.textContent = name;
        if (name === selected) o.selected = true;
        return o;
    };
    if (names.length > 8) {
        const recent = document.createElement('optgroup');
        recent.label = 'Recently trained';
        names.slice(0, 5).forEach(n => recent.appendChild(mk(n)));
        sel.appendChild(recent);
        const byGroup = {};
        names.slice(5).forEach(n => {
            const g = ((exMap[n] || {}).Group) || 'Other';
            (byGroup[g] = byGroup[g] || []).push(n);
        });
        Object.keys(byGroup).sort().forEach(g => {
            const og = document.createElement('optgroup');
            og.label = g;
            byGroup[g].sort().forEach(n => og.appendChild(mk(n)));
            sel.appendChild(og);
        });
    } else {
        names.forEach(n => sel.appendChild(mk(n)));
    }
    // Exercise colour as a left accent on the control — the same per-exercise
    // colour the charts use, so the picker and the plot read as one.
    const ex = exMap[sel.value] || {};
    sel.style.setProperty('--ex-color', ex.Color || 'var(--bs-border-color)');
}

function exerciseMap(exercises) {
    const m = {};
    (exercises || []).forEach(ex => { m[ex.Name] = ex; });
    return m;
}

// Taller charts on a phone: the default 2:1 leaves ~180px of plot at 390px.
function chartAspect() {
    return window.matchMedia('(max-width: 575.98px)').matches ? 1.25 : 2;
}

function showEl(id, on) {
    const el = document.getElementById(id);
    if (el) el.hidden = !on;
}

// ─── Period helpers ───────────────────────────────────────────────────────────

function getPeriodDates(period) {
    const end = new Date();
    const start = new Date(end);
    // -(n - 1): the window includes today. (It was -n, which made "Week" 8 days.)
    if (periodDays(period))        start.setDate(end.getDate() - (periodDays(period) - 1));
    else if (period === 'alltime') start.setFullYear(2000); // effectively all data
    return { start, end };
}

function filterByPeriod(sets, period) {
    if (period === 'alltime') return sets ? sets.slice() : [];
    const { start, end } = getPeriodDates(period);
    // Compare date strings, not Date objects. s.Date is "YYYY-MM-DD"; new
    // Date(s.Date) parses it as UTC midnight, so in a western timezone the
    // window's boundary day shifts to the previous local day and its sets
    // silently drop out of every strength stat. localDateStr keeps both ends in
    // local wall-clock — the same fix parseDateStr applies elsewhere.
    const startStr = localDateStr(start), endStr = localDateStr(end);
    return sets.filter(s => s.Date >= startStr && s.Date <= endStr);
}

// ─── Global period selector ───────────────────────────────────────────────────

function setGlobalPeriod(period) {
    currentPeriod = period;

    // Update button active states
    document.querySelectorAll('#global-period-btns button').forEach(btn => {
        const on = btn.dataset.period === period;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const periodSel = document.getElementById('period-select');
    if (periodSel && periodSel.value !== period) periodSel.value = period;

    // Update period range labels (Summary panel + the time-range row)
    let rangeText = 'All time';
    if (period !== 'alltime') {
        const { start, end } = getPeriodDates(period);
        rangeText = `${fd(localDateStr(start))} \u2013 ${fd(localDateStr(end))}`;
    }
    ['period-range', 'period-range-global'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = rangeText;
    });

    // Render once the sets this view needs are loaded (fetching if not).
    refreshStatsView();
}

// ─── Set history: inline window + on-demand fetch ────────────────────────────
// /stats/ inlines only the last STATS_INLINE_DAYS days of sets (enough for the
// default Last 7 days view), so page weight doesn't grow with history. A wider
// period fetches /api/sets?since=<its first day>; All time and the tabs that
// read full history (Records, Recovery, Consistency streaks, the Overload
// fallback) fetch everything once. window.currentSets always holds a complete,
// date-sorted copy of every confirmed set from _setsFrom onward ('' = all), so
// the render functions below are unchanged. Until a view's range is loaded its
// pane is hidden behind a loading line: a partial range would show wrong totals.

var STATS_INLINE_DAYS = 8;      // mirrors statsInlineDays in stats.go
var _setsFrom = null;           // first date currentSets is complete from; '' = all
var _setsFetch = null;          // in-flight fetch: { from, promise }
var _setsEventBuffer = [];      // live events seen while a fetch is in flight
var FULL_HISTORY_PANES = ['tab-prs', 'tab-recovery', 'tab-consistency', 'tab-overload'];

// The store's canonical order: date, then position within the day, then id.
// Weight Moved stacks "Set 1, Set 2, ..." in this order, so it must be the
// order the sets were performed, whichever source (inline, ?since=, full,
// live event) they came from.
function sortSets(sets) {
    return sets.slice().sort((a, b) => (a.Date < b.Date ? -1 : a.Date > b.Date ? 1
        : (a.Position || 0) - (b.Position || 0) || a.ID - b.ID));
}

function initSetHistory() {
    window.currentSets = sortSets(window.currentSets || []);
    _setsFrom = ymdPlusDays(window._serverDate || todayStr(), -STATS_INLINE_DAYS);
    subscribeSetEvents({ add: onSetEvent, update: onSetEvent, delete: onSetEvent, bulk: onSetEvent });
}

// Does currentSets hold everything from `from` ('' = all history) onward?
function setsCover(from) {
    return _setsFrom === '' || (from !== '' && _setsFrom <= from);
}

function setsNeededFor(period, paneId) {
    if (period === 'alltime' || FULL_HISTORY_PANES.indexOf(paneId) >= 0) return '';
    return localDateStr(getPeriodDates(period).start);
}

function activePaneId() {
    const p = document.querySelector('.tab-content > .tab-pane.active');
    return p ? p.id : 'tab-overview';
}

// Fetch sets from `from` ('' = all) unless a fetch already in flight covers
// it. Pending sets are dropped exactly as statsHandler drops them inline. A
// response never narrows what's held, and live events that arrived while it
// was in flight are replayed on top so none are lost.
function fetchSets(from) {
    if (_setsFetch && (_setsFetch.from === '' || (from !== '' && _setsFetch.from <= from))) {
        return _setsFetch.promise;
    }
    const url = from === '' ? '/api/sets' : '/api/sets?since=' + encodeURIComponent(from);
    const promise = fetch(url, { credentials: 'same-origin' })
        .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(rows => {
            if (setsCover(from)) return;
            window.currentSets = sortSets((rows || []).filter(s => !s.Pending));
            _setsFrom = from;
            _setsEventBuffer.forEach(ev => (ev && ev.type === 'bulk' ? onSetEvent(ev) : applySetEvent(ev)));
        })
        .finally(() => {
            if (_setsFetch && _setsFetch.promise === promise) { _setsFetch = null; _setsEventBuffer = []; }
        });
    _setsFetch = { from, promise };
    return promise;
}

// Loading line in place of the active pane's numbers; on failure it says so
// and offers a retry rather than showing a partial range.
function setSetsLoading(on, failed) {
    const tc = document.querySelector('.tab-content');
    const msg = document.getElementById('sets-loading');
    if (tc) {
        tc.classList.toggle('is-loading-sets', on || !!failed);
        tc.setAttribute('aria-busy', on ? 'true' : 'false');
    }
    if (!msg) return;
    msg.hidden = !(on || failed);
    msg.querySelector('.sets-loading-text').textContent = failed
        ? 'Couldn\u2019t load your training history.'
        : 'Loading training history\u2026';
    msg.querySelector('button').hidden = !failed;
}

// Render the current period and the visible tab, fetching their range first
// when it isn't loaded. Tabs that don't read sets render straight away.
function refreshStatsView() {
    const pane = activePaneId();
    const need = setsNeededFor(currentPeriod, pane);
    const paneUsesSets = !!document.querySelector('#' + pane + '.uses-sets');
    if (setsCover(need)) {
        setSetsLoading(false);
        renderCurrentView();
        return;
    }
    if (paneUsesSets) setSetsLoading(true);
    else { setSetsLoading(false); renderPane(pane); }
    fetchSets(need).then(refreshStatsView, () => setSetsLoading(false, true));
}

function renderCurrentView() {
    // Overview always (it's the default tab and cheap), then the visible tab.
    const sets = filterByPeriod(window.currentSets, currentPeriod);
    updateSummaryDisplay(sets);
    updateExerciseDistribution(sets, window.exercises);
    const pane = activePaneId();
    if (pane !== 'tab-overview') renderPane(pane);
}

function renderPane(pane) {
    const all = window.currentSets, exs = window.exercises, period = currentPeriod;
    switch (pane) {
    case 'tab-activity':    renderVolumeExerciseButtons(all, exs, period); break;
    case 'tab-weight':      renderBodyWeightTab(period); break;
    case 'tab-prs':         updatePRsTab(all, exs, period); break;
    case 'tab-overload':    refreshOverloadTab(all, exs, period); break;
    case 'tab-balance':     updateBalanceTab(all, exs, period); break;
    case 'tab-consistency': updateConsistencyTab(all, period); break;
    case 'tab-recovery':    updateRecoveryTab(all, exs, period); break;
    case 'tab-grip':        updateGripTab(window._measurements); break;
    default: {
        // Wearable tabs (Health Connect): render fns live in health-charts.js.
        const fn = { 'tab-steps': 'renderStepsTab', 'tab-hr': 'renderHRTab',
                     'tab-sleep': 'renderSleepTab', 'tab-cardio': 'renderCardioTab' }[pane];
        if (fn && typeof window[fn] === 'function') window[fn](period);
    }
    }
}

// ─── Live set events ─────────────────────────────────────────────────────────
// A set logged, edited, confirmed or deleted elsewhere updates whatever range
// is held, then the view re-renders (debounced). Only dates inside the held
// range are kept, so the "complete from _setsFrom" guarantee still holds.

var _setEventTimer = null;

function setsHoldDate(date) {
    return _setsFrom === '' || (!!date && date >= _setsFrom);
}

function applySetEvent(ev) {
    if (!ev) return;
    if (ev.type === 'bulk') return; // handled by refetching the day (onSetEvent)
    const id = ev.id || (ev.set && ev.set.ID);
    let sets = window.currentSets.filter(s => s.ID !== id);
    const s = ev.set;
    if (ev.type !== 'delete' && s && !s.Pending && setsHoldDate(s.Date)) sets.push(s);
    window.currentSets = sortSets(sets);
}

function onSetEvent(ev) {
    if (_setsFetch) _setsEventBuffer.push(ev);
    if (ev && ev.type === 'bulk') {
        // The day was replaced wholesale: refetch just that day.
        if (!setsHoldDate(ev.date)) return;
        fetch('/api/sets?date=' + encodeURIComponent(ev.date), { credentials: 'same-origin' })
            .then(r => (r.ok ? r.json() : Promise.reject(r.status)))
            .then(rows => {
                const others = window.currentSets.filter(x => x.Date !== ev.date);
                window.currentSets = sortSets(others.concat((rows || []).filter(x => !x.Pending)));
                scheduleSetRerender();
            })
            .catch(() => {});
        return;
    }
    applySetEvent(ev);
    scheduleSetRerender();
}

function scheduleSetRerender() {
    clearTimeout(_setEventTimer);
    _setEventTimer = setTimeout(() => {
        if (setsCover(setsNeededFor(currentPeriod, activePaneId()))) renderCurrentView();
    }, 300);
}

// ─── Period helpers for non-set data ─────────────────────────────────────────

function filterWeightByPeriod(weight, period) {
    if (!weight) return [];
    if (period === 'alltime') return weight.slice();
    const { start, end } = getPeriodDates(period);
    // Date-string compare, same reason as filterByPeriod: avoid the UTC-parse
    // boundary shift on the "YYYY-MM-DD" w.Date.
    const startStr = localDateStr(start), endStr = localDateStr(end);
    return weight.filter(w => w.Date >= startStr && w.Date <= endStr);
}

// ─── Body Weight tab ─────────────────────────────────────────────────────────

// Chart + log for the selected range. A trend line needs two weigh-ins; when
// the range holds fewer, the chart widens to the shortest range that has two
// and says so (the log below still lists exactly the selected range).
function renderBodyWeightTab(period, keepPage) {
    const inRange = filterWeightByPeriod(window._allWeight, period);
    let chartData = inRange, used = period;
    if (inRange.length < 2) {
        for (const p of widerPeriods(period)) {
            const wider = filterWeightByPeriod(window._allWeight, p);
            if (wider.length >= 2) { chartData = wider; used = p; break; }
        }
    }
    const note = document.getElementById('weight-widened');
    if (note) {
        note.hidden = used === period;
        if (used !== period) {
            note.textContent = `${inRange.length === 1 ? 'Only one weigh-in' : 'No weigh-ins'} in ${PERIOD_PHRASE[period]}, so the chart shows ${PERIOD_PHRASE[used]}; the log below lists ${PERIOD_PHRASE[period]}.`;
        }
    }
    generateWeightChart(chartData, window._chartColor, 'stats-body-weight');
    if (keepPage && window.setWeights) setWeights(inRange, 0, window._pageStep);
    else if (window.renderWeightTable) renderWeightTable(inRange, window._pageStep);
}

// ─── Summary stats ────────────────────────────────────────────────────────────

function calculateSummaryStats(sets) {
    const counts = {};
    sets.forEach(s => { counts[s.Name] = (counts[s.Name] || 0) + 1; });
    const vals = Object.values(counts);
    const pick = target => Object.keys(counts).filter(n => counts[n] === target).sort();
    const max = vals.length ? Math.max(...vals) : 0;
    const min = vals.length ? Math.min(...vals) : 0;
    return {
        totalSets: sets.length,
        activeDays: new Set(sets.map(s => s.Date)).size,
        most: vals.length ? { names: pick(max), n: max } : null,
        least: vals.length ? { names: pick(min), n: min } : null,
        distinct: vals.length,
    };
}

// plural(1, 'day') → "1 day"; plural(3, 'day') → "3 days". Units stay
// lowercase in text; any uppercase look comes from CSS (.stat-label).
function plural(n, unit, many) {
    return `${n} ${n === 1 ? unit : (many || unit + 's')}`;
}

// Wrap each parenthetical and each hyphenated word in an inline-block span so
// a line break moves "(V-Grip)" whole instead of splitting it at the hyphen.
// inline-block (not nowrap): a token wider than the tile at 200% text can
// still break inside, so the reflow fix holds. Input is escaped first.
function keepTokensWhole(text) {
    return escapeHtml(text).replace(/\([^)]*\)|[^\s()]*-[^\s()]*/g,
        m => `<span class="keep-whole">${m}</span>`);
}

// One exercise → its name, with its set count beneath. A tie → a native
// disclosure: "8 exercises tied at 3 sets" that opens to the names, so the
// list is reachable by touch and keyboard rather than living in a title
// tooltip only a mouse can show. The count is sets in the period, so the copy
// says sets, not sessions.
function setTieText(id, r, distinct) {
    const el = document.getElementById(id);
    if (!el) return;
    el.removeAttribute('title');
    if (!r) { el.textContent = '-'; return; }
    const each = plural(r.n, 'set');
    if (r.names.length === 1) {
        el.innerHTML = `${keepTokensWhole(r.names[0])}<span class="stat-name-sub">${each}</span>`;
        return;
    }
    const lead = r.names.length === distinct
        ? `All ${r.names.length} exercises tied at ${each}`
        : `${r.names.length} exercises tied at ${each}`;
    el.innerHTML = `<details class="tie-details"><summary>${lead}</summary>`
        + `<ul class="tie-names">${r.names.map(n => `<li>${keepTokensWhole(n)}</li>`).join('')}</ul></details>`;
}

// Sets per day across the whole selected window (today back to its first day,
// or the first logged day for All time). Every day gets a point, zeros
// included, so bar width follows the axis and rest days read as gaps.
var _dailySetsChart = null;

function updateDailySetsChart(sets, period) {
    const ctx = document.getElementById('daily-sets-chart');
    const noData = document.getElementById('daily-sets-no-data');
    if (!ctx) return;
    if (_dailySetsChart) { _dailySetsChart.destroy(); _dailySetsChart = null; }
    const counts = {};
    sets.forEach(s => { counts[s.Date] = (counts[s.Date] || 0) + 1; });
    const logged = Object.keys(counts).sort();
    if (noData) noData.hidden = logged.length > 0;
    ctx.hidden = logged.length === 0;
    if (!logged.length) { setChartSummary(ctx, ''); return; }

    const todayYMD = todayStr();
    const first = period === 'alltime' ? logged[0] : localDateStr(getPeriodDates(period).start);
    const span = dayOffset(todayYMD, first);
    const days = [];
    for (let i = 0; i <= span; i++) days.push(ymdPlusDays(first, i));
    const data = days.map((d, i) => ({ x: i, y: counts[d] || 0, d }));

    let peak = logged[0];
    logged.forEach(d => { if (counts[d] > counts[peak]) peak = d; });
    setChartSummary(ctx, `Sets per day, ${summaryRange(days)}: ${plural(sets.length, 'set')} over `
        + `${plural(logged.length, 'training day')}, most ${counts[peak]} on ${fd(peak)}.`);

    const color = window._chartColor || '#2780e3';
    _dailySetsChart = new Chart(ctx, {
        type: 'bar',
        data: { datasets: [{ label: 'Sets', data, backgroundColor: color, borderRadius: 3,
            barPercentage: 0.8, categoryPercentage: 1, maxBarThickness: 28 }] },
        options: {
            responsive: true,
            maintainAspectRatio: false, // fills its .stats-chart-box
            scales: {
                x: dateAxis(days, 0.6),
                y: { beginAtZero: true, grid: { display: false }, ticks: { precision: 0 },
                     title: { display: true, text: 'Sets' } }
            },
            plugins: {
                legend: { display: false },
                tooltip: { callbacks: {
                    title(items) { return items[0] ? fd(items[0].raw.d) : ''; },
                    label(c) { return plural(c.raw.y, 'set'); }
                } }
            }
        }
    });
}

function updateSummaryDisplay(sets) {
    updateDailySetsChart(sets, currentPeriod);
    const stats = calculateSummaryStats(sets);
    document.getElementById('total-sets').textContent   = Number(stats.totalSets).toLocaleString();
    document.getElementById('active-days').textContent  = stats.activeDays;
    setTieText('most-common', stats.most, stats.distinct);
    setTieText('least-common', stats.least, stats.distinct);
}

// ─── Exercise distribution (sorted horizontal bars) ──────────────────────────

// Rendered as an HTML list rather than a canvas pie: names stay real, readable
// text at any width, values are printed (not legend-decoded), and the order —
// most sets first — answers "what did I train most" at a glance.
function updateExerciseDistribution(sets, exercises) {
    const list = document.getElementById('exercise-distribution');
    if (!list) return;
    const counts = {};
    sets.forEach(s => { counts[s.Name] = (counts[s.Name] || 0) + 1; });
    const rows = Object.keys(counts)
        .map(name => ({ name, n: counts[name] }))
        .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));

    showEl('distribution-no-data', rows.length === 0);
    list.hidden = rows.length === 0;
    if (rows.length === 0) { list.innerHTML = ''; return; }

    const exMap = exerciseMap(exercises);
    const total = rows.reduce((a, r) => a + r.n, 0);
    const max = rows[0].n;
    list.innerHTML = rows.map(r => {
        const color = (exMap[r.name] || {}).Color || '#6c757d';
        const pct = Math.round((r.n / total) * 100);
        const w = Math.max(2, (r.n / max) * 100).toFixed(1);
        return `<li class="dist-row">
          <span class="dist-name">${escapeHtml(r.name)}</span>
          <span class="dist-track" aria-hidden="true"><span class="dist-fill" style="width:${w}%;--ex-color:${color}"></span></span>
          <span class="dist-val"><strong>${r.n}</strong> set${r.n === 1 ? '' : 's'} <span class="dist-pct">${pct}%</span></span>
        </li>`;
    }).join('');
}

// ─── Weight Moved exercise picker ────────────────────────────────────────────

// Populate the exercise <select> with exercises performed within the period,
// most recently trained first, and draw the selected one.
function renderVolumeExerciseButtons(allSets, exercises, period) {
    const sel = document.getElementById('volume-ex-select');
    if (!sel) return;

    const periodSets = filterByPeriod(allSets, period);
    const names = namesByRecency(periodSets);
    const exMap = exerciseMap(exercises);

    const none = names.length === 0;
    showEl('volume-no-exercises', none);
    sel.closest('.ex-picker').hidden = none;
    if (none) {
        showEl('volume-no-data', false);
        if (_volumeChart) { _volumeChart.destroy(); _volumeChart = null; }
        return;
    }

    if (!_selectedVolumeExercise || names.indexOf(_selectedVolumeExercise) < 0) {
        _selectedVolumeExercise = names[0];
    }
    fillExerciseSelect(sel, names, exMap, _selectedVolumeExercise);
    sel.onchange = function() {
        _selectedVolumeExercise = sel.value;
        sel.style.setProperty('--ex-color', (exMap[sel.value] || {}).Color || 'var(--bs-border-color)');
        updateVolumeChart(allSets, exercises, period, sel.value);
    };

    updateVolumeChart(allSets, exercises, period, _selectedVolumeExercise);
}

// ─── Volume chart (Weight Moved tab) ─────────────────────────────────────────

// Parse a 6-digit hex color string into {r, g, b}.
function hexToRgb(hex) {
    const h = hex.replace('#', '');
    return {
        r: parseInt(h.substring(0, 2), 16),
        g: parseInt(h.substring(2, 4), 16),
        b: parseInt(h.substring(4, 6), 16),
    };
}

// Blend a color toward white by factor t (0 = original, 1 = white).
function blendToWhite(hex, t) {
    const { r, g, b } = hexToRgb(hex);
    const rr = Math.round(r + (255 - r) * t);
    const gg = Math.round(g + (255 - g) * t);
    const bb = Math.round(b + (255 - b) * t);
    return `rgb(${rr},${gg},${bb})`;
}

// Canvas charts are role="img": the accessible name has to carry the data, not
// just the chart type (WCAG 1.1.1). Called after every render, so it follows
// period and exercise changes; `base` is the template's type label.
function setChartSummary(canvas, text) {
    if (!canvas) return;
    if (!canvas.dataset.baseLabel) canvas.dataset.baseLabel = canvas.getAttribute('aria-label') || '';
    canvas.setAttribute('aria-label', text || canvas.dataset.baseLabel);
}

// "Dec 13 to Nov 28" for a sorted list of YYYY-MM-DD labels.
function summaryRange(dates) {
    if (!dates.length) return '';
    return dates.length === 1 ? fd(dates[0]) : `${fd(dates[0])} to ${fd(dates[dates.length - 1])}`;
}

// Round to one decimal and drop a trailing ".0" for summary text.
function summaryNum(v) {
    return (Math.round(v * 10) / 10).toLocaleString();
}

// Theme-safe series colour for a Bootstrap token: dark theme uses the token
// as-is; light theme darkens it to ≥3:1 on white via pumpChartInk (WCAG 1.4.11).
function seriesInk(token, fallback) {
    return pumpChartInk(cssVar(token, fallback));
}

// Return the most recent body weight value (lb) on or before `dateStr`,
// or null if none is available.
let _sortedWeightSrc = null;
let _sortedWeightCache = null;
function getBodyWeightOnOrBefore(dateStr) {
    const allW = window._allWeight;
    if (!allW || allW.length === 0) return null;
    // _allWeight entries have a Date string (YYYY-MM-DD) and a Weight value.
    // Sort once per source array (this runs inside per-set loops) and walk
    // through sorted entries to find the closest past entry.
    if (_sortedWeightSrc !== allW) {
        _sortedWeightSrc = allW;
        _sortedWeightCache = allW.slice().sort((a, b) => a.Date < b.Date ? -1 : a.Date > b.Date ? 1 : 0);
    }
    const sorted = _sortedWeightCache;
    let best = null;
    for (let i = 0; i < sorted.length; i++) {
        if (sorted[i].Date <= dateStr) best = sorted[i];
        else break;
    }
    return best ? parseFloat(best.Weight) : null;
}

function updateVolumeChart(sets, exercises, period, exerciseName) {
    const filtered = filterByPeriod(sets, period).filter(s => s.Name === exerciseName);

    // Bodyweight model (Feature 6): a bodyweight set carries AddedWeight (may be
    // 0), and its logged Weight is the body-weight snapshot from when it was
    // done. Total load = Weight + AddedWeight. Legacy zero-weight leg/bodyweight
    // sets predate the flag, so we still substitute body weight for those.
    const exMap = {};
    (exercises || []).forEach(ex => { exMap[ex.Name] = ex; });
    const exObj = exMap[exerciseName] || {};
    const isBodyweight = !!exObj.Bodyweight;
    const isLegs = ((exObj.Group || '').toLowerCase()).includes('leg');
    // Unilateral: the logged weight/reps are one side's as-performed values;
    // both sides did that work, so total volume credits it twice.
    const isUnilateral = !!exObj.Unilateral;

    // Group by date, preserving set order within each day.
    const setsByDate = {};   // date → [{weight, reps, vol, bodyWeightUsed}, ...]

    filtered.forEach(s => {
        let w = parseFloat(s.Weight);
        let bodyWeightUsed = false;
        const hasAdded = s.AddedWeight !== undefined && s.AddedWeight !== null;
        if (hasAdded) {
            // New bodyweight set: Weight is the snapshot; add the extra load.
            if (isNaN(w)) w = 0;
            w += (parseFloat(s.AddedWeight) || 0);
            bodyWeightUsed = true;
        } else if ((isBodyweight || isLegs) && (isNaN(w) || w === 0)) {
            const bw = getBodyWeightOnOrBefore(s.Date);
            if (bw !== null) { w = bw; bodyWeightUsed = true; }
        }
        const r   = parseInt(s.Reps, 10);
        const vol = (!isNaN(w) && !isNaN(r)) ? w * r * (isUnilateral ? 2 : 1) : 0;
        if (!setsByDate[s.Date]) setsByDate[s.Date] = [];
        setsByDate[s.Date].push({ weight: w, reps: r, vol, bodyWeightUsed });
    });

    const dates   = Object.keys(setsByDate).sort();
    const maxSets = dates.reduce((m, d) => Math.max(m, setsByDate[d].length), 0);

    const noDataEl = document.getElementById('volume-no-data');
    const ctx = document.getElementById('volume-chart');
    if (!ctx) return;

    if (_volumeChart) { _volumeChart.destroy(); _volumeChart = null; }

    if (noDataEl) noDataEl.hidden = dates.length > 0;
    ctx.hidden = dates.length === 0;
    if (dates.length === 0) return;

    // Use exercise's own color so bars match the distribution chart
    const colorMap = {};
    (exercises || []).forEach(ex => { colorMap[ex.Name] = ex.Color; });
    const color = pumpChartInk(colorMap[exerciseName] || window._chartColor || '#2780e3');

    // Build one dataset per set position (index 0 = first/bottom/darkest).
    // Lightness blend: set i out of N total → t = (i / (N-1)) * MAX_T
    // MAX_T = 0.55 keeps even the lightest shade visibly colored.
    const MAX_T = 0.55;

    const barPx = dayBarThickness(ctx, dates, 1);
    const datasets = [];
    for (let i = 0; i < maxSets; i++) {
        const t    = maxSets === 1 ? 0 : (i / (maxSets - 1)) * MAX_T;
        const fill = blendToWhite(color, t);
        // Border at the full series ink so every segment's outline keeps
        // ≥3:1 against the page even where the fill is lightened (WCAG 1.4.11).
        const border = color;

        // One point per date that has an i-th set, at its real day offset;
        // `d` rides along for tooltips.
        const data = dates
            .filter(d => i < setsByDate[d].length)
            .map(d => ({ x: dayOffset(d, dates[0]), y: setsByDate[d][i].vol, d }));

        datasets.push({
            label: `Set ${i + 1}`,
            data,
            backgroundColor: fill,
            borderColor: border,
            borderWidth: 1,
            // Only round the top corners of the topmost non-null segment.
            // Chart.js applies borderRadius per-dataset; we enable it only on the last.
            borderRadius: (i === maxSets - 1) ? { topLeft: 4, topRight: 4 } : 0,
            borderSkipped: false,
            barThickness: barPx,
            stack: 'sets',
        });
    }

    const totals = dates.map(d => setsByDate[d].reduce((a, x) => a + x.vol, 0));
    const peakIdx = totals.indexOf(Math.max(...totals));
    setChartSummary(ctx, `${exerciseName} weight moved per day, ${summaryRange(dates)}: `
        + `${plural(dates.length, 'training day')}, latest ${summaryNum(totals[totals.length - 1])} lb, `
        + `highest ${summaryNum(totals[peakIdx])} lb on ${fd(dates[peakIdx])}.`);

    _volumeChart = new Chart(ctx, {
        type: 'bar',
        data: { datasets },
        plugins: [dayBarsPlugin(dates, 1)],
        options: {
            responsive: true,
            maintainAspectRatio: false, // fills its .stats-chart-box
            scales: {
                x: Object.assign(dateAxis(dates, 1), { stacked: true }),
                y: {
                    stacked: true,
                    beginAtZero: true,
                    grid: { display: false },
                    title: { display: true, text: 'Weight moved (lb)' },
                    ticks: { callback(v) { return v.toLocaleString(); } }
                }
            },
            plugins: {
                legend: { display: false },
                tooltip: {
                    // 'x' (not 'index'): datasets now hold only the days that
                    // have that set, so equal indexes no longer mean equal days.
                    mode: 'x',
                    intersect: false,
                    callbacks: {
                        // Title: the date
                        title(items) { return items[0] ? fd(items[0].raw.d) : ''; },
                        // One line per set: "Set N: W×R = V lb"
                        label(ctx) {
                            const i       = ctx.datasetIndex;
                            const date    = ctx.raw.d;
                            const daySets = setsByDate[date] || [];
                            if (i >= daySets.length) return null; // skip null entries
                            const s    = daySets[i];
                            const w    = isNaN(s.weight) ? '?' : s.weight;
                            const r    = isNaN(s.reps)   ? '?' : s.reps;
                            const vol  = s.vol.toLocaleString(undefined, { maximumFractionDigits: 1 });
                            const note = s.bodyWeightUsed ? ' (BW)' : '';
                            return `Set ${i + 1}: ${w}×${r}${note} = ${vol} lb`;
                        },
                        // Footer: total volume for the day
                        footer(items) {
                            const date  = items[0] ? items[0].raw.d : null;
                            if (!date) return '';
                            const total = (setsByDate[date] || []).reduce((s, x) => s + x.vol, 0);
                            return `Total: ${total.toLocaleString(undefined, { maximumFractionDigits: 1 })} lb`;
                        }
                    }
                }
            }
        }
    });
}

// ─── Personal Records ─────────────────────────────────────────────────────────

function computePRs(allSets) {
    // Per exercise: highest estimated 1RM set (Epley: w * (1 + r/30))
    const prs = {};
    allSets.forEach(s => {
        const w = parseFloat(s.Weight);
        const r = parseInt(s.Reps, 10);
        if (isNaN(w) || w <= 0 || isNaN(r) || r <= 0) return;
        const e1rm = w * (1 + r / 30);
        if (!prs[s.Name] || e1rm > prs[s.Name].e1rm) {
            prs[s.Name] = { weight: w, reps: r, e1rm, date: s.Date };
        }
    });
    return prs;
}

function updatePRsTab(allSets, exercises, period) {
    const prs = computePRs(allSets);
    const exMap = {};
    (exercises || []).forEach(ex => { exMap[ex.Name] = ex; });

    // PRs are all-time bests, so the page time range doesn't apply here. NEW
    // marks a record set in a fixed recent window instead.
    const NEW_DAYS = 30;
    const newSince = new Date(parseDateStr(todayStr()));
    newSince.setDate(newSince.getDate() - NEW_DAYS);
    const newSinceStr = localDateStr(newSince);

    const container = document.getElementById('prs-table-container');
    if (!container) return;

    if (Object.keys(prs).length === 0) {
        container.innerHTML = '<p class="stats-empty py-4">No weighted sets logged yet. Records appear once you log a set with weight and reps.</p>';
        return;
    }

    const rows = Object.entries(prs)
        .map(([name, pr]) => ({ name, ...pr }))
        .sort((a, b) => (b.date || '').localeCompare(a.date || ''));

    // A real table: one header row on desktop. On phones stats.css restacks
    // each row and prints the column name under each value (data-label).
    let html = `<table class="pr-table">
      <thead><tr>
        <th scope="col">Exercise</th>
        <th scope="col" class="pr-num">Best weight</th>
        <th scope="col" class="pr-num">Reps</th>
        <th scope="col" class="pr-num"><abbr title="estimated one-rep max">Est. 1RM</abbr></th>
        <th scope="col" class="pr-num">Set on</th>
      </tr></thead><tbody>`;
    rows.forEach(row => {
        const ex = exMap[row.name] || {};
        const color = ex.Color || '#6c757d';
        const isNew = row.date >= newSinceStr;
        const badge = isNew ? '<span class="pr-new-badge">NEW</span>' : '';
        html += `<tr>
          <th scope="row" class="pr-ex"><span class="pr-ex-inner"><span class="pr-dot" style="background:${color}" aria-hidden="true"></span><span class="pr-name-text" title="${escapeHtml(row.name)}">${escapeHtml(row.name)}</span>${badge}</span></th>
          <td class="pr-num" data-label="Best weight">${row.weight} lb</td>
          <td class="pr-num" data-label="Reps">${row.reps}</td>
          <td class="pr-num" data-label="Est. 1RM">${Math.round(row.e1rm).toLocaleString()} lb</td>
          <td class="pr-num" data-label="Set on">${fd(row.date)}</td>
        </tr>`;
    });
    html += '</tbody></table>';
    container.innerHTML = html;

    const noteEl = document.getElementById('prs-period-note');
    if (noteEl) {
        noteEl.textContent = `NEW = set in the last ${NEW_DAYS} days`;
    }
}

// ─── Progressive Overload ─────────────────────────────────────────────────────

var _overloadChart = null;
var _selectedOverloadExercise = null;

function refreshOverloadTab(allSets, exercises, period) {
    const sel = document.getElementById('overload-ex-select');
    if (!sel) return;

    const weighted = s => { const w = parseFloat(s.Weight); return !isNaN(w) && w > 0; };
    const names = namesByRecency(allSets, weighted);
    const exMap = exerciseMap(exercises);

    // Default to the most recently trained weighted exercise.
    if (!_selectedOverloadExercise || names.indexOf(_selectedOverloadExercise) < 0) {
        _selectedOverloadExercise = names[0] || null;
    }
    sel.closest('.ex-picker').hidden = names.length === 0;
    fillExerciseSelect(sel, names, exMap, _selectedOverloadExercise);
    sel.onchange = function() {
        _selectedOverloadExercise = sel.value;
        sel.style.setProperty('--ex-color', (exMap[sel.value] || {}).Color || 'var(--bs-border-color)');
        renderOverloadChart(allSets, exercises, period, sel.value);
    };

    renderOverloadChart(allSets, exercises, period, _selectedOverloadExercise);
}

// Best e1RM per training day for one exercise within a period.
function overloadDaily(allSets, period, exerciseName) {
    const byDate = {};
    filterByPeriod(allSets, period).forEach(s => {
        if (s.Name !== exerciseName) return;
        const w = parseFloat(s.Weight);
        const r = parseInt(s.Reps, 10);
        if (isNaN(w) || w <= 0 || isNaN(r) || r <= 0) return;
        const e1rm = w * (1 + r / 30);
        if (!byDate[s.Date] || e1rm > byDate[s.Date].e1rm) {
            byDate[s.Date] = { weight: w, reps: r, e1rm };
        }
    });
    return byDate;
}

function renderOverloadChart(allSets, exercises, period, exerciseName) {
    const ctx = document.getElementById('overload-chart');
    const noDataEl = document.getElementById('overload-no-data');
    const widenEl = document.getElementById('overload-widened');
    if (!ctx) return;

    if (_overloadChart) { _overloadChart.destroy(); _overloadChart = null; }
    if (widenEl) widenEl.hidden = true;
    const bestEl = document.getElementById('overload-best');
    if (bestEl) bestEl.hidden = true;

    // A trend needs at least two sessions. When the selected range holds
    // fewer (a week usually holds one), widen to the shortest range that has
    // two and say so, rather than drawing a meaningless single point.
    let usedPeriod = period;
    let byDate = exerciseName ? overloadDaily(allSets, period, exerciseName) : {};
    if (exerciseName && Object.keys(byDate).length < 2) {
        for (const p of widerPeriods(period)) {
            const wider = overloadDaily(allSets, p, exerciseName);
            if (Object.keys(wider).length >= 2) { byDate = wider; usedPeriod = p; break; }
        }
    }
    const dates = Object.keys(byDate).sort();

    if (dates.length < 2) {
        if (noDataEl) {
            noDataEl.textContent = !exerciseName
                ? 'No weighted sets logged yet. Progression appears once you log sets with weight and reps.'
                : dates.length === 1
                    ? `Only one session of ${exerciseName} is logged. A trend needs at least two.`
                    : `No weighted sets logged for ${exerciseName} yet.`;
            noDataEl.hidden = false;
        }
        ctx.hidden = true;
        return;
    }
    if (noDataEl) noDataEl.hidden = true;
    ctx.hidden = false;
    if (widenEl && usedPeriod !== period) {
        const n = Object.keys(overloadDaily(allSets, period, exerciseName)).length;
        widenEl.textContent = `${n === 1 ? 'Only one session' : 'No sessions'} in ${PERIOD_PHRASE[period]}, so this shows ${PERIOD_PHRASE[usedPeriod]}.`;
        widenEl.hidden = false;
    }

    // Headline trend is a trailing-window max of the daily best e1RM, not the
    // raw per-day best. A single lighter / higher-rep day predicts a lower
    // Epley e1RM even when true strength hasn't moved (the formula assumes every
    // set is to failure), so plotting raw daily best made an easy day read as a
    // regression. The rolling max holds the trend as long as a heavier day sits
    // within the window; the raw daily best still shows as points underneath.
    const ROLLING_MAX_DAYS = 28;
    const dayMs = 86400000;
    const toTime = d => new Date(d + 'T00:00:00').getTime();
    const rollingMax = dates.map(d => {
        const dt = toTime(d);
        let m = 0;
        dates.forEach(o => {
            const ot = toTime(o);
            if (ot <= dt && ot > dt - ROLLING_MAX_DAYS * dayMs && byDate[o].e1rm > m) {
                m = byDate[o].e1rm;
            }
        });
        return Math.round(m);
    });

    const colorMap = {};
    (exercises || []).forEach(ex => { colorMap[ex.Name] = ex.Color; });
    const color = pumpChartInk(colorMap[exerciseName] || window._chartColor || '#2780e3');
    const latest = rollingMax[rollingMax.length - 1];
    const peak = Math.max(...rollingMax);
    const fromPeak = peak > 0 ? Math.round((peak - latest) / peak * 100) : 0;
    // The best day in the range: the highest daily e1RM (every day that ties
    // it is marked; the label names the latest).
    const best = Math.max(...dates.map(d => Math.round(byDate[d].e1rm)));
    const bestDates = dates.filter(d => Math.round(byDate[d].e1rm) === best);
    const bestLast = bestDates[bestDates.length - 1];
    const bestSet = d => `${summaryNum(byDate[d].weight)} lb × ${byDate[d].reps}`;
    const bestText = `Best ${best} lb`;
    if (bestEl) {
        bestEl.textContent = '';
        const star = document.createElement('span');
        star.className = 'best-star'; star.setAttribute('aria-hidden', 'true'); star.textContent = '★ ';
        star.style.color = color;
        const b = document.createElement('strong'); b.textContent = `Best day: ${fd(bestLast)}`;
        bestEl.append(star, b, `, ${best} lb estimated 1RM from ${bestSet(bestLast)}`
            + (bestDates.length > 1 ? ` (matched on ${bestDates.slice(0, -1).map(fd).join(', ')})` : '') + '.');
        bestEl.hidden = false;
    }
    setChartSummary(ctx, `${exerciseName} estimated 1RM, ${summaryRange(dates)}: latest ${latest} lb, `
        + `peak ${peak} lb, ${fromPeak > 0 ? `down ${fromPeak}% from peak` : 'at peak'}; `
        + `best day ${fd(bestLast)}, ${best} lb e1RM from ${bestSet(bestLast)}; `
        + `${plural(dates.length, 'session')}, top set latest ${summaryNum(byDate[dates[dates.length - 1]].weight)} lb.`);

    // Top-set line is told apart by its dash and thinner stroke, not by a
    // paler tint: blending toward white vanished on the light theme.

    // {x: days since first session, y, d: date} so gaps between sessions
    // draw to scale; `d` feeds the tooltip title.
    const pt = (d, y) => ({ x: dayOffset(d, dates[0]), y, d });

    // A filled five-point star (Chart.js's own 'star' is an asterisk).
    const makeStar = r => {
        const cv = document.createElement('canvas'), dpr = window.devicePixelRatio || 1;
        cv.width = cv.height = Math.ceil((r * 2 + 4) * dpr);
        cv.style.width = cv.style.height = (r * 2 + 4) + 'px';
        const g = cv.getContext('2d'); g.scale(dpr, dpr); g.translate(r + 2, r + 2);
        g.beginPath();
        for (let i = 0; i < 10; i++) {
            const rad = i % 2 ? r * 0.45 : r, a = -Math.PI / 2 + i * Math.PI / 5;
            g.lineTo(rad * Math.cos(a), rad * Math.sin(a));
        }
        g.closePath();
        g.fillStyle = color; g.fill();
        g.lineWidth = 1.5; g.strokeStyle = cssVar('--bs-body-color', '#212529'); g.stroke();
        return cv;
    };
    const starImg = makeStar(10), legendStar = makeStar(6);

    // A dotted guide at the best e1RM, labelled beside the best day's star.
    const bestGuide = {
        id: 'bestGuide',
        afterDatasetsDraw(chart) {
            const { ctx: c, chartArea: a, scales: { x, y } } = chart;
            const yy = y.getPixelForValue(best), px = x.getPixelForValue(dayOffset(bestLast, dates[0]));
            c.save();
            c.strokeStyle = color; c.globalAlpha = 0.55; c.lineWidth = 1; c.setLineDash([2, 4]);
            c.beginPath(); c.moveTo(a.left, yy); c.lineTo(a.right, yy); c.stroke();
            c.setLineDash([]); c.globalAlpha = 1;
            c.font = '600 12px ' + Chart.defaults.font.family;
            c.fillStyle = cssVar('--bs-body-color', '#212529');
            c.textBaseline = 'bottom';
            const w = c.measureText(bestText).width;
            const right = px + 12 + w > a.right;
            c.textAlign = right ? 'right' : 'left';
            const ty = yy - 10 - 12 < a.top ? yy + 22 : yy - 10;
            c.fillText(bestText, right ? Math.min(px - 12, a.right) : px + 12, ty);
            c.restore();
        }
    };

    _overloadChart = new Chart(ctx, {
        type: 'line',
        data: {
            datasets: [
                {
                    label: `e1RM trend (best of ${ROLLING_MAX_DAYS} days)`,
                    data: dates.map((d, i) => pt(d, rollingMax[i])),
                    borderColor: color,
                    backgroundColor: color,
                    borderWidth: 2.5,
                    pointRadius: 0,
                    pointStyle: 'line',
                    // Straight segments, dotted across a gap longer than the
                    // trend window: no invented curve through a layoff.
                    tension: 0,
                    spanGaps: true,
                    segment: { borderDash: gapDash(ROLLING_MAX_DAYS, undefined) },
                    fill: false,
                    order: 2,
                },
                {
                    label: 'Best e1RM per day',
                    data: dates.map(d => pt(d, Math.round(byDate[d].e1rm))),
                    borderColor: 'transparent',
                    showLine: false,
                    pointRadius: 4,
                    pointStyle: 'circle',
                    pointBackgroundColor: color,
                    pointBorderColor: cssVar('--bs-body-bg', '#fff'),
                    pointBorderWidth: 1,
                    order: 1,
                },
                {
                    label: 'Top set weight',
                    data: dates.map(d => pt(d, byDate[d].weight)),
                    borderColor: color,
                    borderWidth: 1.5,
                    borderDash: [5, 4],
                    pointRadius: 2,
                    pointStyle: 'line',
                    pointBackgroundColor: color,
                    tension: 0,
                    spanGaps: true,
                    segment: { borderDash: gapDash(ROLLING_MAX_DAYS, [5, 4]) },
                    fill: false,
                    order: 3,
                },
                {
                    label: 'Best day',
                    data: bestDates.map(d => pt(d, best)),
                    borderColor: 'transparent',
                    showLine: false,
                    pointRadius: 10,
                    pointHoverRadius: 10,
                    pointStyle: starImg,
                    clip: false, // a best day at the edge keeps its whole star
                    backgroundColor: color,
                    pointBorderColor: cssVar('--bs-body-color', '#212529'),
                    pointBackgroundColor: color,
                    pointBorderWidth: 2,
                    order: 0,
                }
            ]
        },
        plugins: [bestGuide],
        options: {
            responsive: true,
            maintainAspectRatio: false, // fills its .stats-chart-box
            layout: { padding: { top: 12, right: 12 } }, // room for a star at the edge
            scales: {
                x: dateAxis(dates, 0.5), // half a day each side: end dots aren't cut in half
                y: {
                    beginAtZero: true, // a 120→110 change reads as the 8% it is, not a cliff
                    grid: { display: false },
                    title: { display: true, text: 'Weight (lb)' }
                }
            },
            plugins: {
                // Point-style legend drawn the way each series is drawn (solid
                // line / dots / dashed line), so shape identifies it, not colour.
                legend: { display: true, labels: { usePointStyle: true, boxHeight: 8, padding: 14,
                    generateLabels(chart) {
                        const items = Chart.defaults.plugins.legend.labels.generateLabels(chart);
                        const styles = ['line', 'circle', 'line', legendStar];
                        items.forEach(it => {
                            const ds = chart.data.datasets[it.datasetIndex];
                            it.pointStyle = styles[it.datasetIndex];
                            if (it.pointStyle === 'line') {
                                it.strokeStyle = ds.borderColor;
                                it.lineWidth = ds.borderWidth;
                            }
                            it.lineDash = it.datasetIndex === 2 ? [5, 4] : [];
                        });
                        items.sort((a, b) => a.datasetIndex - b.datasetIndex);
                        return items;
                    } } },
                tooltip: {
                    callbacks: {
                        title(items) { return items[0] ? fd(items[0].raw.d) : ''; },
                        label(ctx) {
                            if (ctx.datasetIndex === 0) return `Trend: ${ctx.raw.y} lb`;
                            if (ctx.datasetIndex === 1) return `e1RM: ${ctx.raw.y} lb`;
                            if (ctx.datasetIndex === 3) return `Best day: ${ctx.raw.y} lb e1RM (${bestSet(ctx.raw.d)})`;
                            return `Top set: ${ctx.raw.y} lb`;
                        }
                    }
                }
            }
        }
    });
}

// ─── Muscle Group Balance ─────────────────────────────────────────────────────

var _balanceChart = null;

// Muscle-balance metric: 'sets' (default — number of sets per group) or
// 'volume' (weight × reps). Toggled by the Sets/Volume buttons on the tab.
var balanceMetric = 'sets';

// Balance dimension: 'group' (by training group) or 'muscle' (per focus muscle,
// crediting each set to its exercise's muscles — primary ×1.0, secondary ×0.5).
var balanceDim = 'group';

function setBalanceMetric(metric) {
    balanceMetric = (metric === 'volume') ? 'volume' : 'sets';
    document.querySelectorAll('#tab-balance [data-metric]').forEach(b => {
        const on = b.dataset.metric === balanceMetric;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    updateBalanceTab(window.currentSets, window.exercises, currentPeriod);
}

function setBalanceDim(dim) {
    balanceDim = (dim === 'muscle') ? 'muscle' : 'group';
    document.querySelectorAll('#tab-balance [data-dim]').forEach(b => {
        const on = b.dataset.dim === balanceDim;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    updateBalanceTab(window.currentSets, window.exercises, currentPeriod);
}

function updateBalanceTab(allSets, exercises, period) {
    const filtered = filterByPeriod(allSets, period);
    const exMap = {};
    (exercises || []).forEach(ex => { exMap[ex.Name] = ex; });

    const groupVolume = {};
    const groupSets = {};
    // Every group (or muscle) you train starts at 0, so one skipped this
    // period shows as a dent rather than vanishing from the chart.
    const byMuscle0 = balanceDim === 'muscle' && window._exerciseMuscles;
    if (filtered.length) (exercises || []).forEach(ex => {
        if (byMuscle0) {
            (window._exerciseMuscles[String(ex.ID)] || []).forEach(m => { if (!(m.Name in groupSets)) groupSets[m.Name] = 0; });
        } else {
            const g = ex.Group || 'Other';
            if (g.toLowerCase() !== 'cardio' && !(g in groupSets)) groupSets[g] = 0;
        }
    });
    // Muscle dimension credits each set to its exercise's focus muscles (primary
    // ×1.0, secondary ×0.5); group dimension counts whole sets per training group.
    const byMuscle = balanceDim === 'muscle' && window._exerciseMuscles;
    filtered.forEach(s => {
        const ex = exMap[s.Name];
        if (!ex) return;
        const w = parseFloat(s.Weight);
        const r = parseInt(s.Reps, 10);
        // Unilateral exercises log one side's weight/reps; both sides did
        // that work, so aggregate volume credits it twice.
        const vol = (!isNaN(w) && w > 0 && !isNaN(r) && r > 0) ? w * r * (ex.Unilateral ? 2 : 1) : 0;
        if (byMuscle) {
            const muscles = window._exerciseMuscles[String(ex.ID)] || [];
            muscles.forEach(m => {
                const f = m.Primary ? 1.0 : 0.5;
                groupSets[m.Name] = (groupSets[m.Name] || 0) + f;
                if (vol > 0) groupVolume[m.Name] = (groupVolume[m.Name] || 0) + vol * f;
            });
        } else {
            const group = ex.Group || 'Other';
            if (group.toLowerCase() === 'cardio') return;
            groupSets[group] = (groupSets[group] || 0) + 1;
            if (vol > 0) groupVolume[group] = (groupVolume[group] || 0) + vol;
        }
    });

    const ctx = document.getElementById('balance-chart');
    const noDataEl = document.getElementById('balance-no-data');
    if (!ctx) return;

    if (_balanceChart) { _balanceChart.destroy(); _balanceChart = null; }

    const groups = Object.keys(groupSets).sort();
    if (noDataEl) noDataEl.hidden = groups.length > 0;
    ctx.hidden = groups.length === 0;
    if (groups.length === 0) {
        document.getElementById('balance-summary').innerHTML = '';
        return;
    }

    const primaryColor = window._chartColor || '#2780e3';
    const labelColor = getComputedStyle(document.documentElement).getPropertyValue('--bs-body-color').trim() || '#e0e0e0';

    const bySets = balanceMetric === 'sets';
    const noun = bySets ? 'Sets' : 'Volume';
    const metricVal = g => bySets ? (groupSets[g] || 0) : Math.round(groupVolume[g] || 0);
    const fmtSets = g => plural(Math.round((groupSets[g] || 0) * 10) / 10, 'set');
    const fmtVol = g => groupVolume[g] ? `${Math.round(groupVolume[g]).toLocaleString()} lb` : '0 lb';

    const titleEl = document.getElementById('balance-title');
    if (titleEl) titleEl.textContent = `${noun} by ${byMuscle ? 'Muscle' : 'Muscle Group'}`;
    const breakdownEl = document.getElementById('balance-breakdown-title');
    if (breakdownEl) breakdownEl.textContent = `${noun} Breakdown`;

    _balanceChart = new Chart(ctx, {
        type: 'radar',
        data: {
            labels: groups,
            datasets: [{
                label: noun,
                data: groups.map(metricVal),
                backgroundColor: primaryColor + '33',
                borderColor: primaryColor,
                borderWidth: 2,
                pointBackgroundColor: primaryColor,
                pointRadius: 4,
                pointHoverRadius: 6,
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            scales: {
                r: {
                    beginAtZero: true,
                    ticks: { display: false },
                    pointLabels: { font: { size: 13 }, color: labelColor }
                }
            },
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        label(ctx) {
                            const g = ctx.label;
                            // Lead with the selected metric; show the other as context.
                            return bySets
                                ? `${fmtSets(g)}  ·  ${fmtVol(g)}`
                                : `${fmtVol(g)}  ·  ${fmtSets(g)}`;
                        }
                    }
                }
            }
        }
    });

    const summaryEl = document.getElementById('balance-summary');
    if (summaryEl) {
        summaryEl.innerHTML = groups.map(g => {
            const primary = bySets ? fmtSets(g) : fmtVol(g);
            const secondary = bySets ? fmtVol(g) : fmtSets(g);
            return `<div class="col-6 col-sm-4">
              <div class="p-3 rounded-3 bg-body-secondary text-center">
                <div class="stat-label">${escapeHtml(g)}</div>
                <div class="fw-bold">${primary}</div>
                <div class="stat-label">${secondary}</div>
              </div>
            </div>`;
        }).join('');
    }
}

// ─── Training Consistency ─────────────────────────────────────────────────────

function updateConsistencyTab(allSets, period) {
    period = period || currentPeriod;

    const todayYMD = todayStr();
    const today = parseDateStr(todayYMD);

    // All-time set of workout days. The heatmap colours cells from this map;
    // the visible window is scoped to the selected period below.
    const workoutDatesAll = {};
    allSets.forEach(s => { workoutDatesAll[s.Date] = (workoutDatesAll[s.Date] || 0) + 1; });

    // Period window for the four stat boxes.
    let periodStartStr, periodDays, periodLabel;
    if (window.periodDays(period)) {
        periodDays = window.periodDays(period);
        periodLabel = period === 'ytd' ? 'this year so far' : `last ${periodDays} days`;
    } else { // alltime
        const allKeys = Object.keys(workoutDatesAll).sort();
        const firstStr = allKeys.length > 0 ? allKeys[0] : todayYMD;
        periodDays = Math.max(1, Math.round((today - parseDateStr(firstStr)) / 86400000) + 1);
        periodLabel = 'all time';
    }
    {
        const start = new Date(today);
        start.setDate(today.getDate() - (periodDays - 1));
        periodStartStr = localDateStr(start);
    }

    // Filter workout days to the selected period.
    const workoutDates = {};
    Object.keys(workoutDatesAll).forEach(d => {
        if (d >= periodStartStr && d <= todayYMD) workoutDates[d] = workoutDatesAll[d];
    });

    // Current and longest streak are intrinsic to the training history, not the
    // display window: a 40-day streak is 40 days whether you're looking at the
    // weekly or all-time view. They're computed from workoutDatesAll. Only the
    // Total and Avg/week boxes (below) scope to the selected period — they carry
    // a period label; the streak boxes don't.
    const allSorted = Object.keys(workoutDatesAll).sort();
    const earliest = allSorted.length ? parseDateStr(allSorted[0]) : today;
    const maxLookback = Math.round((today - earliest) / 86400000) + 1;

    // Streaks count WEEKS with at least one session (Monday-start), not days:
    // training is by feel on a split with planned rest days, so a day-based
    // streak broke on every rest day and read 0 for a perfectly consistent
    // 3-sessions-a-week run. The current week, if not trained yet, doesn't
    // break the streak.
    const mondayOf = ds => {
        const d = parseDateStr(ds);
        d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
        return localDateStr(d);
    };
    const trainedWeeks = {};
    allSorted.forEach(ds => { trainedWeeks[mondayOf(ds)] = true; });
    let currentStreak = 0;
    const wk = parseDateStr(mondayOf(todayYMD));
    for (let i = 0; i <= maxLookback / 7 + 1; i++) {
        const ws = localDateStr(wk);
        if (trainedWeeks[ws]) currentStreak++;
        else if (i > 0) break;
        wk.setDate(wk.getDate() - 7);
    }
    const weekKeys = Object.keys(trainedWeeks).sort();
    let longestStreak = weekKeys.length ? 1 : 0;
    let streak = longestStreak;
    for (let i = 1; i < weekKeys.length; i++) {
        const diff = Math.round((parseDateStr(weekKeys[i]) - parseDateStr(weekKeys[i - 1])) / 86400000);
        if (diff === 7) { streak++; if (streak > longestStreak) longestStreak = streak; }
        else streak = 1;
    }

    // Period-scoped counts for the Total and Avg/week boxes.
    const sortedDates = Object.keys(workoutDates).sort();

    // Avg per week over the period.
    const periodWeeks = Math.max(1, periodDays / 7);
    const avgPerWeek = (sortedDates.length / periodWeeks).toFixed(1);

    document.getElementById('consistency-streak').textContent = currentStreak;
    document.getElementById('consistency-longest').textContent = longestStreak;
    // Unit line under each streak follows its count ("1 week", "2 weeks").
    const streakUnit = document.getElementById('consistency-streak-unit');
    const longestUnit = document.getElementById('consistency-longest-unit');
    if (streakUnit) streakUnit.textContent = currentStreak === 1 ? 'week' : 'weeks';
    if (longestUnit) longestUnit.textContent = longestStreak === 1 ? 'week' : 'weeks';
    document.getElementById('consistency-total').textContent = sortedDates.length;
    document.getElementById('consistency-avg').textContent = avgPerWeek;
    const totalLbl = document.getElementById('consistency-total-period');
    const avgLbl = document.getElementById('consistency-avg-period');
    if (totalLbl) totalLbl.textContent = periodLabel;
    if (avgLbl) avgLbl.textContent = periodLabel;

    // Build heatmap
    const grid = document.getElementById('heatmap-grid');
    if (!grid) return;

    const { r: pr, g: pg, b: pb } = hexToRgb(window._chartColor || '#2780e3');

    // Window the heatmap to the selected period (previously fixed at 1 year),
    // but never under 12 weeks: at "Last 7 days" a single column of seven
    // squares said nothing the tiles above don't. gridStart is the Sunday on
    // or before the window's first day; the grid spans whole week-columns
    // from there through the week containing today.
    const heatDays = Math.max(periodDays, 84);
    const windowStart = new Date(today);
    windowStart.setDate(today.getDate() - (heatDays - 1));
    const windowStartStr = localDateStr(windowStart);
    const gridStart = new Date(windowStart);
    gridStart.setDate(gridStart.getDate() - gridStart.getDay()); // back to Sunday

    const numWeeks = Math.floor((today - gridStart) / (7 * 86400000)) + 1;

    const inner = document.createElement('div');
    inner.className = 'heatmap-inner';

    // Day-of-week labels column
    const dayLabels = document.createElement('div');
    dayLabels.className = 'heatmap-day-labels';
    ['', 'Mon', '', 'Wed', '', 'Fri', ''].forEach(lbl => {
        const el = document.createElement('div');
        el.className = 'heatmap-day-label';
        el.textContent = lbl;
        dayLabels.appendChild(el);
    });
    inner.appendChild(dayLabels);

    // Right side: month labels + week columns
    const rightSide = document.createElement('div');
    rightSide.style.display = 'flex';
    rightSide.style.flexDirection = 'column';

    // Month labels
    const monthRow = document.createElement('div');
    monthRow.className = 'heatmap-month-row';
    // Cells grow to use the card's width (up to 22px), so a 12-week map on a
    // phone isn't a small block in a wide card; long periods keep 12px and
    // scroll. The day labels and month positions follow the same size.
    const availW = (grid.clientWidth || (grid.parentElement && grid.parentElement.clientWidth) || 0) - 40;
    const cellSz = availW > 0 ? Math.max(12, Math.min(22, Math.floor(availW / numWeeks) - 3)) : 12;
    grid.style.setProperty('--hm-cell', cellSz + 'px');
    const CELL_PX = cellSz + 3; // cell + gap (3px)
    let lastMonth = -1;
    for (let w = 0; w < numWeeks; w++) {
        const weekDate = new Date(gridStart);
        weekDate.setDate(gridStart.getDate() + w * 7);
        const mo = weekDate.getMonth();
        if (mo !== lastMonth) {
            const lbl = document.createElement('span');
            lbl.className = 'heatmap-month-label';
            lbl.textContent = weekDate.toLocaleDateString(undefined, { month: 'short' });
            lbl.style.left = (w * CELL_PX) + 'px';
            monthRow.appendChild(lbl);
            lastMonth = mo;
        }
    }
    rightSide.appendChild(monthRow);

    // Weeks
    const weeksEl = document.createElement('div');
    weeksEl.className = 'heatmap-weeks';

    for (let w = 0; w < numWeeks; w++) {
        const col = document.createElement('div');
        col.className = 'heatmap-week';

        for (let d = 0; d < 7; d++) {
            const cellDate = new Date(gridStart);
            cellDate.setDate(gridStart.getDate() + w * 7 + d);
            const ds = localDateStr(cellDate);
            const count = workoutDatesAll[ds] || 0;
            const isFuture = ds > todayYMD;
            // Days in the leading partial week that fall before the period
            // start are shown muted, so the grid reads as the selected window.
            const beforeStart = ds < windowStartStr;
            const outOfRange = isFuture || beforeStart;

            const cell = document.createElement('div');
            cell.className = 'heatmap-cell';
            if (ds === todayYMD) cell.classList.add('heatmap-today');

            if (!outOfRange && count > 0) {
                const opacity = count <= 2 ? 0.4 : count <= 4 ? 0.62 : count <= 7 ? 0.82 : 1.0;
                cell.style.background = `rgba(${pr},${pg},${pb},${opacity})`;
                // Full-strength border: a trained day stays ≥3:1 against the
                // page at every intensity; the fill alone carries the level.
                cell.style.borderColor = `rgb(${pr},${pg},${pb})`;
            } else if (outOfRange) {
                cell.classList.add('heatmap-future');
            }

            cell.title = outOfRange ? fd(ds) : `${fd(ds)}: ${plural(count, 'set')}`;
            col.appendChild(cell);
        }
        weeksEl.appendChild(col);
    }
    rightSide.appendChild(weeksEl);
    inner.appendChild(rightSide);

    grid.innerHTML = '';
    grid.appendChild(inner);
    // Long periods scroll sideways on a phone: open on the current week (the
    // end), not the oldest. Also once the tab becomes visible (width 0 before).
    const toEnd = () => { grid.scrollLeft = grid.scrollWidth; };
    requestAnimationFrame(toEnd);
    const tabBtn = document.getElementById('tab-consistency-btn');
    if (tabBtn && !tabBtn._heatEnd) { tabBtn._heatEnd = true; tabBtn.addEventListener('shown.bs.tab', () => { const g = document.getElementById('heatmap-grid'); if (g) g.scrollLeft = g.scrollWidth; }); }
    grid.setAttribute('aria-label', `Training days calendar, ${periodLabel}: ${plural(sortedDates.length, 'training day')}`);

    // Update legend cells with actual colors
    ['heatmap-l1','heatmap-l2','heatmap-l3','heatmap-l4'].forEach((cls, i) => {
        const opacity = [0.4, 0.62, 0.82, 1.0][i];
        document.querySelectorAll('.' + cls).forEach(el => {
            el.style.background = `rgba(${pr},${pg},${pb},${opacity})`;
            el.style.borderColor = `rgb(${pr},${pg},${pb})`;
        });
    });
}

// ─── Rest & Recovery ─────────────────────────────────────────────────────────

// Recovery is about the gap since each exercise was last trained, so it reads
// the full history regardless of the page time range. (It used to filter to
// the range first, which left a week view with one session per exercise and
// therefore no interval to compare against — every "Typical interval" was —.)
var RECOVERY_ACTIVE_DAYS = 60;   // hide exercises not trained in this long
var RECOVERY_MIN_SESSIONS = 3;   // sessions needed before an interval is shown
var RECOVERY_RECENT_GAPS = 8;    // typical interval = median of the last N gaps

function median(nums) {
    const a = nums.slice().sort((x, y) => x - y);
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}


function updateRecoveryTab(allSets, exercises) {
    const exMap = exerciseMap(exercises);
    const todayYMD = todayStr();
    const today = parseDateStr(todayYMD);
    const dayDiff = (a, b) => Math.round((parseDateStr(b) - parseDateStr(a)) / 86400000);

    const sessionDates = {};
    allSets.forEach(s => {
        (sessionDates[s.Name] = sessionDates[s.Name] || new Set()).add(s.Date);
    });

    // Exercise names the active plan prescribes (main or alternative). Empty
    // set = no plan, and every lift is judged on its own history.
    const planNames = new Set();
    ((window._queue && window._queue.Sessions) || []).forEach(s => (s.Items || []).forEach(it => {
        if (it.ExerciseName) planNames.add(it.ExerciseName);
        if (it.AltExerciseName) planNames.add(it.AltExerciseName);
    }));
    const inPlan = name => planNames.size === 0 || planNames.has(name);

    const rows = [];
    Object.keys(sessionDates).forEach(name => {
        const dates = [...sessionDates[name]].filter(d => d <= todayYMD).sort();
        if (!dates.length) return;
        const last = dates[dates.length - 1];
        const daysSince = Math.round((today - parseDateStr(last)) / 86400000);
        if (daysSince > RECOVERY_ACTIVE_DAYS) return;
        let interval = null;
        if (dates.length >= RECOVERY_MIN_SESSIONS) {
            const recent = dates.slice(-(RECOVERY_RECENT_GAPS + 1));
            const gaps = [];
            for (let i = 1; i < recent.length; i++) gaps.push(dayDiff(recent[i - 1], recent[i]));
            interval = Math.max(1, median(gaps));
        }
        rows.push({ name, last, daysSince, interval, sessions: dates.length, inPlan: inPlan(name) });
    });

    // Most overdue first; exercises without enough history sort after, by age.
    // With a plan active, lifts it has rotated out sort last: they aren't due.
    rows.sort((a, b) => {
        if (a.inPlan !== b.inPlan) return a.inPlan ? -1 : 1;
        if ((a.interval === null) !== (b.interval === null)) return a.interval === null ? 1 : -1;
        if (a.interval === null) return b.daysSince - a.daysSince;
        return (b.daysSince / b.interval) - (a.daysSince / a.interval) || b.daysSince - a.daysSince;
    });

    const container = document.getElementById('recovery-table');
    if (!container) return;

    if (rows.length === 0) {
        container.innerHTML = `<p class="stats-empty py-4">No exercises trained in the last ${RECOVERY_ACTIVE_DAYS} days.</p>`;
        return;
    }

    let html = `<table class="recovery-tbl">
      <thead><tr>
        <th class="recovery-th" scope="col">Exercise</th>
        <th class="recovery-th rc-wide" scope="col">Last trained</th>
        <th class="recovery-th rc-wide" scope="col">Days since</th>
        <th class="recovery-th rc-wide" scope="col">Typical interval</th>
        <th class="recovery-th recovery-th-status" scope="col">Status</th>
      </tr></thead><tbody>`;

    rows.forEach(row => {
        const ex = exMap[row.name] || {};
        const color = ex.Color || '#6c757d';
        const group = ex.Group || '';

        let status, statusClass;
        if (!row.inPlan) {
            status = 'Not in plan';
            statusClass = 'recovery-neutral';
        } else if (row.interval !== null) {
            const ratio = row.daysSince / row.interval;
            if (ratio < 0.6)      { status = 'Fresh';   statusClass = 'recovery-ok'; }
            else if (ratio < 1.3) { status = 'Due';     statusClass = 'recovery-due'; }
            else                   { status = 'Overdue'; statusClass = 'recovery-overdue'; }
        } else {
            status = 'New';
            statusClass = 'recovery-neutral';
        }

        const ago = row.daysSince === 0 ? 'today' : `${row.daysSince}d ago`;
        const intervalStr = row.interval !== null
            ? `Every ${Math.round(row.interval)}d`
            : `<span class="recovery-na">${row.sessions} of ${RECOVERY_MIN_SESSIONS} sessions</span>`;
        const intervalShort = row.interval !== null
            ? `usually every ${Math.round(row.interval)}d`
            : `${plural(row.sessions, 'session')} so far`;

        html += `<tr class="recovery-row">
          <td class="recovery-td recovery-name-cell">
            <div class="recovery-name"><span class="pr-dot" style="background:${color}" aria-hidden="true"></span>${escapeHtml(row.name)}</div>
            <div class="recovery-sub">${escapeHtml(group)}<span class="rc-narrow"> · ${ago} · ${intervalShort}</span></div>
          </td>
          <td class="recovery-td rc-wide">${fd(row.last)}</td>
          <td class="recovery-td rc-wide">${ago}</td>
          <td class="recovery-td rc-wide">${intervalStr}</td>
          <td class="recovery-td recovery-td-status"><span class="recovery-badge ${statusClass}">${status}</span></td>
        </tr>`;
    });

    html += '</tbody></table>';
    html += `<p class="recovery-foot">Status compares days since with your typical interval: Fresh &lt; 60%, Due 60–130%, Overdue &gt; 130%. New = fewer than ${RECOVERY_MIN_SESSIONS} sessions, not enough to judge.</p>`;
    container.innerHTML = html;
}

// ─── Section / tab navigation ────────────────────────────────────────────────

var STATS_SECTION_NAMES = { training: 'Training', progress: 'Progress', body: 'Body', wearable: 'Wearable' };
var _lastTabBySection = {};

function selectStatsSection(section) {
    document.querySelectorAll('#statsSections .stats-section-btn').forEach(b => {
        const on = b.dataset.section === section;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    document.querySelectorAll('#statsTabs .page-tab-btn').forEach(b => {
        b.parentElement.hidden = b.dataset.section !== section;
    });
    const list = document.getElementById('statsTabs');
    if (list) list.setAttribute('aria-label', (STATS_SECTION_NAMES[section] || '') + ' views');
}

// The page time range only means something on some views; elsewhere hide it
// and say why, rather than leave a control that silently does nothing.
function applyPeriodApplicability(tabBtn) {
    const uses = tabBtn.dataset.usesPeriod !== '0';
    showEl('global-period-btns', uses);
    showEl('period-select-wrap', uses);
    showEl('period-range-global', uses);
    showEl('period-na-note', !uses);
    const t = document.getElementById('period-na-text');
    if (t) t.textContent = uses ? '' : (tabBtn.dataset.periodNote || 'The time range doesn\u2019t apply to this view.');
}

// Each section button says what's inside it ("Records · Consistency ·
// Recovery"): read from the tab buttons so it can't drift from them. Visible
// as a caption on wide screens (stats.css), a tooltip below that, and the
// button's accessible description everywhere.
function captionStatsSections() {
    Object.keys(STATS_SECTION_NAMES).forEach(section => {
        const names = Array.from(document.querySelectorAll(`#statsTabs .page-tab-btn[data-section="${section}"] span`))
            .map(el => el.textContent.trim());
        const cap = document.getElementById('sec-cap-' + section);
        if (cap) cap.textContent = names.join(' \u00b7 ');
        const btn = document.querySelector(`#statsSections [data-section="${section}"]`);
        if (btn) btn.title = names.join(', ');
    });
}

// Phones get one native <select> of every view, grouped by section, in place
// of the section pills: the full map is one tap away and works with touch,
// keyboard and screen readers (no tooltips). Choosing a view clicks its tab
// button, which already switches section and tab.
function buildStatsViewPicker() {
    const sel = document.getElementById('stats-view-select');
    if (!sel) return;
    sel.innerHTML = '';
    Object.keys(STATS_SECTION_NAMES).forEach(section => {
        const group = document.createElement('optgroup');
        group.label = STATS_SECTION_NAMES[section];
        document.querySelectorAll(`#statsTabs .page-tab-btn[data-section="${section}"]`).forEach(btn => {
            // Name each panel by its tab button, so it keeps a name on phones
            // where the strip of buttons isn't drawn.
            const pane = document.querySelector(btn.dataset.bsTarget);
            if (pane && !pane.hasAttribute('aria-labelledby')) pane.setAttribute('aria-labelledby', btn.id);
            const opt = document.createElement('option');
            opt.value = btn.id;
            opt.textContent = btn.querySelector('span').textContent.trim();
            group.appendChild(opt);
        });
        sel.appendChild(group);
    });
    sel.addEventListener('change', () => {
        const btn = document.getElementById(sel.value);
        if (btn) bootstrap.Tab.getOrCreateInstance(btn).show();
    });
}

function syncStatsViewPicker(btn) {
    const sel = document.getElementById('stats-view-select');
    if (sel && btn && sel.value !== btn.id) sel.value = btn.id;
    if (sel && btn) sel.setAttribute('aria-controls', (btn.dataset.bsTarget || '').replace('#', ''));
    const label = document.getElementById('stats-view-section');
    if (label && btn) label.textContent = STATS_SECTION_NAMES[btn.dataset.section] || '';
}

function initStatsNav() {
    const list = document.getElementById('statsTabs');
    if (!list) return;
    captionStatsSections();
    buildStatsViewPicker();

    list.addEventListener('shown.bs.tab', function(ev) {
        const btn = ev.target;
        const section = btn.dataset.section;
        _lastTabBySection[section] = btn;
        selectStatsSection(section);
        applyPeriodApplicability(btn);
        syncStatsViewPicker(btn);
        const pane = btn.getAttribute('data-bs-target');
        // Charts drawn while their tab was hidden measured a 0-width box:
        // size them to the now-visible pane at once, not after a visible jump.
        const paneEl = pane && document.querySelector(pane);
        if (paneEl && window.Chart && Chart.instances) {
            Object.values(Chart.instances).forEach(c => { if (c.canvas && paneEl.contains(c.canvas)) c.resize(); });
        }
        if (pane && window.history && history.replaceState) {
            history.replaceState(null, '', pane === '#tab-overview' ? window.location.pathname : pane);
        }
    });

    // Arrow/Home/End move between the tabs of the CURRENT section only and
    // focus the newly selected tab (WAI-ARIA tabs, automatic activation).
    // Capture phase so Bootstrap's document-level handler — which would walk
    // all twelve buttons, hidden ones included — never sees these keys.
    list.addEventListener('keydown', function(ev) {
        const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
        if (keys.indexOf(ev.key) < 0 || !ev.target.classList.contains('page-tab-btn')) return;
        const tabs = [...list.querySelectorAll('.page-tab-btn')].filter(b => !b.parentElement.hidden);
        const i = tabs.indexOf(ev.target);
        if (i < 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        let n = i;
        if (ev.key === 'Home') n = 0;
        else if (ev.key === 'End') n = tabs.length - 1;
        else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') n = (i - 1 + tabs.length) % tabs.length;
        else n = (i + 1) % tabs.length;
        bootstrap.Tab.getOrCreateInstance(tabs[n]).show();
        tabs[n].focus();
    }, true);

    document.querySelectorAll('#statsSections .stats-section-btn').forEach(b => {
        b.addEventListener('click', function() {
            const section = b.dataset.section;
            const target = _lastTabBySection[section] ||
                list.querySelector('.page-tab-btn[data-section="' + section + '"]');
            if (!target) return;
            if (target.classList.contains('active')) { selectStatsSection(section); return; }
            bootstrap.Tab.getOrCreateInstance(target).show();
        });
    });

    // Deep link (/stats/#tab-steps from the Health dashboard) or the default.
    const h = window.location.hash;
    const linked = h ? list.querySelector('[data-bs-target="' + CSS.escape(h) + '"]') : null;
    if (linked) {
        bootstrap.Tab.getOrCreateInstance(linked).show();
    } else {
        const active = list.querySelector('.page-tab-btn.active');
        if (active) { selectStatsSection(active.dataset.section); applyPeriodApplicability(active); syncStatsViewPicker(active); }
    }
}

// ─── Grip & Hang ──────────────────────────────────────────────────────────────

var _gripChart = null, _hangChart = null;

function gripSet(id, v) { var e = document.getElementById(id); if (e) e.textContent = v; }

function updateGripTab(measurements) {
    measurements = measurements || window._measurements || [];
    var grip = measurements.filter(function(m) { return m.Metric === 'grip'; });
    var hang = measurements.filter(function(m) { return m.Metric === 'dead_hang'; });

    var left  = grip.filter(function(m) { return m.Hand === 'left'; });
    var right = grip.filter(function(m) { return m.Hand === 'right'; });
    var gripDates = Array.from(new Set(grip.map(function(m) { return m.Date; }))).sort();
    function series(rows) {
        // Points sit at their real date (x = days since the first), so a
        // seven-week gap reads as one; `d` feeds the tooltip title.
        return rows.slice().sort(function(a, b) { return a.Date < b.Date ? -1 : a.Date > b.Date ? 1 : 0; })
            .map(function(m) { return { x: dayOffset(m.Date, gripDates[0]), y: parseFloat(m.Value), d: m.Date }; });
    }

    if (_gripChart) { _gripChart.destroy(); _gripChart = null; }
    var gripNo = document.getElementById('grip-no-data');
    if (grip.length === 0) {
        if (gripNo) gripNo.style.display = '';
        document.getElementById('grip-chart').parentElement.hidden = true;
        gripSet('grip-left', '–'); gripSet('grip-right', '–');
    } else {
        if (gripNo) gripNo.style.display = 'none';
        document.getElementById('grip-chart').parentElement.hidden = false;
        var lastL = left.length ? parseFloat(left[left.length - 1].Value) : null;
        var lastR = right.length ? parseFloat(right[right.length - 1].Value) : null;
        gripSet('grip-left',  lastL != null ? lastL + ' lb' : '–');
        gripSet('grip-right', lastR != null ? lastR + ' lb' : '–');
        // Left = PUMP ink (≥5.6:1 both themes); right = orange, darkened on
        // the light theme where raw --bs-orange is 1.95:1 on white.
        var cLeft = cssVar('--pump-ink', '#1f66b6'), cRight = seriesInk('--bs-orange', '#f0ad4e');
        var bestL = left.length ? Math.max.apply(null, left.map(function(m) { return parseFloat(m.Value); })) : null;
        var bestR = right.length ? Math.max.apply(null, right.map(function(m) { return parseFloat(m.Value); })) : null;
        var sideTxt = function(side, last, best) {
            return last == null ? side + ' not logged' : side + ' latest ' + summaryNum(last) + ' lb, best ' + summaryNum(best) + ' lb';
        };
        setChartSummary(document.getElementById('grip-chart'), 'Grip strength, ' + summaryRange(gripDates) + ': '
            + sideTxt('left', lastL, bestL) + '; ' + sideTxt('right', lastR, bestR) + '.');
        _gripChart = new Chart(document.getElementById('grip-chart'), {
            type: 'line',
            data: { datasets: [
                // Left and right differ by line style and marker, not hue alone.
                { label: 'Left',  data: series(left),  borderColor: cLeft, backgroundColor: cLeft, pointStyle: 'circle', pointRadius: 4, spanGaps: true, tension: 0.2 },
                { label: 'Right', data: series(right), borderColor: cRight, backgroundColor: cRight, pointStyle: 'rectRot', pointRadius: 5, borderDash: [6, 4], spanGaps: true, tension: 0.2 },
            ] },
            options: { responsive: true, maintainAspectRatio: false,
                plugins: { legend: { display: true, labels: { usePointStyle: true, boxHeight: 8, padding: 14 } },
                    tooltip: { callbacks: { title: function(items) { return items[0] ? fd(items[0].raw.d) : ''; } } } },
                scales: { x: dateAxis(gripDates, 0.5), y: { beginAtZero: false, grid: { display: false }, title: { display: true, text: 'Grip (lb)' } } } }
        });
    }

    if (_hangChart) { _hangChart.destroy(); _hangChart = null; }
    var hangNo = document.getElementById('hang-no-data');
    if (hang.length === 0) {
        if (hangNo) hangNo.style.display = '';
        document.getElementById('hang-chart').parentElement.hidden = true;
        gripSet('hang-latest', '–'); gripSet('hang-best', '–');
    } else {
        if (hangNo) hangNo.style.display = 'none';
        document.getElementById('hang-chart').parentElement.hidden = false;
        var hvals = hang.map(function(m) { return parseFloat(m.Value); });
        gripSet('hang-latest', hvals[hvals.length - 1] + 's');
        gripSet('hang-best', Math.max.apply(null, hvals) + 's');
        var cHang = seriesInk('--bs-success', '#3fb618');
        setChartSummary(document.getElementById('hang-chart'), 'Dead-hang time, '
            + summaryRange(hang.map(function(m) { return m.Date; })) + ': latest ' + summaryNum(hvals[hvals.length - 1])
            + ' seconds, best ' + summaryNum(Math.max.apply(null, hvals)) + ' seconds across ' + plural(hvals.length, 'reading') + '.');
        _hangChart = new Chart(document.getElementById('hang-chart'), {
            type: 'line',
            data: { datasets: [
                { label: 'Dead hang (s)', borderColor: cHang, backgroundColor: cHang, pointRadius: 3, tension: 0.2,
                  data: hang.map(function(m, i) { return { x: dayOffset(m.Date, hang[0].Date), y: hvals[i], d: m.Date }; }) },
            ] },
            options: { responsive: true, maintainAspectRatio: false,
                plugins: { legend: { display: false }, tooltip: { callbacks: { title: function(items) { return items[0] ? fd(items[0].raw.d) : ''; } } } },
                scales: { x: dateAxis(hang.map(function(m) { return m.Date; }), 0.5), y: { beginAtZero: true, grid: { display: false }, title: { display: true, text: 'Dead hang (seconds)' } } } }
        });
    }
}

function saveMeasurement() {
    var status = document.getElementById('m-status');
    var date = document.getElementById('m-date').value;
    if (!date) { status.textContent = 'date is required'; return; }
    var body = {
        Date: date,
        GripLeft:  document.getElementById('m-grip-left').value  || null,
        GripRight: document.getElementById('m-grip-right').value || null,
        DeadHang:  document.getElementById('m-hang').value       || null,
    };
    if (!body.GripLeft && !body.GripRight && !body.DeadHang) { status.textContent = 'enter at least one value'; return; }
    fetch('/api/measurements', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        .then(function(r) {
            if (!r.ok) { return r.json().then(function(j) { status.textContent = (j && j.error) || ('HTTP ' + r.status); }); }
            var modalEl = document.getElementById('logMeasurementModal');
            var inst = bootstrap.Modal.getInstance(modalEl);
            if (inst) inst.hide();
            ['m-grip-left', 'm-grip-right', 'm-hang'].forEach(function(id) { document.getElementById(id).value = ''; });
            return fetch('/api/measurements').then(function(rr) { return rr.json(); }).then(function(ms) {
                window._measurements = ms || [];
                updateGripTab(window._measurements);
            });
        })
        .catch(function(e) { status.textContent = e.message || 'request failed'; });
}
