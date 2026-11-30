// health-charts.js — wearable charts for the Stats tabs (Steps / Heart Rate /
// Sleep / Cardio) and the Overall Health dashboard. Data comes from
// window.healthData (server-aggregated models.HealthStats). Period filtering
// reuses filterByPeriod() from stats.js when present (Stats page); the
// dashboard uses fixed recent windows and works standalone.

var _stepsChart = null, _hrChart = null, _sleepChart = null, _cardioChart = null, _calChart = null;
var _hdSparks = {};

// ─── helpers ────────────────────────────────────────────────────────────────

// Theme colors for charts, resolved from Bootstrap's CSS vars with the
// previous hard-coded hexes as fallbacks. hcAlpha appends an alpha channel
// only when the resolved value is a 6-digit hex.
function hcColor(name, fallback) { return cssVar(name, fallback); }
function hcAlpha(c, a) { return /^#[0-9a-fA-F]{6}$/.test(c) ? c + a : c; }

function hcPrimary() {
    return getComputedStyle(document.documentElement).getPropertyValue('--bs-primary').trim() || '#2780e3';
}
// Solid per-theme series colours, each ≥3:1 against the panel background
// (--bs-body-bg: #fff light, #212529 dark) so bars and lines pass WCAG 1.4.11
// without relying on alpha. Measured ratios, light / dark:
//   deep 8.1 / 3.8 · light 4.0 / 8.2 · rem 5.6 / 5.8 · awake 5.3 / 5.4 · cal 4.5 / 7.1
//   bar 5.2 / 3.8 · ok 5.1 / 7.1 · muted 4.7 / 7.4
// Red (awake) is only a sleep-stage colour, never a tile's series: a red
// sparkline reads as an alarm. Too-few-points sparklines use muted grey.
// Deep and Light stay one hue family but differ strongly in lightness, and
// stacked segments are split by a 1px body-bg border.
const HC_PALETTE = {
    light: { deep: '#1d4f91', light: '#2f80d8', rem: '#7b4fc4', awake: '#c9302c', cal: '#c2570a', bar: '#216dc1', ok: '#2c7f11', muted: '#6c757d' },
    dark:  { deep: '#2f80d8', light: '#8fc1f5', rem: '#b48cf0', awake: '#f0727a', cal: '#f59a4a', bar: '#2f80d8', ok: '#4fc829', muted: '#adb5bd' },
};
function hcPal(key) {
    const t = document.documentElement.getAttribute('data-bs-theme') === 'dark' ? 'dark' : 'light';
    return HC_PALETTE[t][key];
}
function hcBodyBg() { return hcColor('--bs-body-bg', '#ffffff'); }
function hcDestroy(c) { if (c) { c.clear(); c.destroy(); } return null; }
function hcData(key) { return (window.healthData && window.healthData[key]) ? window.healthData[key] : []; }
function hcByPeriod(series, period) {
    if (typeof filterByPeriod === 'function') return filterByPeriod(series || [], period);
    return series || [];
}
function hcSetText(id, txt) { const el = document.getElementById(id); if (el) el.textContent = txt; }
function hcLast(series, n) { return series.slice(Math.max(0, series.length - n)); }
function hcMean(vals) { return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0; }

// 7-point trailing rolling average over a numeric array (nulls for the warm-up).
function hcRollingAvg(vals, win) {
    return vals.map((_, i) => {
        if (i < win - 1) return null;
        let s = 0; for (let k = i - win + 1; k <= i; k++) s += vals[k];
        return Math.round(s / win);
    });
}

// fmtDur turns minutes into "7h 12m" / "48m".
// hcShortDate renders "YYYY-MM-DD" in the app's one date style via
// common.js fmtDate ("Nov 24", or "Nov 24, 2025" outside this year); the
// local fallback only runs if common.js is older than this file.
// hcFillDays returns the readings with an empty slot for each day that has
// none, so a bar chart's category axis keeps time: days without data show
// as gaps instead of the bars either side sitting together.
function hcFillDays(data) {
    if (!data.length) return data;
    const sorted = data.slice().sort((a, b) => a.Date < b.Date ? -1 : a.Date > b.Date ? 1 : 0);
    const byDate = new Map(sorted.map(d => [d.Date, d]));
    const day = s => { const p = s.split('-').map(Number); return Date.UTC(p[0], p[1] - 1, p[2]); };
    const iso = t => new Date(t).toISOString().slice(0, 10);
    const out = [];
    for (let t = day(sorted[0].Date), end = day(sorted[sorted.length - 1].Date); t <= end; t += 86400000) {
        const k = iso(t);
        out.push(byDate.get(k) || { Date: k, missing: true });
    }
    return out;
}

function hcShortDate(s) {
    if (typeof fmtDate === 'function') return fmtDate(s);
    const p = String(s || '').split('-').map(Number);
    if (p.length !== 3 || !p[0]) return s || '';
    return MONTH_SHORT[p[1] - 1] + ' ' + p[2];
}

function hcFmtDur(min) {
    const h = Math.floor(min / 60), m = Math.round(min % 60);
    return h > 0 ? (h + 'h ' + m + 'm') : (m + 'm');
}

// hcDelta builds a "▲3 lb vs 7-day avg" delta vs a baseline. lowerBetter
// flips the judgement (e.g. resting HR going down is good). Direction is
// carried by the glyph AND by visually-hidden words; colour only adds the
// good/bad reading. opts: { decimals, context } — context is the visible
// "vs …" phrase so the comparison is never ambiguous.
const HC_GOOD = 'var(--bs-success-text-emphasis, #75b798)';
const HC_BAD = 'var(--pump-danger-ink, #ff6b85)';
const HC_FLAT = 'var(--bs-secondary-color)';
function hcDelta(id, cur, base, lowerBetter, suffix, opts) {
    const el = document.getElementById(id);
    if (!el) return;
    opts = opts || {};
    el.removeAttribute('aria-label');
    if (base == null || cur == null || !isFinite(base) || base === 0) { el.textContent = ''; return; }
    const dec = opts.decimals || 0;
    const f = Math.pow(10, dec);
    const d = Math.round((cur - base) * f) / f;
    const good = lowerBetter ? d < 0 : d > 0;
    const glyph = d > 0 ? '▲' : (d < 0 ? '▼' : '—');
    const word = d > 0 ? 'Up' : (d < 0 ? 'Down' : 'Unchanged');
    const amt = d === 0 ? '' : (Math.abs(d).toFixed(dec) + (suffix || ''));
    el.textContent = '';
    const g = document.createElement('span'); g.setAttribute('aria-hidden', 'true'); g.textContent = glyph + ' ';
    const sr = document.createElement('span'); sr.className = 'visually-hidden';
    sr.textContent = word + (d === 0 ? '' : (good ? ' (better) ' : ' (worse) '));
    el.append(g, sr, amt + (opts.context ? ' ' + opts.context : ''));
    el.style.color = d === 0 ? HC_FLAT : (good ? HC_GOOD : HC_BAD);
}

// hcNeutral shows plain, uncoloured context instead of a judgement — used for
// running totals (today's steps/calories) where a partial day would otherwise
// be "down" against full days every morning.
function hcNeutral(id, txt) {
    const el = document.getElementById(id);
    if (!el) return;
    el.removeAttribute('aria-label');
    el.textContent = txt;
    el.style.color = HC_FLAT;
}

// hcAsOf labels a tile's reading with its date and dims the tile when the
// reading is older than HC_STALE_DAYS, so an old value never reads as current.
const HC_STALE_DAYS = 7;
// hcAgeDays is how many whole days before the server's "today" dateStr is.
function hcAgeDays(dateStr) {
    const today = window._serverDate ? parseDateStr(window._serverDate) : new Date();
    return Math.round((today - parseDateStr(dateStr)) / 864e5);
}
// hcCaption overwrites a tile's as-of line with fixed text (e.g. "No readings
// yet"), for tiles that show no value rather than a dated one.
function hcCaption(valId, text) {
    const val = document.getElementById(valId);
    const panel = val ? val.closest('.panel') : null;
    const note = panel ? panel.querySelector('.health-asof') : null;
    if (note) note.textContent = text;
}
function hcAsOf(valId, dateStr) {
    const val = document.getElementById(valId);
    const panel = val ? val.closest('.panel') : null;
    const note = panel ? panel.querySelector('.health-asof') : null;
    if (!panel || !note || !dateStr) return;
    const age = hcAgeDays(dateStr);
    const stale = age > HC_STALE_DAYS;
    panel.classList.toggle('is-stale', stale);
    note.textContent = age <= 0 ? 'Today' : (age === 1 ? 'Yesterday' : 'As of ' + hcShortDate(dateStr)) +
        (stale ? ' · no recent reading' : '');
}

// Fewer readings than this and a line would imply a trend the data can't
// support: draw the points alone and say so.
const HC_MIN_TREND = 3;

// hcSpark draws a tiny axis-less sparkline (dashboard tiles). With fewer
// than HC_MIN_TREND points it draws dots only and writes a note into
// #<id>-note (when present) instead of implying a trend.
//
// opts.discrete draws counts (sets per week) as bars from a zero baseline
// instead of a smoothed line, so each value reads as a whole number and an
// empty week shows as an empty slot rather than a curve dipping through it.
function hcSpark(id, vals, color, opts) {
    const ctx = document.getElementById(id);
    if (!ctx) return;
    _hdSparks[id] = hcDestroy(_hdSparks[id]);
    const note = document.getElementById(id + '-note');
    if (note) note.textContent = '';
    if (!vals || !vals.length) { if (note) note.textContent = 'No data yet.'; return; }
    if (opts && opts.discrete) {
        const bc = color || hcPrimary();
        _hdSparks[id] = new Chart(ctx, {
            type: 'bar',
            data: { labels: vals.map((_, i) => i), datasets: [{ data: vals, backgroundColor: bc, borderRadius: 2, categoryPercentage: 0.9, barPercentage: 0.8 }] },
            options: {
                responsive: true, maintainAspectRatio: false,
                plugins: { legend: { display: false }, tooltip: { enabled: false } },
                scales: { x: { display: false }, y: { display: false, beginAtZero: true } },
            }
        });
        return;
    }
    const sparse = vals.length < HC_MIN_TREND;
    if (sparse && note) note.textContent = vals.length + (vals.length === 1 ? ' reading' : ' readings') + ', not enough for a trend yet.';
    // Too few points for a trend: neutral grey dots, so a couple of readings
    // can't read as a warning whatever the tile's own colour is.
    const c = sparse ? hcPal('muted') : (color || hcPrimary());
    _hdSparks[id] = new Chart(ctx, {
        type: 'line',
        data: { labels: vals.map((_, i) => i), datasets: [{
            data: vals, borderColor: c, borderWidth: 2,
            backgroundColor: sparse ? c : hcAlpha(c, '18'), fill: !sparse,
            showLine: !sparse, pointRadius: sparse ? 4 : 0, tension: 0.35,
        }] },
        options: {
            responsive: true, maintainAspectRatio: false,
            plugins: { legend: { display: false }, tooltip: { enabled: false } },
            scales: { x: { display: false, offset: sparse }, y: { display: false, grace: sparse ? '50%' : 0 } },
            elements: { line: { capBezierPoints: true } },
        }
    });
}

const hcAxisOpts = {
    x: { grid: { display: false }, ticks: { maxRotation: 45, font: { size: 12 }, autoSkip: true, maxTicksLimit: 12 } },
    yCount: (title, suffix) => ({
        beginAtZero: true, grid: { display: false },
        title: { display: true, text: title, font: { size: 12 }, color: hcColor('--bs-secondary-color', '#adb5bd') },
        ticks: { callback(v) { return hcThousands(v) + (suffix || ''); } }
    }),
};

// ─── Steps tab ──────────────────────────────────────────────────────────────

function renderStepsTab(period) {
    const all = hcData('DailySteps');
    const today = window._serverDate;
    const todayRow = all.find(d => d.Date === today);
    // No row for today is "not synced", not a zero-step day (as on Health).
    hcSetText('steps-today', todayRow ? hcThousands(todayRow.Value) : '–');

    const data = hcByPeriod(all, period);
    // Avg / best track the selected period, matching the chart below.
    const vals0 = data.map(d => d.Value);
    hcSetText('steps-avg', vals0.length ? hcThousands(hcMean(vals0)) : '–');
    // Named for its window, so it isn't read as the Health card's "7 days
    // before today" average: through today only when today has synced.
    const lastDay = data.length ? data[data.length - 1].Date : '';
    hcSetText('steps-avg-label', !lastDay ? 'Avg / day' : lastDay === today ? 'Avg / day, incl. today'
        : 'Avg / day, to ' + (typeof fmtDate === 'function' ? fmtDate(lastDay) : lastDay));
    hcSetText('steps-best', vals0.length ? hcThousands(Math.max(...vals0)) : '–');

    const canvas = document.getElementById('steps-chart');
    const noData = document.getElementById('steps-no-data');
    if (!data.length) { if (canvas) canvas.style.display = 'none'; if (noData) noData.style.display = 'block'; _stepsChart = hcDestroy(_stepsChart); hcSummary('steps-chart', 'Daily steps', [], hcFmtInt); return; }
    if (canvas) canvas.style.display = ''; if (noData) noData.style.display = 'none';

    const labels = data.map(d => hcShortDate(d.Date)), vals = data.map(d => Math.round(d.Value));
    hcSummary('steps-chart', 'Daily steps', data.map(d => ({ Date: d.Date, v: d.Value })), hcFmtInt);
    _stepsChart = hcDestroy(_stepsChart);
    _stepsChart = new Chart(canvas, {
        data: {
            labels, datasets: [
                { type: 'bar', label: 'Steps', data: vals, backgroundColor: hcPal('bar'), borderRadius: 4, order: 2 },
                { type: 'line', label: '7-day avg', data: hcRollingAvg(vals, 7), borderColor: hcColor('--bs-secondary-color', '#888'), borderWidth: 2, pointRadius: 0, tension: 0.3, order: 1 },
            // No legend entry for an average with nothing to draw (fewer
            // than 7 days in the range).
            // (A line needs two points to show at all.)
            ].filter(ds => ds.type !== 'line' || ds.data.filter(v => v != null && !Number.isNaN(v)).length >= 2)
        },
        options: { responsive: true, aspectRatio: hcAspect(), scales: { x: hcAxisOpts.x, y: hcAxisOpts.yCount('Steps') }, plugins: { legend: { display: true, position: 'top', labels: { boxWidth: 12, font: { size: 12 } } } } }
    });
}

// hcSummary writes a one-sentence text alternative for a tab chart into the
// visually-hidden element its canvas points at (aria-describedby, else
// #<canvasId>-summary). rows are {Date, v} oldest-first; fmt formats a value.
// Trend compares the mean of the last third with the first third (±5% = flat).
function hcSummary(canvasId, what, rows, fmt, unit) {
    unit = unit || 'day';
    const canvas = document.getElementById(canvasId);
    const ref = canvas && canvas.getAttribute('aria-describedby');
    const el = (ref && document.getElementById(ref.split(/\s+/)[0])) || document.getElementById(canvasId + '-summary');
    if (!el) return;
    if (!rows || !rows.length) { el.textContent = what + ': no data for this period.'; return; }
    const vals = rows.map(r => r.v);
    let trend = '';
    if (vals.length >= 6) {
        const k = Math.floor(vals.length / 3);
        const a = hcMean(vals.slice(0, k)), b = hcMean(vals.slice(-k));
        const d = a ? (b - a) / a : 0;
        trend = d > 0.05 ? ', trending up' : (d < -0.05 ? ', trending down' : ', holding steady');
    }
    const span = rows.length === 1 ? hcShortDate(rows[0].Date)
        : hcShortDate(rows[0].Date) + ' to ' + hcShortDate(rows[rows.length - 1].Date);
    el.textContent = what + ', ' + span + ' (' + rows.length + ' ' + unit + (rows.length === 1 ? '' : 's') + '): average ' +
        fmt(hcMean(vals)) + ', latest ' + fmt(vals[vals.length - 1]) + trend + '.';
}
// hcThousands formats a whole number with comma thousands separators by hand:
// Number#toLocaleString spins up Intl, which is slow on the first paint.
function hcThousands(v) {
    const n = Math.round(Number(v) || 0);
    const s = String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return n < 0 ? '-' + s : s;
}
const hcFmtInt = v => hcThousands(v);

// hcAspect gives the wearable tab charts a taller shape on a phone, where
// Chart.js's default 2:1 squeezes a week of bars into a thin strip.
function hcAspect() { return window.innerWidth < 576 ? 1.25 : 2; }

// ─── Heart Rate tab ─────────────────────────────────────────────────────────

function renderHRTab(period) {
    const resting = hcData('RestingHR');
    const latestRow = resting.length ? resting[resting.length - 1] : null;
    const latest = latestRow ? latestRow.Value : null;
    hcSetText('hr-resting', latest != null ? Math.round(latest) : '–');
    // Date the latest reading, and dim the tile once it's over a week old —
    // a stale value must not read as current. The 7-day average is a true
    // calendar window ending today, so it goes blank when the band is silent.
    const today = window._serverDate || todayStr();
    const weekAgo = (() => { const d = parseDateStr(today); d.setDate(d.getDate() - 7); return localDateStr(d); })();
    const fmt = typeof fmtDate === 'function' ? fmtDate : (x => x);
    hcSetText('hr-resting-asof', latestRow ? 'as of ' + fmt(latestRow.Date) : '');
    const tile = document.getElementById('hr-resting-tile');
    if (tile) tile.classList.toggle('is-stale', !!latestRow && latestRow.Date < weekAgo);
    const last7 = resting.filter(d => d.Date > weekAgo && d.Date <= today).map(d => d.Value);
    hcSetText('hr-resting-avg', last7.length ? Math.round(hcMean(last7)) : '–');
    const dailyAll = hcData('DailyHR');
    const todayHR = dailyAll.find(d => d.Date === window._serverDate);
    hcSetText('hr-range', todayHR ? (Math.round(todayHR.Min) + '–' + Math.round(todayHR.Max)) : '–');

    const r = hcByPeriod(resting, period);
    const dh = hcByPeriod(dailyAll, period);
    const canvas = document.getElementById('hr-chart');
    const noData = document.getElementById('hr-no-data');
    // A single daily reading and no resting ones draws nothing visible (the
    // band and average need two points): say what there is instead.
    if (!r.length && dh.length === 1) {
        const one = dh[0];
        if (noData) noData.textContent = 'Only one heart-rate reading in this period: ' + fmt(one.Date) + ', avg ' + Math.round(one.Avg) + ' bpm.';
        if (canvas) canvas.style.display = 'none'; if (noData) noData.style.display = 'block'; _hrChart = hcDestroy(_hrChart); hcSummary('hr-chart', 'Resting heart rate in bpm', [], hcFmtInt); return;
    }
    if (!r.length && !dh.length) {
        // Say when the last reading was (or that none ever came), not a guess.
        const lastAny = resting.concat(dailyAll).map(d => d.Date).sort().pop();
        if (noData) noData.textContent = lastAny
            ? 'No heart-rate readings in this period. The last one was on ' + fmt(lastAny) + '.'
            : 'No heart-rate readings yet: your tracker hasn\'t sent any.';
        if (canvas) canvas.style.display = 'none'; if (noData) noData.style.display = 'block'; _hrChart = hcDestroy(_hrChart); hcSummary('hr-chart', 'Resting heart rate in bpm', [], hcFmtInt); return; }
    if (canvas) canvas.style.display = ''; if (noData) noData.style.display = 'none';

    // Union of dates so the resting line and the min/max band align.
    // Keyed on the raw dates; only the displayed axis labels are formatted.
    const days = dh.length ? dh.map(d => d.Date) : r.map(d => d.Date);
    const labels = days.map(hcShortDate);
    const restMap = {}; r.forEach(d => restMap[d.Date] = Math.round(d.Value));
    // The summary reads what the chart draws: resting readings, or the daily
    // averages when there are none.
    if (r.length) hcSummary('hr-chart', 'Resting heart rate in bpm', r.map(d => ({ Date: d.Date, v: d.Value })), hcFmtInt);
    else hcSummary('hr-chart', 'Average heart rate in bpm', dh.map(d => ({ Date: d.Date, v: d.Avg })), hcFmtInt);
    // Readings more than a week apart aren't joined by a line (a straight
    // line across months would read as a trend that was never measured).
    const dayNum = s => Math.round(parseDateStr(s).getTime() / 864e5);
    const gapAt = c => dayNum(days[c.p1DataIndex]) - dayNum(days[c.p0DataIndex]) > 7;
    // Lines and the min–max band's fill both break across the gap.
    const hrGapSeg = { borderColor: c => (gapAt(c) ? 'transparent' : undefined), backgroundColor: c => (gapAt(c) ? 'transparent' : undefined) };
    _hrChart = hcDestroy(_hrChart);
    _hrChart = new Chart(canvas, {
        data: {
            labels, datasets: [
                // Labelled "Range" in the legend, with the band's own colour as its swatch.
                { type: 'line', label: 'Range', data: dh.map(d => Math.round(d.Max)), borderColor: 'transparent', backgroundColor: hcPrimary() + '40', pointRadius: 0, fill: '+1', order: 3, segment: hrGapSeg },
                { type: 'line', label: 'Min', data: dh.map(d => Math.round(d.Min)), borderColor: 'transparent', backgroundColor: hcPrimary() + '18', pointRadius: 0, fill: false, order: 3 },
                { type: 'line', label: 'Avg', data: dh.map(d => Math.round(d.Avg)), borderColor: hcColor('--bs-secondary-color', '#888'), borderWidth: 1.5, pointRadius: dh.length < 3 ? 3 : 0, tension: 0.3, order: 2, segment: hrGapSeg },
                { type: 'line', label: 'Resting', data: days.map(l => restMap[l] != null ? restMap[l] : null), borderColor: hcPrimary(), backgroundColor: hcPrimary(), borderWidth: 2.5, pointRadius: r.length < HC_MIN_TREND ? 4 : 2, showLine: r.length >= HC_MIN_TREND, tension: 0.3, spanGaps: true, order: 1, segment: hrGapSeg },
            ]
        },
        options: { responsive: true, aspectRatio: hcAspect(), scales: { x: hcAxisOpts.x, y: { beginAtZero: false, grid: { display: false }, title: { display: true, text: 'Heart Rate (bpm)', font: { size: 12 }, color: hcColor('--bs-secondary-color', '#adb5bd') } } }, plugins: { legend: { display: true, position: 'top', labels: { boxWidth: 12, font: { size: 12 }, filter: i => i.text !== 'Min' } },
            // The band's top edge is the day's max (the legend calls the band "Range").
            tooltip: { callbacks: { label: c => (c.dataset.label === 'Range' ? 'Max' : c.dataset.label) + ': ' + c.formattedValue + ' bpm' } } } }
    });
}

// ─── Sleep tab ──────────────────────────────────────────────────────────────

function renderSleepTab(period) {
    const all = hcData('Sleep');
    const last = all.length ? all[all.length - 1] : null;
    hcSetText('sleep-last', last ? hcFmtDur(last.Minutes) : '–');
    // "Last night" only when it is; otherwise the night it was.
    hcSetText('sleep-last-label', !last || last.Date === window._serverDate ? 'Last night' : 'Night of ' + hcShortDate(last.Date));
    hcSetText('sleep-bedtime', last && last.Bedtime ? last.Bedtime : '–');
    hcSetText('sleep-waketime', last && last.WakeTime ? last.WakeTime : '–');

    const data = hcByPeriod(all, period);
    // Avg nightly sleep and deep-share track the selected period.
    hcSetText('sleep-avg', data.length ? hcFmtDur(hcMean(data.map(d => d.Minutes))) : '–');
    const periodMin = data.reduce((a, d) => a + d.Minutes, 0);
    const periodDeep = data.reduce((a, d) => a + d.Deep, 0);
    const deepPct = periodMin > 0 ? Math.round(100 * periodDeep / periodMin) : null;
    hcSetText('sleep-deep', deepPct != null && deepPct > 0 ? deepPct + '%' : '–');

    const canvas = document.getElementById('sleep-chart');
    const noData = document.getElementById('sleep-no-data');
    if (!data.length) { if (canvas) canvas.style.display = 'none'; if (noData) noData.style.display = 'block'; _sleepChart = hcDestroy(_sleepChart); hcSummary('sleep-chart', 'Nightly sleep', [], hcFmtDur); return; }
    if (canvas) canvas.style.display = ''; if (noData) noData.style.display = 'none';

    const hasStages = data.some(d => (d.Deep + d.Light + d.REM + d.Awake) > 0);
    // Nights with no reading keep their place on the axis (an empty slot).
    const days = hcFillDays(data);
    const labels = days.map(d => hcShortDate(d.Date));
    const hrs = (d, k) => d.missing ? null : +(d[k] / 60).toFixed(2);
    let datasets;
    if (hasStages) {
        const seg = { borderColor: hcBodyBg(), borderWidth: 1, borderSkipped: false };
        datasets = [
            Object.assign({ label: 'Deep', data: days.map(d => hrs(d, 'Deep')), backgroundColor: hcPal('deep') }, seg),
            Object.assign({ label: 'Light', data: days.map(d => hrs(d, 'Light')), backgroundColor: hcPal('light') }, seg),
            Object.assign({ label: 'REM', data: days.map(d => hrs(d, 'REM')), backgroundColor: hcPal('rem') }, seg),
            Object.assign({ label: 'Awake', data: days.map(d => hrs(d, 'Awake')), backgroundColor: hcPal('awake') }, seg),
        ];
    } else {
        datasets = [{ label: 'Sleep', data: days.map(d => hrs(d, 'Minutes')), backgroundColor: hcPal('deep'), borderRadius: 4 }];
    }
    hcSummary('sleep-chart', 'Nightly sleep', data.map(d => ({ Date: d.Date, v: d.Minutes })), hcFmtDur);
    _sleepChart = hcDestroy(_sleepChart);
    _sleepChart = new Chart(canvas, {
        type: 'bar',
        data: { labels, datasets },
        options: {
            aspectRatio: hcAspect(),
            responsive: true,
            scales: { x: Object.assign({ stacked: true }, hcAxisOpts.x), y: { stacked: true, beginAtZero: true, grid: { display: false }, title: { display: true, text: 'Hours', font: { size: 12 }, color: hcColor('--bs-secondary-color', '#adb5bd') }, ticks: { callback(v) { return v + 'h'; } } } },
            plugins: {
                legend: { display: hasStages, position: 'top', labels: { boxWidth: 12, font: { size: 12 } } },
                // Hovering a bar shows every stage at that night plus the total.
                tooltip: {
                    mode: 'index', intersect: false,
                    itemSort(a, b) { return b.datasetIndex - a.datasetIndex; },
                    callbacks: {
                        title(items) { return items.length ? items[0].label : ''; },
                        label(c) { return c.dataset.label + ': ' + hcFmtDur(c.raw * 60); },
                        footer(items) {
                            if (!items.length) return '';
                            const n = days[items[0].dataIndex];
                            if (!n || n.missing) return '';
                            const lines = [];
                            if (n.Bedtime) lines.push('Asleep ' + n.Bedtime);
                            if (n.WakeTime) lines.push('Woke ' + n.WakeTime);
                            lines.push('Total sleep: ' + hcFmtDur(n.Minutes));
                            return lines;
                        }
                    }
                }
            }
        }
    });
}

// ─── Cardio tab ─────────────────────────────────────────────────────────────

function renderCardioTab(period) {
    renderActiveCalories(period);

    const data = hcByPeriod(hcData('Cardio'), period);
    hcSetText('cardio-count', data.length);
    hcSetText('cardio-mins', Math.round(data.reduce((a, b) => a + b.Minutes, 0)).toLocaleString());
    const km = data.reduce((a, b) => a + b.Meters, 0) / 1000;
    hcSetText('cardio-dist', km > 0 ? km.toFixed(1) + ' km' : '–');

    const canvas = document.getElementById('cardio-chart');
    const noData = document.getElementById('cardio-no-data');
    const list = document.getElementById('cardio-list');
    if (!data.length) {
        if (canvas) canvas.style.display = 'none';
        if (noData) noData.style.display = 'block';
        if (list) list.innerHTML = '';
        _cardioChart = hcDestroy(_cardioChart);
        hcSummary('cardio-chart', 'Cardio sessions', [], hcFmtDur, 'session');
        return;
    }
    if (canvas) canvas.style.display = ''; if (noData) noData.style.display = 'none';

    hcSummary('cardio-chart', 'Cardio sessions', data.map(d => ({ Date: d.Date, v: d.Minutes })), hcFmtDur, 'session');
    _cardioChart = hcDestroy(_cardioChart);
    _cardioChart = new Chart(canvas, {
        type: 'bar',
        data: { labels: data.map(d => hcShortDate(d.Date)), datasets: [{ label: 'Minutes', data: data.map(d => Math.round(d.Minutes)), backgroundColor: hcPal('bar'), borderRadius: 4 }] },
        options: { responsive: true, aspectRatio: hcAspect(), scales: { x: hcAxisOpts.x, y: hcAxisOpts.yCount('Minutes') }, plugins: { legend: { display: false }, tooltip: { callbacks: { label(c) { return data[c.dataIndex].Type + ': ' + hcFmtDur(c.raw); } } } } }
    });

    if (list) {
        const rows = data.slice().reverse().slice(0, 12).map(s => {
            const dist = s.Meters > 0 ? (s.Meters / 1000).toFixed(2) + ' km' : '–';
            return `<tr><td class="ps-3 text-nowrap">${escapeHtml(hcShortDate(s.Date))}</td><td>${escapeHtml(s.Type)}</td><td>${hcFmtDur(s.Minutes)}</td><td>${dist}</td></tr>`;
        }).join('');
        list.innerHTML = rows;
    }
}

// renderActiveCalories draws the daily active-energy chart + tiles on the
// Cardio tab. Separate from cardio sessions: this is daily total active kcal
// (Health Connect ActiveCaloriesBurned), present even when no workout sessions
// are recorded.
function renderActiveCalories(period) {
    const all = hcData('ActiveCalories');
    const todayRow = all.find(d => d.Date === window._serverDate);
    hcSetText('cal-today', todayRow ? hcThousands(todayRow.Value) : '–');

    const data = hcByPeriod(all, period);
    hcSetText('cal-avg', data.length ? hcThousands(hcMean(data.map(d => d.Value))) : '–');

    const canvas = document.getElementById('cal-chart');
    const noData = document.getElementById('cal-no-data');
    if (!data.length) {
        if (canvas) canvas.style.display = 'none';
        if (noData) noData.style.display = 'block';
        _calChart = hcDestroy(_calChart);
        hcSummary('cal-chart', 'Daily active calories in kcal', [], hcFmtInt);
        return;
    }
    if (canvas) canvas.style.display = ''; if (noData) noData.style.display = 'none';

    hcSummary('cal-chart', 'Daily active calories in kcal', data.map(d => ({ Date: d.Date, v: d.Value })), hcFmtInt);
    _calChart = hcDestroy(_calChart);
    _calChart = new Chart(canvas, {
        type: 'bar',
        // Days with no reading keep their place on the axis.
        data: (() => { const days = hcFillDays(data); return { labels: days.map(d => hcShortDate(d.Date)), datasets: [{ label: 'Active kcal', data: days.map(d => d.missing ? null : Math.round(d.Value)), backgroundColor: hcPal('cal'), borderRadius: 4 }] }; })(),
        options: { responsive: true, aspectRatio: hcAspect(), scales: { x: hcAxisOpts.x, y: hcAxisOpts.yCount('kcal') }, plugins: { legend: { display: false } } }
    });
}

// ─── Overall Health dashboard ─────────────────────────────────────────────────

// hdSpark queues a dashboard sparkline instead of drawing it inline: building
// six Chart.js instances back to back was one ~470 ms long task on a slow
// phone. Empty series draw at once (just a note); tiles on screen draw first,
// one per task, and off-screen tiles wait for idle time.
const _hdQueue = { now: [], idle: [] };
function hdSpark(id, vals, color, opts) {
    if (!vals || !vals.length) { hcSpark(id, vals, color, opts); return; }
    const el = document.getElementById(id);
    const r = el ? el.getBoundingClientRect() : null;
    const onScreen = r && r.top < window.innerHeight && r.bottom > 0;
    (onScreen ? _hdQueue.now : _hdQueue.idle).push(() => hcSpark(id, vals, color, opts));
}
function hdDrainSparks() {
    const idle = window.requestIdleCallback || (cb => setTimeout(cb, 50));
    const step = () => {
        const job = _hdQueue.now.shift();
        if (job) { job(); setTimeout(step, 0); return; }
        const later = _hdQueue.idle.shift();
        if (later) { later(); idle(step); }
    };
    setTimeout(step, 0);
}

function renderHealthDashboard() {
    // Body weight (window._allWeight: [{Date, Weight}], oldest-first).
    const w = (window._allWeight || []).map(r => ({ Date: r.Date, Value: parseFloat(r.Weight) }));
    if (w.length) {
        const cur = w[w.length - 1].Value;
        hcSetText('hd-weight-val', cur.toFixed(1));
        hcAsOf('hd-weight-val', w[w.length - 1].Date);
        const baseRow = w.length > 1 ? w[Math.max(0, w.length - 30)] : null;
        hcDelta('hd-weight-delta', cur, baseRow ? baseRow.Value : null, true, ' lb',
            { decimals: 1, context: baseRow ? 'since ' + hcShortDate(baseRow.Date) : '' });
        hdSpark('hd-weight-spark', hcLast(w, 30).map(d => d.Value));
    } else { hcSetText('hd-weight-val', '–'); hdSpark('hd-weight-spark', []); }

    // Steps today + 30-day sparkline.
    // Steps and active calories today. Both are running totals: today's value
    // with the full-day average of the past week (calendar days, not the last
    // N rows) as neutral context. A feed with no reading for HC_STALE_DAYS
    // shows a dash and when it last reported, not "0 so far" as if live.
    hdDailyTile('DailySteps', 'hd-steps', null);
    hdDailyTile('ActiveCalories', 'hd-cal', hcPal('cal'));

    // Resting HR.
    // A resting HR is a "now" number: once the newest reading is older than
    // HC_STALE_DAYS the tile shows no value at all (not an old one dressed as
    // current) and names when the last reading was. The sparkline stays, as
    // history.
    const rhr = hcData('RestingHR');
    const rhrLast = rhr.length ? rhr[rhr.length - 1] : null;
    const rhrStale = rhrLast && hcAgeDays(rhrLast.Date) > HC_STALE_DAYS;
    if (rhrStale) {
        // Same treatment as Stats › Heart Rate: the last value, dimmed, with
        // its date and "no recent reading" (hcAsOf marks the tile stale).
        hcSetText('hd-hr-val', Math.round(rhrLast.Value));
        hcNeutral('hd-hr-delta', '');
        hcAsOf('hd-hr-val', rhrLast.Date);
        hdSpark('hd-hr-spark', hcLast(rhr, 30).map(d => d.Value), hcPal('bar'));
    } else if (rhr.length) {
        const cur = rhrLast.Value;
        hcSetText('hd-hr-val', Math.round(cur));
        hcAsOf('hd-hr-val', rhrLast.Date);
        // Baseline = the readings before the latest one; with too few there
        // is nothing honest to compare against.
        const prior = hcLast(rhr.slice(0, -1), 7).map(d => d.Value);
        if (prior.length >= HC_MIN_TREND - 1) {
            hcDelta('hd-hr-delta', cur, hcMean(prior), true, '', { context: 'vs ' + prior.length + '-day avg' });
        } else { hcNeutral('hd-hr-delta', ''); }
        hdSpark('hd-hr-spark', hcLast(rhr, 30).map(d => d.Value), hcPal('bar'));
    } else {
        hcSetText('hd-hr-val', '–');
        hdSpark('hd-hr-spark', []);
        // Same wording as Stats › Heart Rate: when the tracker last sent any.
        const anyHR = hcData('DailyHR').map(d => d.Date).sort().pop();
        hcCaption('hd-hr-val', anyHR ? 'No resting HR yet · last heart-rate reading ' + hcShortDate(anyHR) : 'No readings yet');
        // The caption says it; the sparkline's own "No data yet." would repeat it.
        hcSetText('hd-hr-spark-note', '');
    }

    // Sleep last night.
    const sleep = hcData('Sleep');
    if (sleep.length) {
        const last = sleep[sleep.length - 1];
        hcSetText('hd-sleep-val', hcFmtDur(last.Minutes));
        hcSetText('hd-sleep-label', last.Date === window._serverDate ? 'Sleep Last Night' : 'Sleep · night of ' + hcShortDate(last.Date));
        hcAsOf('hd-sleep-val', last.Date);
        // Same window as Stats' "Last 7 days": today and the 6 days before.
        const wk = sleep.filter(d => hcAgeDays(d.Date) <= 6).map(d => d.Minutes);
        hcSetText('hd-sleep-sub', wk.length ? 'avg ' + hcFmtDur(hcMean(wk)) + ', last 7 days' : '');
        hdSpark('hd-sleep-spark', hcLast(sleep, 30).map(d => d.Minutes / 60), hcPal('rem'));
    } else { hcSetText('hd-sleep-val', '–'); hdSpark('hd-sleep-spark', []); }

    // Training over the last 7 days + training-day frequency, summarized server-side
    // (health.go summarizeTraining) so the page doesn't inline every set.
    // Frequency, not a consecutive-day streak: rest days are part of the
    // plan, and this matches the workout page's "N/7 last 7 days".
    const tr = window._training || { Last7: [], WeekSets: 0, TrainedDays: 0, PrevTrainedDays: 0, Weekly: [] };
    hcSetText('hd-train-val', tr.WeekSets);
    hcSetText('hd-train-sub', 'Chart: sets per week, last 12 weeks');
    hcSetText('hd-freq-val', tr.TrainedDays);
    // Context: average training days per week over the previous 4 weeks.
    hcSetText('hd-freq-sub', tr.PrevTrainedDays ? ('avg ' + (tr.PrevTrainedDays / 4).toFixed(1) + '/wk before') : '');
    const week = document.getElementById('hd-freq-week');
    if (week) {
        week.innerHTML = '';
        const days = tr.Last7 || [];
        days.forEach((d, i) => {
            const dot = document.createElement('span');
            const dt = parseDateStr(d.Date);
            dot.className = 'health-day' + (d.Sets ? ' is-on' : '') + (i === days.length - 1 ? ' is-today' : '');
            dot.textContent = DAY_SHORT[dt.getDay()][0];
            dot.title = DAY_LONG[dt.getDay()] + ': ' + (d.Sets ? d.Sets + (d.Sets === 1 ? ' set' : ' sets') : 'rest');
            week.appendChild(dot);
        });
        // Read left to right, oldest first, ending on today.
        const ends = document.getElementById('hd-freq-ends');
        if (ends) ends.hidden = !days.length;
    }

    // Weekly set counts for the last 12 Monday-start weeks, zero weeks
    // included so a training gap shows as a dip rather than vanishing.
    hdSpark('hd-train-spark', (tr.Weekly || []).map(w => w.Sets), hcPal('ok'), { discrete: true });
    hdDrainSparks();
}

// hdDailyTile fills a running-total tile (steps, active calories).
function hdDailyTile(key, id, color) {
    const rows = hcData(key);
    if (!rows.length) { hcSetText(id + '-val', '–'); hdSpark(id + '-spark', []); return; }
    const last = rows[rows.length - 1];
    const spark = hcLast(rows, 30).map(d => d.Value);
    if (hcAgeDays(last.Date) > HC_STALE_DAYS) {
        hcSetText(id + '-val', '–');
        hcNeutral(id + '-delta', '');
        hcAsOf(id + '-val', last.Date);
        hcCaption(id + '-val', 'No reading since ' + hcShortDate(last.Date));
        hdSpark(id + '-spark', spark, color || undefined);
        return;
    }
    const todayRow = rows.find(d => d.Date === window._serverDate);
    const past = rows.filter(d => d.Date !== window._serverDate && hcAgeDays(d.Date) <= 7).map(d => d.Value);
    const avg = past.length ? 'avg ' + hcThousands(hcMean(past)) + '/day over the 7 days before today' : '';
    hcAsOf(id + '-val', last.Date);
    if (todayRow) {
        hcSetText(id + '-val', hcThousands(todayRow.Value));
        hcNeutral(id + '-delta', avg ? 'so far · ' + avg : 'so far today');
    } else {
        // Nothing for today yet: a dash and when it last synced, not a "0"
        // that reads like a sedentary day.
        hcSetText(id + '-val', '–');
        hcNeutral(id + '-delta', avg);
        hcCaption(id + '-val', 'Last synced ' + hcShortDate(last.Date));
    }
    hdSpark(id + '-spark', spark, color || undefined);
}
