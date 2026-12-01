var wChart = null;

function splitWeight(weight) {
    var dates = [];
    var ws = [];
    for (let i = 0; i < weight.length; i++) {
        dates.push(weight[i].Date);
        ws.push(parseFloat(weight[i].Weight));
    }
    return { dates, ws };
}

function weightChart(id, dates, ws, wcolor) {
    const ctx = document.getElementById(id);
    if (!ctx) return;

    if (wChart) {
        wChart.clear();
        wChart.destroy();
    }

    // Falling segments are green. Raw --bs-success is 2.65:1 on the light
    // theme's white, so darken it there (pumpChartInk) to keep ≥3:1.
    const ink = (typeof pumpChartInk === 'function') ? pumpChartInk : function(c) { return c; };
    const cFall = ink(cssVar('--bs-success', '#3fb618'));
    const cRise = ink(cssVar('--bs-danger', '#ff0039'));

    // Data summary as the canvas's accessible name (WCAG 1.1.1).
    if (typeof setChartSummary === 'function' && ws.length) {
        const fmt = (typeof fmtDate === 'function') ? fmtDate : function(d) { return d; };
        const first = ws[0], last = ws[ws.length - 1];
        const delta = last - first;
        const change = delta === 0 ? 'no net change'
            : (delta < 0 ? 'down ' : 'up ') + Math.abs(delta).toFixed(1) + ' lb';
        setChartSummary(ctx, 'Body weight, ' + fmt(dates[0])
            + (dates.length > 1 ? ' to ' + fmt(dates[dates.length - 1]) : '') + ': latest '
            + last.toFixed(1) + ' lb, ' + change + ', low ' + Math.min.apply(null, ws).toFixed(1)
            + ' lb, high ' + Math.max.apply(null, ws).toFixed(1) + ' lb across '
            + ws.length + (ws.length === 1 ? ' weigh-in.' : ' weigh-ins.'));
    }

    // Don't join weigh-ins more than a month apart: a year with none isn't a
    // steady drop. (Weigh-ins are often 8-10 days apart, so the other charts'
    // one-week break would chop this line up. Points stay evenly spaced on
    // the category axis; the break marks the gap.)
    const dayMs = d => Date.parse(String(d).slice(0, 10) + 'T00:00:00Z');
    const gapAt = c => dayMs(dates[c.p1DataIndex]) - dayMs(dates[c.p0DataIndex]) > 31 * 864e5;

    wChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels: dates,
            datasets: [{
                type: 'line',
                label: 'Weight',
                data: ws,
                segment: {
                    backgroundColor(ctx) { return gapAt(ctx) ? 'transparent' : undefined; },
                    borderColor(ctx) {
                        if (gapAt(ctx)) return 'transparent';
                        const prev = ctx.p0.parsed.y;
                        const next = ctx.p1.parsed.y;
                        if (next < prev) return cFall; // falling → green
                        if (next > prev) return cRise; // rising → red
                        return wcolor;
                    }
                },
                backgroundColor: wcolor + '15',
                borderWidth: 2,
                fill: true,
                tension: 0.1,
                pointBackgroundColor: cssVar('--bs-secondary-color', '#888'),
                pointBorderColor: cssVar('--bs-secondary-color', '#888'),
                pointRadius: 3,
            }]
        },
        options: {
            responsive: true,
            // In a .stats-chart-box the chart fills the box; elsewhere it keeps 2:1.
            maintainAspectRatio: !ctx.closest('.stats-chart-box'),
            aspectRatio: (typeof chartAspect === 'function') ? chartAspect() : 2,
            scales: {
                x: {
                    display: true,
                    grid: { display: false },
                    ticks: {
                        // Labels stay ISO for lookups; show them formatted.
                        callback(v) {
                            var l = this.getLabelForValue(v);
                            return (typeof fmtDate === 'function') ? fmtDate(l) : l;
                        },
                        maxRotation: 0,
                        autoSkip: true,
                        // Year-bearing labels ("Aug 27, 2024") are wide; pad so they never touch.
                        autoSkipPadding: 16,
                        maxTicksLimit: 10,
                        font: { size: 12 }
                    }
                },
                y: {
                    display: true,
                    beginAtZero: false,
                    grid: { display: false },
                    title: {
                        display: true,
                        text: 'Body Weight (lb)',
                        font: { size: 12 },
                        // Canvas can't resolve var(); read the token.
                        color: cssVar('--bs-secondary-color', '#6c757d')
                    },
                    ticks: {
                        callback(v) { return Number(v).toFixed(1); }
                    }
                }
            },
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        title(items) {
                            var l = items[0] ? items[0].label : '';
                            return (typeof fmtDate === 'function') ? fmtDate(l) : l;
                        },
                        label(ctx) {
                            return `Weight: ${parseFloat(ctx.raw).toFixed(1)} lb`;
                        }
                    }
                }
            }
        }
    });
}

// updateWeightPeriodDelta shows the net body-weight change across the charted
// period next to the panel header. Green when weight fell (a loss), red when it
// rose (a gain) — the same direction semantics the chart line segments use.
function updateWeightPeriodDelta(weight) {
    var el = document.getElementById('weight-period-delta');
    if (!el) return;
    el.classList.remove('is-loss', 'is-gain', 'is-flat');
    // Sort a copy by date so first/last are the period endpoints regardless of
    // the incoming order; drop any rows without a usable date/weight.
    var pts = (weight || []).filter(function(w) {
        return w && w.Date && !isNaN(parseFloat(w.Weight));
    }).slice().sort(function(a, b) {
        return a.Date < b.Date ? -1 : (a.Date > b.Date ? 1 : 0);
    });
    if (pts.length < 2) { el.textContent = ''; el.title = ''; return; }
    var first = parseFloat(pts[0].Weight);
    var last = parseFloat(pts[pts.length - 1].Weight);
    var delta = last - first;
    var mag = Math.abs(delta).toFixed(1);
    if (delta < 0) {
        el.classList.add('is-loss');
        el.textContent = '▼ ' + mag + ' lb';   // ▼ lost weight
    } else if (delta > 0) {
        el.classList.add('is-gain');
        el.textContent = '▲ ' + mag + ' lb';   // ▲ gained weight
    } else {
        el.classList.add('is-flat');
        el.textContent = '±0.0 lb';
    }
    // Say what the change is measured from, as the Health tile does.
    el.textContent += ' since ' + fmtDate(pts[0].Date);
    el.title = first.toFixed(1) + ' → ' + last.toFixed(1) + ' lb over the period';
}

// generateWeightChart renders a weight line chart on the given canvas.
function generateWeightChart(weight, wcolor, canvasId) {
    // Keep the header delta in lockstep with whatever is charted, even when
    // the period has no data to draw.
    if (canvasId === 'stats-body-weight') {
        updateWeightPeriodDelta(weight);
        // Explicit empty state instead of a blank or stale canvas.
        var empty = !weight || weight.length === 0;
        var noData = document.getElementById('weight-no-data');
        var cv = document.getElementById(canvasId);
        if (noData) noData.hidden = !empty;
        if (cv) cv.hidden = empty;
        if (empty) {
            if (wChart) { wChart.destroy(); wChart = null; }
            return;
        }
    }
    if (!weight) return;
    var { dates, ws } = splitWeight(weight);
    weightChart(canvasId, dates, ws, wcolor);
}
