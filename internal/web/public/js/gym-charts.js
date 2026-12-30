// Gym touchscreen page (/gym/) — the progress charts in the context column.
//
// Pure renderers: gym.js decides which exercise and which charts, shapes the
// data with GymCharts.shape() and calls GymCharts.draw(). Numbers follow the
// Stats page: estimated 1RM is Epley, w × (1 + r/30), a session's value is its
// best set, and volume is weight × reps (doubled for unilateral exercises).
// Chart numbers are the ones Rob picked from (the option gallery's numbering).
(function () {
  'use strict';
  if (typeof Chart === 'undefined') return;

  var DAY = 86400000;
  var PR = '#f5c542', UP = '#3fb950', BLUE = '#2780e3', MUTED = '#8f979e';

  // ─── Data ───────────────────────────────────────────────────────────────
  function e1(w, r) { return w > 0 && r > 0 ? w * (1 + r / 30) : 0; }
  // Whole days since the epoch, at local noon so DST never shifts a day.
  function dnum(d) { return Math.floor(new Date(d + 'T12:00:00').getTime() / DAY); }
  function fmt(d) { return new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); }
  function fmtN(n) { return (Math.round(n * 10) / 10).toLocaleString(); }

  function session(date, sets, unilateral) {
    var best = 0, top = sets[0] || { w: 0, r: 0 }, vol = 0, reps = 0;
    sets.forEach(function (s) {
      best = Math.max(best, e1(s.w, s.r));
      if (s.w > top.w || (s.w === top.w && s.r > top.r)) top = s;
      vol += s.w * s.r * (unilateral ? 2 : 1);
      reps += s.r;
    });
    return { date: date, x: dnum(date), sets: sets, e1: best, top: top, vol: vol, reps: reps };
  }

  // metPlan: at least the planned number of sets reached the planned weight
  // and the bottom of the planned rep range.
  function metPlan(sets, p) {
    var ok = sets.filter(function (t) { return (!(p.w > 0) || t.w >= p.w) && (!(p.r > 0) || t.r >= p.r); });
    return ok.length >= Math.max(1, p.sets || 0);
  }

  // shape turns /api/gym/context Sessions plus the day's rows (from the log)
  // into what the charts read. day: [{w, r, plan}] in log order, plan marking
  // a row not logged yet. Only logged sets make "today": a planned set is
  // drawn as a plan, never as a lift (it stays out of trends and bests).
  // plan: the prescription {sets, w, r}, or null.
  function shape(ex, history, todayDate, day, plan) {
    var past = (history || []).map(function (h) {
      return session(h.Date, h.Sets.map(function (s) { return { w: Number(s.Weight) || 0, r: Number(s.Reps) || 0 }; })
        .filter(function (t) { return t.w > 0 || t.r > 0; }), ex.Unilateral);
    }).filter(function (s) { return s.sets.length; });
    day = (day || []).filter(function (t) { return t.w > 0 || t.r > 0; });
    var today = session(todayDate, day.filter(function (t) { return !t.plan; }), ex.Unilateral);
    today.empty = !today.sets.length;
    var sessions = today.empty ? past.slice() : past.concat([today]);
    var best = function (list) { return list.reduce(function (m, s) { return s.e1 > m.e1 ? s : m; }, { e1: 0 }); };
    // Rep maxes: the heaviest weight ever moved for at least r reps.
    var repMax = {};
    past.forEach(function (s) {
      s.sets.forEach(function (t) {
        for (var r = 1; r <= t.r && r <= 20; r++) repMax[r] = Math.max(repMax[r] || 0, t.w);
      });
    });
    return {
      ex: ex, sessions: sessions, past: past, today: today, last: past[past.length - 1] || null,
      bestPast: best(past), allBest: best(sessions), repMax: repMax, day: day, plan: plan || null,
      planMet: !!(plan && !today.empty && metPlan(today.sets, plan)),
      weighted: sessions.concat([session(todayDate, day, ex.Unilateral)]).some(function (s) { return s.e1 > 0; }),
    };
  }

  // ─── Look ───────────────────────────────────────────────────────────────
  // Read from the page's theme on each draw, so light and dark both work.
  var T = {};
  function theme() {
    var cs = getComputedStyle(document.body);
    var v = function (n, d) { return cs.getPropertyValue(n).trim() || d; };
    T.ink = v('--bs-emphasis-color', '#dee2e6');
    T.muted = v('--bs-secondary-color', MUTED);
    T.grid = v('--bs-border-color', '#343a40');
    T.font = cs.fontFamily || 'system-ui, sans-serif';
    Chart.defaults.color = T.muted;
    Chart.defaults.borderColor = T.grid;
    Chart.defaults.font.family = T.font;
    Chart.defaults.font.size = 14;
  }
  function alpha(c, a) {
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c || '');
    if (!m) return c;
    var h = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1], n = parseInt(h, 16);
    return 'rgba(' + (n >> 16) + ',' + (n >> 8 & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  function color(D) { return /^#[0-9a-f]{3,6}$/i.test(D.ex.Color || '') ? D.ex.Color : BLUE; }
  function grad(c) {
    return function (ctx) {
      var a = ctx.chart.chartArea;
      if (!a) return alpha(c, 0.2);
      var g = ctx.chart.ctx.createLinearGradient(0, a.top, 0, a.bottom);
      g.addColorStop(0, alpha(c, 0.45));
      g.addColorStop(1, alpha(c, 0.02));
      return g;
    };
  }
  function pct(a, b) { return b ? (a - b) / b * 100 : 0; }
  // delta: a change as ▲/▼ percent. A drop on a day the plan was met (a
  // planned back-off) is not shown as a failure.
  function delta(p, D) {
    var c = p > 0.5 ? 'is-up' : p < -0.5 && !(D && D.planMet) ? 'is-down' : 'is-flat';
    return '<span class="gym-delta ' + c + '">' + (p > 0.5 ? '▲ ' : p < -0.5 ? '▼ ' : '') + Math.abs(p).toFixed(1) + '%</span>';
  }
  function since(D, days) { var from = D.today.x - days; return D.sessions.filter(function (s) { return s.x > from; }); }
  function rolling(arr, n) {
    return arr.map(function (s, i) {
      var a = arr.slice(Math.max(0, i - n + 1), i + 1);
      return a.reduce(function (t, x) { return t + x.e1; }, 0) / a.length;
    });
  }
  function pt(s) { return { x: s.x, y: s.e1 }; }
  function dayLabel(D, s) { return s === D.today ? 'Today' : fmt(s.date); }
  function setText(w, r) { return w > 0 ? fmtN(w) + ' × ' + r : r + ' reps'; }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  function dateAxis() {
    return {
      type: 'linear', bounds: 'data', offset: true, grid: { display: false },
      ticks: { maxTicksLimit: 5, callback: function (v) { return new Date(v * DAY + DAY / 2).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); } },
    };
  }
  function yAxis(title) { return { grid: { color: alpha(MUTED, 0.18) }, title: { display: !!title, text: title }, ticks: { maxTicksLimit: 5 } }; }
  var tipDate = { callbacks: { title: function (it) { return new Date(it[0].parsed.x * DAY + DAY / 2).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); } } };

  // A dashed horizontal line with a label (record, today).
  var refLines = {
    id: 'gymRefLines',
    afterDatasetsDraw: function (chart, _a, opts) {
      (opts.lines || []).forEach(function (l) {
        if (!(l.y > 0)) return;
        var y = chart.scales.y.getPixelForValue(l.y), ca = chart.chartArea, c = chart.ctx;
        c.save();
        c.strokeStyle = l.color; c.setLineDash([6, 4]); c.lineWidth = 1.5;
        c.beginPath(); c.moveTo(ca.left, y); c.lineTo(ca.right, y); c.stroke();
        c.setLineDash([]); c.fillStyle = l.color; c.font = '700 13px ' + T.font;
        c.textAlign = 'right'; c.fillText(l.label, ca.right - 4, y - 5);
        c.restore();
      });
    },
  };

  // ─── Charts ─────────────────────────────────────────────────────────────
  // Each takes (body, D, add) and draws into body; add(canvasParent, config)
  // creates a Chart so the caller can destroy it later.
  function canvas(body, h) {
    var b = document.createElement('div');
    b.className = 'gym-chart-box';
    if (h) b.style.flex = '0 0 ' + h + 'px';
    b.appendChild(document.createElement('canvas'));
    body.appendChild(b);
    return b.firstChild;
  }
  function need(D, what) {
    if (what === 'last' && !D.last) throw new Nothing('No earlier session yet.');
    if (what === 'today' && D.today.empty) throw new Nothing('Nothing logged today yet.');
    if (what === 'weighted' && !D.weighted) throw new Nothing('No weighted sets to chart.');
  }
  function Nothing(msg) { this.message = msg; }

  var CHARTS = {
    1: { title: 'Est. 1RM · 90 days', draw: function (body, D, add) {
      need(D, 'weighted');
      var s = since(D, 90), c = color(D);
      add(canvas(body), { type: 'line', data: { datasets: [{
        data: s.map(pt), borderColor: c, backgroundColor: c, borderWidth: 3,
        pointRadius: s.map(function (x) { return x === D.today ? 8 : 4; }),
        pointStyle: s.map(function (x) { return x.e1 > 0 && x.e1 >= D.allBest.e1 ? 'star' : 'circle'; }),
      }] }, options: { scales: { x: dateAxis(), y: yAxis('lb') }, plugins: { tooltip: tipDate,
        gymRefLines: { lines: [{ y: D.bestPast.e1, color: PR, label: 'Best ' + fmtN(D.bestPast.e1) }] } } } });
    } },
    3: { title: 'Est. 1RM · all time, 4-session average', draw: function (body, D, add) {
      need(D, 'weighted');
      var s = D.sessions, c = color(D), r = rolling(s, 4);
      add(canvas(body), { type: 'line', data: { datasets: [
        { data: s.map(pt), borderColor: alpha(c, 0.35), backgroundColor: alpha(c, 0.35), showLine: false, pointRadius: 3 },
        { data: s.map(function (x, i) { return { x: x.x, y: r[i] }; }), borderColor: c, borderWidth: 3, pointRadius: 0 },
      ] }, options: { scales: { x: dateAxis(), y: yAxis('lb') }, plugins: { tooltip: tipDate } } });
    } },
    7: { title: 'Top set · weight and reps', draw: function (body, D, add) {
      need(D, 'weighted');
      var s = since(D, 120), c = color(D);
      add(canvas(body), { data: { datasets: [
        { type: 'line', data: s.map(function (x) { return { x: x.x, y: x.top.w }; }), borderColor: c, backgroundColor: c, yAxisID: 'y', pointRadius: 4, borderWidth: 3 },
        { type: 'bar', data: s.map(function (x) { return { x: x.x, y: x.top.r }; }), backgroundColor: alpha(BLUE, 0.35), yAxisID: 'r', barThickness: 10 },
      ] }, options: { scales: { x: dateAxis(), y: yAxis('lb'),
        r: { position: 'right', grid: { display: false }, title: { display: true, text: 'reps' }, suggestedMin: 0, suggestedMax: 20 } },
        plugins: { tooltip: tipDate } } });
    } },
    9: { title: 'Sets · last 8 sessions', draw: function (body, D) {
      var s = D.sessions.slice(-8);
      if (!s.length) throw new Nothing('No sessions yet.');
      var max = Math.max.apply(null, s.map(function (x) { return Math.max(x.top.w, 1); })), c = color(D);
      var byReps = !D.weighted;
      if (byReps) max = Math.max.apply(null, s.map(function (x) { return Math.max.apply(null, x.sets.map(function (t) { return t.r; }).concat([1])); }));
      var w = document.createElement('div');
      w.className = 'gym-strips';
      w.innerHTML = s.map(function (x) {
        var today = x === D.today;
        return '<div class="gym-strip' + (today ? ' is-today' : '') + '"><div class="gym-strip-bars">' + x.sets.filter(function (t) { return t.r > 0; }).map(function (t) {
          var h = Math.max(4, (byReps ? t.r : t.w) / max * 100);
          return '<div class="gym-strip-bar" style="height:' + h + '%;background:' + (today ? c : alpha(MUTED, 0.55)) + '"><span>' + t.r + '</span></div>';
        }).join('') + '</div><div class="gym-strip-d">' + esc(dayLabel(D, x)) + '</div></div>';
      }).join('');
      body.appendChild(w);
    } },
    12: { title: 'Volume per session', draw: function (body, D, add) {
      need(D, 'weighted');
      var s = D.sessions.slice(-20), c = color(D), n = s.length, ys = s.map(function (x) { return x.vol; });
      // Least-squares trend line over the sessions shown.
      var mx = (n - 1) / 2, my = ys.reduce(function (a, b) { return a + b; }, 0) / n, num = 0, den = 0;
      ys.forEach(function (y, i) { num += (i - mx) * (y - my); den += (i - mx) * (i - mx); });
      var k = den ? num / den : 0;
      add(canvas(body), { data: { labels: s.map(function (x) { return dayLabel(D, x); }), datasets: [
        { type: 'bar', data: ys, backgroundColor: s.map(function (x) { return x === D.today ? c : alpha(MUTED, 0.5); }), borderRadius: 4 },
        { type: 'line', data: ys.map(function (_, i) { return my + k * (i - mx); }), borderColor: UP, borderDash: [6, 4], pointRadius: 0 },
      ] }, options: { scales: { x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 6 } }, y: yAxis('lb') } } });
    } },
    15: { title: 'Reps per session', draw: function (body, D, add) {
      var s = D.sessions.filter(function (x) { return x.reps > 0; }).slice(-20), c = color(D);
      if (s.length < 2) throw new Nothing(s.length ? 'One session so far.' : 'No sessions yet.');
      add(canvas(body), { type: 'line', data: { labels: s.map(function (x) { return dayLabel(D, x); }), datasets: [{
        data: s.map(function (x) { return x.reps; }), borderColor: c, backgroundColor: c, pointRadius: 4, borderWidth: 3,
      }] }, options: { scales: { x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 6 } }, y: Object.assign(yAxis('reps'), { beginAtZero: true }) } } });
    } },
    16: { title: 'Rep maxes · today\'s sets as dots', draw: function (body, D, add) {
      need(D, 'weighted');
      var rs = Object.keys(D.repMax).map(Number).filter(function (r) { return r <= 15; }), c = color(D);
      if (!rs.length) throw new Nothing('No earlier sets yet.');
      var ts = D.day.filter(function (t) { return t.w > 0 && t.r > 0; });
      add(canvas(body), { type: 'line', data: { datasets: [
        { data: rs.map(function (r) { return { x: r, y: D.repMax[r] }; }), borderColor: MUTED, backgroundColor: alpha(MUTED, 0.15), fill: 'origin', stepped: 'after', pointRadius: 0, borderWidth: 2 },
        { data: ts.map(function (t) { return { x: Math.min(t.r, 15), y: t.w }; }), showLine: false, pointRadius: 9, borderWidth: 3, borderColor: c,
          backgroundColor: ts.map(function (t) { return t.plan ? 'transparent' : c; }),
          pointStyle: ts.map(function (t) { return !t.plan && t.w > (D.repMax[t.r] || 0) ? 'star' : 'circle'; }) },
      ] }, options: { scales: {
        x: { type: 'linear', min: 1, max: 15, title: { display: true, text: 'reps' }, ticks: { stepSize: 1 }, grid: { display: false } },
        y: Object.assign(yAxis('lb'), { suggestedMin: Math.min.apply(null, rs.map(function (r) { return D.repMax[r]; })) * 0.85 }) } } });
    } },
    17: { title: 'Rep records to beat', draw: function (body, D, add) {
      need(D, 'weighted');
      var rs = [5, 6, 7, 8, 9, 10, 11, 12].filter(function (r) { return D.repMax[r]; }), c = color(D), tr = D.today.empty ? 0 : D.today.top.r;
      if (!rs.length) throw new Nothing('No earlier sets yet.');
      add(canvas(body), { type: 'bar', data: { labels: rs.map(function (r) { return r + ' reps'; }), datasets: [{
        data: rs.map(function (r) { return D.repMax[r]; }),
        backgroundColor: rs.map(function (r) { return r === tr ? c : alpha(MUTED, 0.45); }), borderRadius: 4,
      }] }, options: { indexAxis: 'y', scales: { x: yAxis('lb'), y: { grid: { display: false } } },
        plugins: { tooltip: { callbacks: { label: function (it) { return 'Beat ' + it.raw + ' lb'; } } } } } });
    } },
    18: { title: 'Set by set · vs last time', draw: function (body, D, add) {
      need(D, 'last');
      var day = D.day, n = Math.max(day.length, D.last.sets.length), c = color(D), lab = [];
      for (var i = 0; i < n; i++) lab.push('Set ' + (i + 1));
      var val = function (t) { return D.weighted ? t.w : t.r; };
      add(canvas(body), { type: 'bar', data: { labels: lab, datasets: [
        { label: 'Last · ' + fmt(D.last.date), data: lab.map(function (_, j) { return D.last.sets[j] ? val(D.last.sets[j]) : null; }),
          reps: lab.map(function (_, j) { return D.last.sets[j] ? D.last.sets[j].r : null; }), backgroundColor: alpha(MUTED, 0.45), borderRadius: 4 },
        { label: D.today.empty ? 'Plan' : 'Today', data: lab.map(function (_, j) { return day[j] ? val(day[j]) : null; }),
          reps: lab.map(function (_, j) { return day[j] ? day[j].r : null; }), borderRadius: 4, borderSkipped: false, borderColor: c,
          backgroundColor: lab.map(function (_, j) { return day[j] && day[j].plan ? alpha(c, 0.12) : c; }),
          borderWidth: lab.map(function (_, j) { return day[j] && day[j].plan ? 2 : 0; }) },
      ] }, options: { scales: { x: { grid: { display: false } }, y: Object.assign(yAxis(D.weighted ? 'lb' : 'reps'), { grace: '12%' }) },
        plugins: { legend: { display: true, position: 'bottom', labels: { boxWidth: 14 } },
          tooltip: { callbacks: { label: function (it) { return it.dataset.label + ': ' + it.raw + (D.weighted ? ' × ' + it.dataset.reps[it.dataIndex] : ' reps'); } } } } },
        plugins: [{ id: 'gymReps', afterDatasetsDraw: function (ch) {
          if (!D.weighted) return;
          var cx = ch.ctx; cx.save(); cx.fillStyle = T.ink; cx.font = '700 14px ' + T.font; cx.textAlign = 'center';
          ch.data.datasets.forEach(function (ds, di) {
            ch.getDatasetMeta(di).data.forEach(function (b, j) { if (ds.reps[j] != null) cx.fillText('×' + ds.reps[j], b.x, b.y - 6); });
          });
          cx.restore();
        } }] });
    } },
    19: { title: 'Est. 1RM · today vs last vs best', draw: function (body, D, add) {
      need(D, 'weighted'); need(D, 'last'); need(D, 'today');
      var c = color(D);
      add(canvas(body), { type: 'bar', data: {
        labels: ['Best · ' + fmt(D.bestPast.date), 'Last · ' + fmt(D.last.date), 'Today'],
        datasets: [{ data: [D.bestPast.e1, D.last.e1, D.today.e1], backgroundColor: [PR, alpha(MUTED, 0.5), c], borderRadius: 6, maxBarThickness: 48 }],
      }, options: { indexAxis: 'y', scales: { x: Object.assign(yAxis('lb'), { suggestedMin: D.bestPast.e1 * 0.6 }),
        y: { grid: { display: false }, ticks: { color: T.ink, font: { size: 15, weight: 700 } } } } } });
    } },
    21: { title: 'Change since last session', draw: function (body, D, add) {
      need(D, 'weighted'); need(D, 'last'); need(D, 'today');
      var g = document.createElement('div'), s = D.sessions.slice(-10), c = color(D);
      g.className = 'gym-kpis';
      body.appendChild(g);
      [['Est. 1RM', function (x) { return x.e1; }, ' lb'], ['Volume', function (x) { return x.vol; }, ' lb moved'], ['Top set', function (x) { return x.top.w; }, ' lb']].forEach(function (k) {
        var t = document.createElement('div');
        t.className = 'gym-kpi';
        t.innerHTML = '<div class="gym-kpi-k">' + k[0] + '</div><div class="gym-kpi-v">' + fmtN(k[1](D.today)) + '<small>' + k[2] + '</small></div>' +
          '<div class="gym-kpi-d">' + delta(pct(k[1](D.today), k[1](D.last)), D) + '</div><div class="gym-kpi-spark"><canvas></canvas></div>';
        g.appendChild(t);
        // The axis spans at least 30% of the top value, so a small change
        // looks small; the last two points (the delta's pair) are marked.
        var ys = s.map(k[1]), hi = Math.max.apply(null, ys), lo = Math.min.apply(null, ys), span = Math.max(hi - lo, hi * 0.3);
        add(t.querySelector('canvas'), { type: 'line', data: { labels: s.map(function (x) { return x.date; }), datasets: [{
          data: ys, borderColor: alpha(c, 0.7), borderWidth: 2,
          pointRadius: s.map(function (x) { return x === D.today || x === D.last ? 4 : 2; }),
          pointBackgroundColor: s.map(function (x) { return x === D.today ? c : MUTED; }), pointBorderWidth: 0,
        }] }, options: { layout: { padding: 5 }, scales: { x: { display: false }, y: { display: false, min: Math.max(0, hi - span * 1.1), max: hi + span * 0.05 } },
          plugins: { tooltip: { enabled: false } } } });
      });
    } },
    22: { title: 'Est. 1RM · today against your record', draw: function (body, D, add) {
      need(D, 'weighted'); need(D, 'today');
      var w = document.createElement('div');
      w.className = 'gym-big';
      var rec = D.today.e1 > D.bestPast.e1;
      w.innerHTML = '<div class="gym-big-v">' + fmtN(D.today.e1) + '<small> lb</small></div><div class="gym-big-sub">' +
        (D.last ? delta(pct(D.today.e1, D.last.e1), D) + ' vs ' + esc(fmt(D.last.date)) : 'First session') + (D.planMet ? ' · plan met' : '') + '</div><div class="gym-big-sub">' +
        (rec ? '<span class="gym-record">Record</span>' : D.bestPast.e1 ? 'Record ' + fmtN(D.bestPast.e1) + ' · ' + esc(fmt(D.bestPast.date)) : '') + '</div>';
      body.appendChild(w);
      var s = since(D, 90), c = color(D);
      add(canvas(body), { type: 'line', data: { datasets: [{
        data: s.map(pt), borderColor: c, borderWidth: 3, pointRadius: 0, fill: 'origin', backgroundColor: grad(c),
      }] }, options: { scales: { x: Object.assign(dateAxis(), { display: false }), y: { display: false, beginAtZero: true } }, plugins: { tooltip: { enabled: false },
        gymRefLines: { lines: [{ y: D.bestPast.e1, color: PR, label: '' }] } } } });
    } },
    23: { title: 'Frequency · 26 weeks', draw: function (body, D) {
      var c = color(D), T0 = D.today.x;
      // Weeks start Monday: day 4 of the epoch (1970-01-05) was a Monday.
      var cur = Math.floor((T0 - 4) / 7), start = (cur - 25) * 7 + 4;
      var byX = {};
      D.sessions.forEach(function (x) { byX[x.x] = x; });
      var win = D.sessions.filter(function (x) { return x.x >= start; });
      if (!win.length) throw new Nothing('Not done in the last 26 weeks.');
      var vals = win.map(function (x) { return D.weighted ? x.e1 : x.reps; });
      var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
      var gaps = [];
      for (var i = 1; i < win.length; i++) gaps.push(win[i].x - win[i - 1].x);
      gaps.sort(function (a, b) { return a - b; });
      var med = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
      var past = win.filter(function (x) { return x.x < T0; });
      var ago = past.length ? T0 - past[past.length - 1].x : 0;
      var k = document.createElement('div');
      k.className = 'gym-freq-k';
      k.innerHTML = '<div><b>' + win.length + '</b><span>' + (win.length === 1 ? 'session' : 'sessions') + '</span></div>' +
        (gaps.length ? '<div><b>' + med + 'd</b><span>typical gap</span></div>' : '') +
        (past.length ? '<div><b>' + ago + 'd</b><span>since last</span></div>' : '');
      body.appendChild(k);
      var html = '<span></span>', mon = '';
      for (var wk = 0; wk < 26; wk++) {
        var m = new Date((start + wk * 7) * DAY + DAY / 2).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
        html += '<span class="gym-freq-m">' + (m !== mon ? m : '') + '</span>';
        mon = m;
      }
      ['M', '', 'W', '', 'F', '', ''].forEach(function (dl, r) {
        html += '<span class="gym-freq-dl">' + dl + '</span>';
        for (var wk2 = 0; wk2 < 26; wk2++) {
          var x = start + wk2 * 7 + r, s = byX[x], st = '';
          var v = s ? (D.weighted ? s.e1 : s.reps) : 0;
          if (x > T0) st = 'visibility:hidden';
          else if (s) st = 'background:' + alpha(c, 0.3 + 0.7 * (hi > lo ? (v - lo) / (hi - lo) : 1));
          html += '<i style="' + st + '"' + (x === T0 ? ' class="is-today"' : '') + (s ? ' title="' + esc(s.date) + '"' : '') + '></i>';
        }
      });
      var g = document.createElement('div');
      g.className = 'gym-freq';
      g.innerHTML = html;
      body.appendChild(g);
    } },
    // While resting: the next set, big enough to read across the room. gym.js
    // fills D.next ({name, other, setNo, total, w, r, last}) or leaves it null.
    next: { title: '', draw: function (body, D) {
      var n = D.next, w = document.createElement('div');
      w.className = 'gym-next';
      if (!n) {
        w.innerHTML = '<div class="gym-next-k">Every planned set is logged</div>' +
          '<div class="gym-next-sub">Pick what\'s next from Exercises at the left, or call it a day.</div>';
      } else {
        w.innerHTML = '<div class="gym-next-k">' + (n.other ? 'Next · ' + esc(n.name) : 'Next · set ' + n.setNo + (n.total ? ' of ' + n.total : '')) + '</div>' +
          '<div class="gym-next-v">' + (n.w > 0 ? fmtN(n.w) + '<small>lb</small> × ' + n.r : n.r + '<small>reps</small>') + '</div>' +
          '<div class="gym-next-sub">' + (n.last ? 'Last time ' + esc(setText(n.last.w, n.last.r)) + ' · ' + esc(fmt(n.last.date)) : n.other ? '' : 'No set ' + n.setNo + ' last time') + '</div>';
      }
      body.appendChild(w);
    } },
    // An exercise with no earlier session: what today is for, and its sets.
    first: { title: '', draw: function (body, D) {
      var w = document.createElement('div');
      w.className = 'gym-first';
      w.innerHTML = '<div class="gym-next-k">First time logging ' + esc(D.ex.Name || 'this') + '</div>' +
        '<div class="gym-next-sub">Today\'s sets become the baseline the next session is compared with.</div>' +
        '<div class="gym-first-sets">' + D.day.map(function (t) {
          return '<span class="gym-first-set' + (t.plan ? ' is-plan' : '') + '">' + esc(setText(t.w, t.r)) + '</span>';
        }).join('') + '</div>';
      body.appendChild(w);
    } },
  };

  // draw renders chart n into a card element and returns the Charts it made.
  function draw(card, n, D) {
    var spec = CHARTS[n], made = [];
    card.innerHTML = (spec.title ? '<div class="gym-card-title">' + esc(spec.title) + '</div>' : '') + '<div class="gym-card-body"></div>';
    var body = card.lastChild;
    try {
      spec.draw(body, D, function (cv, cfg) { made.push(new Chart(cv, cfg)); });
    } catch (e) {
      made.forEach(function (c) { c.destroy(); });
      made = [];
      body.innerHTML = '<div class="gym-card-empty">' + esc(e instanceof Nothing ? e.message : 'Couldn\'t draw this chart.') + '</div>';
      if (!(e instanceof Nothing)) console.error('gym chart', n, e);
    }
    return made;
  }

  Chart.register(refLines);
  Chart.defaults.animation = false;
  Chart.defaults.maintainAspectRatio = false;
  Chart.defaults.plugins.legend.display = false;
  // Straight segments: sessions are days or weeks apart, and a curve would
  // invent the shape between them.
  Chart.defaults.elements.line.tension = 0;

  window.GymCharts = { shape: shape, draw: draw, theme: theme, e1: e1, delta: delta, setText: setText, has: function (n) { return !!CHARTS[n]; } };
})();
