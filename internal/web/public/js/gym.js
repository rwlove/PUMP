// Gym touchscreen page (/gym/) — the kiosk extras on top of the workout page.
//
// index.js and voltra.js run the page exactly as on the phone (same partials,
// same DOM contract), so this file never saves anything itself. It adds:
//
//   - a clock, and kiosk hardening (no long-press menu, screen kept awake);
//   - on-screen number entry: a kiosk has no soft keyboard, so tapping a
//     number opens a popup at the finger, a grid of values to tap for a
//     set's weight or reps (a keypad for anything else), that writes the
//     field with real input/change events, which index.js's own handlers save;
//   - a rest timer that starts when a set is logged (✓, or a Voltra set
//     completing), shows the next set, and at zero turns into a green "Go"
//     that counts the overtime;
//   - the exercise picker in a drawer off a left rail, open by itself on an
//     empty day and closed again once an exercise is added;
//   - a panel of progress charts (drawn by gym-charts.js), opened and closed
//     from a right rail and left as it was last left on this screen, for the current
//     exercise: the current exercise is the one being worked (Voltra, a row
//     just touched) or else the first with sets still to do, and the deck's
//     first page follows its moment: before a set, resting, or done; once
//     the session is complete it shows the session and asks for its RPE;
//   - wake/sleep and self-reload on deploy, from /api/wall/stream;
//   - window.GymKiosk, the small API gym-voice.js drives voice commands with.
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var log = $('todayEx');
  if (!log) return;

  function rowName(row) {
    var n = row && row.querySelector('input[name="name"]');
    return n ? n.value : '';
  }
  function viewedDate() {
    var d = $('realDate');
    return (d && d.value) || localDateStr(new Date());
  }
  function fmtNum(v) {
    var n = Number(v);
    return isFinite(n) ? String(Math.round(n * 100) / 100) : '';
  }

  // ─── Clock ────────────────────────────────────────────────────────────
  var clock = $('gymClock');
  function tickClock() {
    if (clock) clock.textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  tickClock();
  setInterval(tickClock, 15000);

  // ─── Kiosk hardening ──────────────────────────────────────────────────
  // A long press on a touchscreen opens the browser's context menu.
  document.addEventListener('contextmenu', function (e) {
    if (!(e.target && e.target.closest && e.target.closest('input, textarea'))) e.preventDefault();
  });
  // Keep the screen awake while the page is showing. Panel power is switched
  // outside the page (docs/gym-kiosk.md); this only stops the OS blanking it.
  var wakeLock = null;
  function holdWakeLock() {
    if (!('wakeLock' in navigator) || document.hidden || wakeLock) return;
    navigator.wakeLock.request('screen').then(function (l) {
      wakeLock = l;
      l.addEventListener('release', function () { wakeLock = null; });
    }).catch(function () {});
  }
  document.addEventListener('visibilitychange', holdWakeLock);
  holdWakeLock();

  // ─── Sound (rest timer) ───────────────────────────────────────────────
  // Audio can only start after a user gesture, so the context is created on
  // the first tap (the ✓ that starts a rest is one).
  var audio = null;
  document.addEventListener('pointerdown', function () {
    if (audio) { if (audio.state === 'suspended') audio.resume().catch(function () {}); return; }
    var AC = window.AudioContext || window.webkitAudioContext;
    if (AC) { try { audio = new AC(); } catch (_) { audio = null; } }
  }, { capture: true, passive: true });
  function beep(times) {
    if (!audio) return;
    for (var i = 0; i < times; i++) {
      var t = audio.currentTime + i * 0.32;
      var o = audio.createOscillator(), g = audio.createGain();
      o.type = 'sine';
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.4, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
      o.connect(g).connect(audio.destination);
      o.start(t);
      o.stop(t + 0.22);
    }
  }

  // ─── On-screen number entry ───────────────────────────────────────────
  var kp = {
    root: $('gymKeypad'), what: $('gymKeypadWhat'), value: $('gymKeypadValue'), cur: $('gymKeypadCur'),
    minus: $('gymKeyMinus'), plus: $('gymKeyPlus'), dot: $('gymKeyDot'),
    next: $('gymKeyNext'), logBtn: $('gymKeyLog'),
    pick: $('gymPick'), pickGrid: $('gymPickGrid'), pickLog: $('gymPickLog'), keys: $('gymKeys'),
    input: null, start: '', fresh: true, step: 1, decimals: true,
    mode: 'keys', anchor: null,
  };
  var NUM_FIELDS = '#todayEx input.entry-num, .modal input[type="number"]';

  // Never ask for a soft keyboard on this page: the keypad is the editor.
  // (A USB keyboard still types into the fields as usual.)
  function noSoftKeyboard(root) {
    (root || document).querySelectorAll(NUM_FIELDS).forEach(function (i) { i.setAttribute('inputmode', 'none'); });
  }
  noSoftKeyboard();

  function fieldStep(inp) {
    var row = inp.closest('.workout-entry');
    if (inp.name === 'reps') return { step: 1, decimals: false };
    if (row) {
      // The Voltra takes whole pounds only.
      if (row.classList.contains('voltra-set') && inp.name === 'weight') return { step: 1, decimals: false };
      return { step: 5, decimals: true };
    }
    var s = parseFloat(inp.getAttribute('step'));
    return { step: isFinite(s) && s > 0 ? s : 1, decimals: !(isFinite(s) && Number.isInteger(s)) };
  }
  function fieldLabel(inp) {
    var row = inp.closest('.workout-entry');
    if (row) {
      var badge = row.querySelector('.set-badge');
      var what = inp.name === 'reps' ? 'reps' : inp.name === 'added_weight' ? '+ lb' : 'lb';
      return rowName(row) + (badge ? ' · ' + badge.textContent.trim() : '') + ' · ' + what;
    }
    var lab = inp.id && document.querySelector('label[for="' + inp.id + '"]');
    return (lab && lab.textContent.trim()) || inp.getAttribute('aria-label') || 'Value';
  }
  function rowFields(inp) {
    var row = inp.closest('.workout-entry');
    return row ? Array.prototype.slice.call(row.querySelectorAll('input.entry-num')) : [inp];
  }
  function rowConfirm(inp) {
    var row = inp.closest('.workout-entry');
    return row && row.classList.contains('entry-uncommitted') && !row.classList.contains('voltra-set')
      ? row.querySelector('.entry-confirm-btn') : null;
  }

  // The popup opens where the finger touched the field: level with the touch
  // point and just beside it, flipped to the other side at the screen edge,
  // so the hand never covers it. On a set row it also clears the row's
  // number boxes, so the reps box stays tappable while weight is open. The
  // point is kept relative to the field, so it follows the row when the log
  // scrolls. A field reached without a touch (Next, a USB keyboard) anchors
  // at its right edge.
  var lastTap = null;
  document.addEventListener('pointerdown', function (e) {
    if (e.target.matches && e.target.matches(NUM_FIELDS)) lastTap = { el: e.target, x: e.clientX, y: e.clientY, t: Date.now() };
  }, true);
  function anchorFor(inp) {
    var r = inp.getBoundingClientRect();
    if (lastTap && lastTap.el === inp && Date.now() - lastTap.t < 1500) return { dx: lastTap.x - r.left, dy: lastTap.y - r.top };
    return { dx: r.width - 28, dy: r.height / 2 };
  }
  function placeKeypad(inp) {
    var r = inp.getBoundingClientRect(), W = kp.root.offsetWidth, H = kp.root.offsetHeight;
    var a = kp.anchor || anchorFor(inp), x = r.left + a.dx, y = r.top + a.dy;
    var fields = rowFields(inp), lastR = fields[fields.length - 1].getBoundingClientRect(), firstR = fields[0].getBoundingClientRect();
    var left = Math.max(x + 44, lastR.right + 16);
    if (left + W > window.innerWidth - 8) left = Math.min(x - 44, firstR.left - 16) - W;
    left = Math.max(8, Math.min(left, window.innerWidth - W - 8));
    var top = Math.max(8, Math.min(y - H / 2, window.innerHeight - H - 8));
    kp.root.style.left = left + 'px';
    kp.root.style.top = top + 'px';
  }

  // ─── Value grid (a set's weight or reps) ──────────────────────────────
  // Reps are 1–20. A weight is 16 values in the field's step around the
  // current value (or the plan's, or last time's). Last time's value for this
  // set and the plan's are tagged; the current one is highlighted.
  function rowOrdinal(row) {
    var b = row.querySelector('.set-badge'), n = b ? parseInt(b.textContent.replace(/\D+/g, ''), 10) : NaN;
    return isFinite(n) ? n : 1;
  }
  function pickTags(inp) {
    var row = inp.closest('.workout-entry'), tags = {};
    if (!row) return tags;
    var add = function (v, t) { if (v == null || !isFinite(v)) return; v = Number(v); tags[v] = tags[v] ? tags[v] + ' · ' + t : t; };
    var target = row.dataset.target || '', m;
    if (inp.name === 'weight' && (m = target.match(/Target (\d+(?:\.\d+)?) lb/))) add(parseFloat(m[1]), 'plan');
    if (inp.name === 'reps' && (m = target.match(/(\d+)(?:–\d+)? reps/))) add(parseInt(m[1], 10), 'plan');
    var prior = typeof priorSetAt === 'function' ? priorSetAt(rowName(row), rowOrdinal(row), window.today) : null;
    if (prior) {
      var s = prior.set;
      add(inp.name === 'reps' ? s.Reps : inp.name === 'added_weight' ? (Number(s.AddedWeight) || 0) : s.Weight, 'last');
    }
    return tags;
  }
  function pickValues(inp, tags) {
    var vals = [], i;
    if (inp.name === 'reps') { for (i = 1; i <= 20; i++) vals.push(i); return { vals: vals, cols: 5 }; }
    var step = kp.step, cur = parseFloat(inp.value), center = isFinite(cur) && cur > 0 ? cur : NaN;
    if (!isFinite(center)) {
      var tv = Object.keys(tags).map(Number);
      center = tv.length ? tv[0] : 0;
    }
    var floor = inp.name === 'added_weight' ? 0 : step;
    var base = Math.max(floor, Math.round(center / step) * step - 7 * step);
    for (i = 0; i < 16; i++) vals.push(Math.round((base + i * step) * 100) / 100);
    return { vals: vals, cols: 4 };
  }
  // The values are chosen once, when the grid opens, so a tap never moves
  // the tiles under the finger; later renders only move the highlight.
  function renderPick() {
    var inp = kp.input, tags = kp.pickTags || (kp.pickTags = pickTags(inp));
    var pv = kp.pickVals || (kp.pickVals = pickValues(inp, tags)), cur = parseFloat(inp.value);
    var unit = inp.name === 'reps' ? ' reps' : ' lb';
    kp.pickGrid.style.gridTemplateColumns = 'repeat(' + pv.cols + ', 1fr)';
    kp.pickGrid.innerHTML = pv.vals.map(function (v) {
      var t = tags[v] || '';
      return '<button type="button" class="gym-key gym-pick-v' + (v === cur ? ' is-cur' : '') + '" data-key="v:' + v + '"' +
        ' aria-label="' + fmtNum(v) + unit + (t ? ', ' + t : '') + '"' + (v === cur ? ' aria-pressed="true"' : '') + '>' + fmtNum(v) +
        (t ? '<span class="gym-pick-tag" aria-hidden="true">' + t + '</span>' : '') + '</button>';
    }).join('');
  }
  function renderKeypad() {
    var grid = kp.mode === 'grid';
    kp.root.classList.toggle('is-grid', grid);
    kp.pick.hidden = !grid;
    kp.keys.hidden = grid;
    kp.cur.hidden = !grid;
    kp.cur.textContent = kp.input.value === '' ? '–' : kp.input.value;
    kp.pickLog.hidden = !rowConfirm(kp.input);
    if (grid) renderPick();
    kp.value.textContent = kp.input.value === '' ? '–' : kp.input.value;
    var stepText = fmtNum(kp.step);
    kp.minus.textContent = '−' + stepText;
    kp.plus.textContent = '+' + stepText;
    kp.dot.disabled = !kp.decimals;
    var fields = rowFields(kp.input), idx = fields.indexOf(kp.input);
    kp.next.textContent = idx >= 0 && idx < fields.length - 1 ? 'Next' : 'Done';
    kp.logBtn.hidden = !rowConfirm(kp.input);
    kp.root.querySelector('.gym-keypad-foot').style.gridTemplateColumns = kp.logBtn.hidden ? '1fr' : '1fr 1fr';
  }
  function openKeypad(inp) {
    if (kp.input === inp) return;
    if (kp.input) commit();
    kp.input = inp;
    kp.start = inp.value;
    kp.fresh = true;
    var st = fieldStep(inp);
    kp.step = st.step;
    kp.decimals = st.decimals;
    kp.what.textContent = fieldLabel(inp);
    // A set's fields open on the value grid; any other number on the keypad.
    kp.mode = inp.closest('#todayEx .workout-entry') ? 'grid' : 'keys';
    kp.pickTags = kp.pickVals = null;
    kp.anchor = anchorFor(inp);
    document.querySelectorAll('.gym-editing').forEach(function (e) { e.classList.remove('gym-editing'); });
    inp.classList.add('gym-editing');
    kp.root.hidden = false;
    renderKeypad();
    placeKeypad(inp);
  }
  // A changed value is handed to index.js as a committed edit ("change"),
  // exactly as leaving a typed-in field would.
  function commit() {
    var inp = kp.input;
    if (inp && inp.isConnected && inp.value !== kp.start) {
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      kp.start = inp.value;
    }
  }
  function closeKeypad(blur) {
    commit();
    if (kp.input) {
      kp.input.classList.remove('gym-editing');
      if (blur && document.activeElement === kp.input) kp.input.blur();
    }
    kp.input = null;
    kp.anchor = null;
    kp.root.hidden = true;
  }
  function setValue(v) {
    kp.input.value = v;
    kp.input.dispatchEvent(new Event('input', { bubbles: true }));
    renderKeypad();
  }
  function press(key) {
    var inp = kp.input;
    if (!inp || !inp.isConnected) { closeKeypad(false); return; }
    var v = kp.fresh ? '' : inp.value;
    if (key.indexOf('v:') === 0) {
      // A tapped value is the edit: write it and hand it over at once.
      kp.fresh = false;
      setValue(fmtNum(parseFloat(key.slice(2))));
      commit();
    } else if (key === 'keys') {
      kp.mode = 'keys';
      kp.fresh = true;
      renderKeypad();
      placeKeypad(inp);
    } else if (/^[0-9]$/.test(key)) {
      if (v.replace('.', '').length >= 6) return;
      v = (v === '0' ? '' : v) + key;
      kp.fresh = false;
      setValue(v);
    } else if (key === '.') {
      if (!kp.decimals || v.indexOf('.') >= 0) return;
      kp.fresh = false;
      setValue((v || '0') + '.');
    } else if (key === 'back') {
      kp.fresh = false;
      setValue(v.slice(0, -1));
    } else if (key === 'minus' || key === 'plus') {
      var n = parseFloat(inp.value);
      if (!isFinite(n)) n = 0;
      n = key === 'plus' ? n + kp.step : Math.max(0, n - kp.step);
      kp.fresh = false;
      setValue(fmtNum(n));
    } else if (key === 'next') {
      var fields = rowFields(inp), idx = fields.indexOf(inp);
      if (idx >= 0 && idx < fields.length - 1) { commit(); fields[idx + 1].focus(); }
      else closeKeypad(true);
    } else if (key === 'log') {
      var btn = rowConfirm(inp);
      closeKeypad(true);
      if (btn) btn.click();
    } else if (key === 'done') {
      closeKeypad(true);
    }
  }

  // Keys must not take focus from the field (that would blur and commit it
  // mid-number): cancelling pointerdown suppresses the compatibility
  // mousedown whose default action moves focus. The key itself acts on
  // click, the last event of a tap. Acting on pointerdown instead hid the
  // keypad mid-tap, and the tap's click then landed on whatever was under
  // it (a picker button, or a set's ✓/✗).
  kp.root.addEventListener('pointerdown', function (e) { e.preventDefault(); });
  kp.root.addEventListener('mousedown', function (e) { e.preventDefault(); });
  kp.root.addEventListener('click', function (e) {
    var b = e.target.closest('[data-key]');
    if (b && !b.disabled) press(b.dataset.key);
  });
  document.addEventListener('focusin', function (e) {
    var t = e.target;
    if (t && t.matches && t.matches(NUM_FIELDS)) { t.setAttribute('inputmode', 'none'); openKeypad(t); }
  });
  // A tap anywhere else finishes the edit.
  document.addEventListener('pointerdown', function (e) {
    if (!kp.input || kp.root.contains(e.target) || (e.target.matches && e.target.matches(NUM_FIELDS))) return;
    closeKeypad(false);
  }, true);
  // Typing on a USB keyboard keeps the keypad's readout in step.
  document.addEventListener('input', function (e) {
    if (kp.input && e.target === kp.input) { kp.fresh = false; renderKeypad(); }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && kp.input) closeKeypad(true);
  });
  window.addEventListener('resize', function () { if (kp.input) placeKeypad(kp.input); });
  document.querySelectorAll('.gym-col').forEach(function (col) {
    col.addEventListener('scroll', function () {
      if (!kp.input) return;
      if (!col.contains(kp.input)) return;
      placeKeypad(kp.input);
    }, { passive: true });
  });

  // ─── Rest timer ───────────────────────────────────────────────────────
  // Idle: a slim bar. Running: a big countdown, with the next set. Over: a
  // solid green "Go" with the next set, counting the overtime up until the
  // next set is logged or OK is tapped, so the end of a rest reads from
  // across the room. Kept in sessionStorage, so a reload doesn't lose it.
  var REST_DEFAULT = 120, REST_MIN = 15, REST_MAX = 600;
  var rest = {
    root: $('gymRest'), label: $('gymRestLabel'), time: $('gymRestTime'), toggle: $('gymRestToggle'),
    state: 'idle', duration: REST_DEFAULT, endAt: 0, name: '', timer: null,
  };
  // The last rest length chosen for an exercise is remembered on this device.
  function restPref(name) {
    try {
      var v = parseInt(localStorage.getItem('pumpGymRest:' + name), 10);
      if (v >= REST_MIN && v <= REST_MAX) return v;
    } catch (_) {}
    return REST_DEFAULT;
  }
  function saveRestPref(name, secs) {
    if (!name) return;
    try { localStorage.setItem('pumpGymRest:' + name, String(secs)); } catch (_) {}
  }
  function saveRest() {
    try {
      sessionStorage.setItem('pumpGymRestNow', JSON.stringify({ state: rest.state, endAt: rest.endAt, name: rest.name, duration: rest.duration }));
    } catch (_) {}
  }
  function fmtClock(secs) {
    secs = Math.max(0, Math.ceil(secs));
    return Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
  }
  function setStr(w, r) { return w > 0 ? fmtNum(w) + ' × ' + r : r + ' reps'; }
  // The numbers first: a long exercise name is what gets cut off.
  function nextText(n) {
    if (!n) return '';
    return setStr(n.w, n.r) + ' · ' + (n.other ? n.name : 'set ' + n.setNo + (n.total ? ' of ' + n.total : ''));
  }
  function renderRest() {
    rest.root.dataset.state = rest.state;
    var now = Date.now(), name = rest.name || (current && current.name) || '';
    var n = rest.state !== 'idle' && name ? upNext(name) : null;
    if (rest.state === 'running') {
      rest.time.textContent = fmtClock((rest.endAt - now) / 1000);
      rest.label.textContent = n ? 'Rest · next ' + nextText(n) : 'Rest' + (name ? ' · ' + name : '');
    } else if (rest.state === 'done') {
      rest.time.textContent = '+' + fmtClock((now - rest.endAt) / 1000);
      rest.label.textContent = 'Go' + (n ? ' · ' + nextText(n) : '');
    } else {
      rest.time.textContent = fmtClock(rest.duration);
      rest.label.textContent = 'Rest';
    }
    rest.toggle.textContent = rest.state === 'running' ? 'Skip' : rest.state === 'done' ? 'OK' : 'Start';
  }
  function restTick() {
    var now = Date.now();
    if (rest.state === 'running' && now >= rest.endAt) {
      beep(3);
      // After the session's last set there's nothing to go to.
      if (sessionComplete()) { stopRest(); return; }
      rest.state = 'done';
      saveRest();
      scheduleRefresh();
    }
    // Ten minutes over and nothing logged: the rest is long finished.
    if (rest.state === 'done' && now - rest.endAt > REST_MAX * 1000) { stopRest(); return; }
    renderRest();
  }
  function runRest() {
    clearInterval(rest.timer);
    rest.timer = setInterval(restTick, 250);
  }
  function startRest(name) {
    rest.name = name || rest.name;
    rest.duration = restPref(rest.name);
    rest.endAt = Date.now() + rest.duration * 1000;
    rest.state = 'running';
    runRest();
    saveRest();
    renderRest();
    scheduleRefresh();
  }
  function stopRest() {
    clearInterval(rest.timer);
    rest.state = 'idle';
    saveRest();
    renderRest();
    scheduleRefresh();
  }
  rest.toggle.addEventListener('click', function () {
    if (rest.state === 'idle') startRest(current.name);
    else stopRest();
  });
  function adjustRest(d) {
    if (rest.state === 'running') {
      rest.endAt = Math.max(Date.now(), rest.endAt + d * 1000);
      rest.duration = Math.min(REST_MAX, Math.max(REST_MIN, rest.duration + d));
    } else {
      rest.duration = Math.min(REST_MAX, Math.max(REST_MIN, rest.duration + d));
      if (rest.state === 'done') { clearInterval(rest.timer); rest.state = 'idle'; }
    }
    saveRestPref(rest.name || current.name, rest.duration);
    saveRest();
    renderRest();
  }
  rest.root.querySelectorAll('[data-rest]').forEach(function (b) {
    b.addEventListener('click', function () { adjustRest(parseInt(b.dataset.rest, 10)); });
  });
  // A rest of a given length, remembered for the exercise like ±30 is.
  function setRest(name, secs) {
    name = name || current.name || rest.name;
    saveRestPref(name, Math.min(REST_MAX, Math.max(REST_MIN, secs)));
    startRest(name);
  }
  // A set logged with ✓ starts the rest. (Captured before index.js redraws
  // the row, so its exercise name is still readable.)
  log.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('.entry-confirm-btn');
    if (!b) return;
    var row = b.closest('.workout-entry');
    var name = rowName(row);
    setTimeout(function () { startRest(name); }, 0);
  }, true);
  // So does a Voltra set completing (the trainer reports its reps).
  var lastVoltraSeq = null;
  setInterval(function () {
    var vs = (typeof _voltraState === 'object' && _voltraState) || null;
    if (!vs) return;
    if (lastVoltraSeq !== null && vs.CompletedSeq > lastVoltraSeq) {
      var row = vs.CompletedSetID && log.querySelector('.workout-entry[data-set-id="' + vs.CompletedSetID + '"]');
      startRest(rowName(row) || current.name);
    }
    lastVoltraSeq = vs.CompletedSeq || 0;
  }, 1000);
  // A rest still going (or just over) when the page reloaded carries on.
  try {
    var saved = JSON.parse(sessionStorage.getItem('pumpGymRestNow') || 'null');
    if (saved && (saved.state === 'running' || saved.state === 'done') && Date.now() - saved.endAt < REST_MAX * 1000) {
      rest.name = saved.name || '';
      rest.duration = saved.duration || REST_DEFAULT;
      rest.endAt = saved.endAt;
      rest.state = Date.now() >= saved.endAt ? 'done' : 'running';
      runRest();
    }
  } catch (_) {}
  renderRest();

  // ─── Current exercise ─────────────────────────────────────────────────
  // What the deck is about, in priority order: the set on the Voltra, a row
  // just touched, the row index.js marks as next (.is-next), the last set
  // logged, then the first unfinished planned exercise.
  var TOUCH_TTL = 120000;
  // Touches and picks are remembered by exercise name, not element: index.js
  // redraws rows on every save and day sync, which would orphan an element.
  var current = { name: '', touchedName: '', touchedAt: 0, pickedName: '', pickedAt: 0 };

  // A tap on a row (not a drag to scroll the log) makes it current, as does
  // moving into one of its fields.
  function touchRow(row) {
    if (row) { current.touchedName = rowName(row); current.touchedAt = Date.now(); scheduleRefresh(); }
  }
  var tapAt = null;
  log.addEventListener('pointerdown', function (e) { tapAt = { x: e.clientX, y: e.clientY }; }, true);
  log.addEventListener('pointerup', function (e) {
    var t = tapAt;
    tapAt = null;
    if (!t || Math.abs(e.clientX - t.x) > 10 || Math.abs(e.clientY - t.y) > 10) return;
    touchRow(e.target.closest && e.target.closest('.workout-entry'));
  }, true);
  log.addEventListener('focusin', function (e) {
    if (e.target.matches && e.target.matches(NUM_FIELDS)) touchRow(e.target.closest('.workout-entry'));
  });
  var picker = $('exercisePicker');
  if (picker) picker.addEventListener('click', function (e) {
    var item = e.target.closest && e.target.closest('.exercise-item');
    if (item && !e.target.closest('.ex-icon-btn:not(.ex-plus-btn)')) {
      current.pickedName = item.dataset.name;
      current.pickedAt = Date.now();
      scheduleRefresh();
    }
  });

  function plannedSession() {
    var q = window._queue;
    if (!q) return null;
    if (typeof queueSessionById === 'function') return queueSessionById(window._activeSessionID) || q.Current || null;
    return q.Current || null;
  }
  function planItemFor(name) {
    var s = plannedSession();
    var items = (s && s.Items) || [];
    for (var i = 0; i < items.length; i++) if (items[i].ExerciseName === name) return items[i];
    return null;
  }
  function rowsFor(name) {
    return Array.prototype.slice.call(log.querySelectorAll('.workout-entry')).filter(function (r) { return rowName(r) === name; });
  }
  function firstUnfinishedPlanned() {
    var s = plannedSession();
    var items = ((s && s.Items) || []).slice().sort(function (a, b) { return a.Position - b.Position; });
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var done = rowsFor(it.ExerciseName).filter(function (r) { return !r.classList.contains('entry-uncommitted'); }).length;
      if (it.TargetSets > 0 ? done < it.TargetSets : done === 0) return it.ExerciseName;
    }
    return '';
  }
  // upNext: the next set to do, {name, other, setNo, total, w, r}: the
  // exercise's next unlogged row or planned set, else the first set of the
  // next unfinished planned exercise (other). null when nothing is planned.
  function upNext(name) {
    var rows = rowsFor(name), it = planItemFor(name), logged = rows.filter(isLogged).length;
    var total = Math.max(rows.length, (it && it.TargetSets) || 0);
    for (var i = 0; i < rows.length; i++) {
      if (!isLogged(rows[i])) { var t = rowSet(rows[i]); return { name: name, setNo: i + 1, total: total, w: t.w, r: t.r }; }
    }
    if (it && it.TargetSets > logged) return { name: name, setNo: logged + 1, total: total, w: Number(it.TargetWeight) || 0, r: it.TargetRepsLow || 0 };
    var nx = viewedDate() === localDateStr(new Date()) ? firstUnfinishedPlanned() : '';
    if (!nx || nx === name) return null;
    var nrows = rowsFor(nx), nit = planItemFor(nx), pend = nrows.filter(function (r) { return !isLogged(r); });
    var s0 = pend.length ? rowSet(pend[0]) : { w: Number(nit && nit.TargetWeight) || 0, r: (nit && nit.TargetRepsLow) || 0 };
    return { name: nx, other: true, setNo: 1, total: Math.max(nrows.length, (nit && nit.TargetSets) || 0), w: s0.w, r: s0.r };
  }

  function activeName() {
    var vs = (typeof _voltraState === 'object' && _voltraState) || null;
    if (vs && vs.ArmedSetID) {
      var armed = log.querySelector('.workout-entry[data-set-id="' + vs.ArmedSetID + '"]');
      if (armed) return rowName(armed);
    }
    var t = Date.now();
    // The more recent of a pick and a touch, while it's fresh and on screen.
    var recent = current.pickedAt > current.touchedAt
      ? { name: current.pickedName, at: current.pickedAt }
      : { name: current.touchedName, at: current.touchedAt };
    if (recent.name && t - recent.at < TOUCH_TTL && rowsFor(recent.name).length) return recent.name;
    var next = log.querySelector('.is-next');
    if (next) return rowName(next.closest('.workout-entry'));
    var logged = log.querySelectorAll('.workout-entry:not(.entry-uncommitted)');
    if (logged.length) return rowName(logged[logged.length - 1]);
    if (viewedDate() === localDateStr(new Date())) return firstUnfinishedPlanned();
    return '';
  }

  function exColor(name) {
    var exs = window._allExs || [];
    for (var i = 0; i < exs.length; i++) if (exs[i].Name === name) return exs[i].Color || '';
    return '';
  }
  function isLogged(r) { return !r.classList.contains('entry-uncommitted'); }
  function rowSet(r) {
    return {
      w: Number((r.querySelector('input[name="weight"]') || {}).value) || 0,
      r: Number((r.querySelector('input[name="reps"]') || {}).value) || 0,
    };
  }

  // ─── Progress deck ────────────────────────────────────────────────────
  // The first page is the current exercise's moment, four charts picked for
  // it; the other pages are a swipe away. Numbers are gym-charts.js's.
  // Resting is one page: the next set, large, over today against the record.
  var MOMENTS = {
    before: { label: 'Before set', charts: [18, 16, 17, 1] },
    rest: { label: 'Resting', layout: 'hero', charts: ['next', 22] },
    done: { label: 'Done', charts: [19, 21, 18, 23] },
  };
  var PAGES = [
    { name: 'Strength', charts: [1, 3, 7, 22] },
    { name: 'Sets & volume', charts: [18, 9, 12, 21] },
    { name: 'Records', charts: [16, 17, 19, 23] },
  ];
  // Bodyweight and other unweighted exercises: reps-based charts only.
  var REPS_PAGE = { charts: [18, 15, 9, 23] };

  var deck = {
    root: $('gymDeck'), name: $('gymDeckName'), what: $('gymDeckWhat'),
    view: $('gymDeckView'), track: $('gymDeckTrack'), dots: $('gymDeckDots'),
    key: '', exKey: '', page: 0, pages: [], charts: [], drawn: {}, D: null,
    cache: {}, // name|date → /api/gym/context, or a pending/failed marker
  };

  // momentOf: 'rest' while the timer runs, 'before' while planned sets are
  // still to log, else 'done' (or 'before' when nothing is logged yet).
  function momentOf(name, rows) {
    if (rest.state !== 'idle') return 'rest';
    var logged = rows.filter(isLogged).length;
    var it = planItemFor(name);
    if (rows.length > logged || (it && it.TargetSets > logged)) return 'before';
    return logged ? 'done' : 'before';
  }
  function setProgress(name, rows, moment) {
    var logged = rows.filter(isLogged).length;
    var it = planItemFor(name);
    var total = Math.max(rows.length, (it && it.TargetSets) || 0);
    if (moment === 'before') return MOMENTS.before.label + ' ' + Math.min(logged + 1, total || 1) + (total ? ' of ' + total : '');
    if (moment === 'rest') return MOMENTS.rest.label + ' · ' + logged + (total ? ' of ' + total : '') + ' done';
    return MOMENTS.done.label + ' · ' + logged + (logged === 1 ? ' set' : ' sets');
  }

  function fetchContext(name, date) {
    var k = name + '|' + date;
    if (deck.cache[k]) return;
    deck.cache[k] = { pending: true };
    fetch('/api/gym/context?name=' + encodeURIComponent(name) + '&date=' + encodeURIComponent(date))
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (j) { deck.cache[k] = { data: j }; })
      .catch(function () { deck.cache[k] = { failed: true, at: Date.now() }; })
      .then(scheduleRefresh);
  }

  // lastSetOf: the same set last session, {w, r, date}, for the next-set
  // card. Another exercise's history is fetched for next time if not cached.
  function lastSetOf(n, date) {
    var got = deck.cache[n.name + '|' + date];
    if (!got) { fetchContext(n.name, date); return null; }
    var ss = (got.data && got.data.Sessions) || [], last = ss[ss.length - 1];
    var t = last && last.Sets && last.Sets[n.setNo - 1];
    return t ? { w: Number(t.Weight) || 0, r: Number(t.Reps) || 0, date: last.Date } : null;
  }

  function destroyCharts() {
    deck.charts.forEach(function (c) { try { c.destroy(); } catch (_) {} });
    deck.charts = [];
    deck.drawn = {};
  }
  function deckMessage(title, msg) {
    destroyCharts();
    deck.key = deck.exKey = '';
    deck.root.style.removeProperty('--deck-color');
    deck.name.textContent = title;
    deck.what.textContent = '';
    deck.track.style.transform = '';
    deck.track.innerHTML = '<div class="gym-deck-page gym-deck-msg"><p>' + escapeHtml(msg) + '</p></div>';
    deck.dots.innerHTML = '';
  }
  // A page's charts are drawn the first time it is shown.
  function drawPage(i) {
    if (deck.drawn[i] || !deck.D) return;
    deck.drawn[i] = true;
    var el = deck.track.children[i];
    deck.pages[i].charts.forEach(function (n) {
      var card = document.createElement('div');
      card.className = 'gym-card';
      el.appendChild(card);
      deck.charts = deck.charts.concat(window.GymCharts.draw(card, n, deck.D));
    });
  }
  function goPage(i) {
    deck.page = Math.max(0, Math.min(deck.pages.length - 1, i));
    drawPage(deck.page);
    deck.track.style.transform = 'translateX(' + (-deck.page * 100) + '%)';
    Array.prototype.forEach.call(deck.dots.children, function (b, j) {
      b.classList.toggle('is-on', j === deck.page);
      b.setAttribute('aria-current', j === deck.page ? 'true' : 'false');
    });
    deck.what.textContent = deck.page === 0 ? deck.momentText : deck.pages[deck.page].name;
  }

  function renderDeck(name) {
    if (!deck.root || !window.GymCharts) return;
    // Closed: nothing to draw; opening redraws (deck.key is cleared).
    if (!document.body.classList.contains('gym-charts-open')) { deck.key = ''; return; }
    if (!name) { deckMessage('Progress', 'Add an exercise, or tap one in the log, to see its progress here.'); return; }
    var date = viewedDate(), k = name + '|' + date, got = deck.cache[k];
    if (got && got.failed && Date.now() - got.at > 30000) { delete deck.cache[k]; got = null; }
    if (!got) fetchContext(name, date);
    if (!got || got.pending) {
      if (deck.exKey !== k) deckMessage(name, 'Loading…');
      return;
    }
    if (got.failed) { deckMessage(name, 'Couldn\'t load this exercise\'s history.'); return; }

    var rows = rowsFor(name), moment = momentOf(name, rows);
    var logged = rows.filter(isLogged);
    // The day's rows in order; those not logged yet are drawn as the plan.
    var day = rows.map(function (r) { var t = rowSet(r); t.plan = !isLogged(r); return t; });
    // A planned exercise not in the log yet: its prescription is the plan.
    var it = planItemFor(name);
    if (!rows.length && it && it.TargetSets > 0 && it.TargetRepsLow > 0) {
      for (var i = 0; i < it.TargetSets; i++) day.push({ w: Number(it.TargetWeight) || 0, r: it.TargetRepsLow, plan: true });
    }
    var plan = it && it.TargetSets > 0 ? { sets: it.TargetSets, w: Number(it.TargetWeight) || 0, r: it.TargetRepsLow || 0 } : null;
    var next = moment === 'rest' ? upNext(name) : null;
    if (next) next.last = lastSetOf(next, date);
    var key = k + '|' + moment + '|' + JSON.stringify(day) + '|' + JSON.stringify(next) + '|' + logged.length;
    if (key === deck.key) return;
    var sameEx = deck.exKey === k, sameMoment = sameEx && deck.moment === moment;
    deck.key = key;
    deck.exKey = k;
    deck.moment = moment;

    var ex = got.data.Exercise || { Name: name };
    deck.D = window.GymCharts.shape(ex, got.data.Sessions || [], date, day, plan);
    deck.D.next = next;
    window.GymCharts.theme();
    var color = ex.Color || exColor(name);
    if (color) deck.root.style.setProperty('--deck-color', color); else deck.root.style.removeProperty('--deck-color');
    deck.name.textContent = name;
    deck.momentText = setProgress(name, rows, moment) + (moment === 'done' && deck.D.planMet ? ' · plan met' : '');
    // An exercise with no earlier session has nothing to compare with: one
    // first-time page (under the next set while resting).
    var first = !deck.D.past.length, page0;
    if (moment === 'rest') page0 = { layout: 'hero', charts: ['next', first ? 'first' : deck.D.weighted ? 22 : 18] };
    else if (first) page0 = { layout: 'single', charts: ['first'] };
    else page0 = { charts: deck.D.weighted ? MOMENTS[moment].charts : REPS_PAGE.charts };
    page0.name = deck.momentText;
    deck.pages = [page0].concat(deck.D.weighted && !first ? PAGES : []);

    destroyCharts();
    deck.track.innerHTML = deck.pages.map(function (p) {
      return '<div class="gym-deck-page' + (p.layout ? ' is-' + p.layout : '') + '"></div>';
    }).join('');
    deck.dots.innerHTML = deck.pages.length < 2 ? '' : deck.pages.map(function (p, i) {
      return '<button type="button" class="gym-deck-dot-btn" data-page="' + i + '">' + escapeHtml(i === 0 ? 'Now' : p.name) + '</button>';
    }).join('');
    // A new exercise or moment starts on its moment page; new numbers for the
    // same moment keep the page being looked at.
    goPage(sameMoment ? deck.page : 0);
  }

  if (deck.root) {
    deck.dots.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-page]');
      if (b) goPage(parseInt(b.dataset.page, 10));
    });
    // Swipe between pages.
    var swipe = null;
    deck.view.addEventListener('pointerdown', function (e) {
      if (deck.pages.length < 2) return;
      swipe = { x: e.clientX, y: e.clientY, id: e.pointerId, moved: false };
    });
    deck.view.addEventListener('pointermove', function (e) {
      if (!swipe || e.pointerId !== swipe.id) return;
      var dx = e.clientX - swipe.x;
      if (!swipe.moved && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(e.clientY - swipe.y)) {
        swipe.moved = true;
        deck.track.classList.add('is-dragging');
        try { deck.view.setPointerCapture(e.pointerId); } catch (_) {}
      }
      if (swipe.moved) deck.track.style.transform = 'translateX(calc(' + (-deck.page * 100) + '% + ' + dx + 'px))';
    });
    var endSwipe = function (e) {
      if (!swipe || e.pointerId !== swipe.id) return;
      var dx = e.clientX - swipe.x, moved = swipe.moved;
      swipe = null;
      deck.track.classList.remove('is-dragging');
      if (moved) goPage(dx < -60 ? deck.page + 1 : dx > 60 ? deck.page - 1 : deck.page);
    };
    deck.view.addEventListener('pointerup', endSwipe);
    deck.view.addEventListener('pointercancel', endSwipe);
  }

  // ─── Charts panel ─────────────────────────────────────────────────────
  // Open or closed as last left on this screen (open the first time).
  var chartsRail = $('gymChartsRail');
  function setCharts(open, remember) {
    document.body.classList.toggle('gym-charts-open', open);
    if (chartsRail) chartsRail.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (remember) { try { localStorage.setItem('pumpGymCharts', open ? '1' : '0'); } catch (_) {} }
    deck.key = '';
    scheduleRefresh();
  }
  var chartsPref = '1';
  try { chartsPref = localStorage.getItem('pumpGymCharts') || '1'; } catch (_) {}
  setCharts(chartsPref !== '0', false);
  if (chartsRail) chartsRail.addEventListener('click', function () {
    setCharts(!document.body.classList.contains('gym-charts-open'), true);
  });

  // ─── Picker drawer ────────────────────────────────────────────────────
  var drawer = { root: $('gymDrawer'), rail: $('gymRail'), scrim: $('gymScrim'), autoDate: '' };
  function setDrawer(open) {
    document.body.classList.toggle('gym-drawer-open', open);
    if (drawer.rail) drawer.rail.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  // The phone's empty-day hint points "below" to its picker; here it's the rail.
  var emptyShort = $('emptyPlanShort');
  if (emptyShort) emptyShort.textContent = 'You can also pick exercises: tap Exercises at the left.';
  var emptyFree = $('emptyFreeHint');
  if (emptyFree) emptyFree.textContent = 'Pick an exercise: tap Exercises at the left, or start a routine.';
  if (drawer.root && drawer.rail) {
    drawer.rail.addEventListener('click', function () { setDrawer(!document.body.classList.contains('gym-drawer-open')); });
    drawer.scrim.addEventListener('click', function () { setDrawer(false); });
    // Adding an exercise closes it (after index.js has added the rows). The
    // info button opens a dialog instead, so it leaves the drawer open.
    drawer.root.addEventListener('click', function (e) {
      var item = e.target.closest && e.target.closest('.exercise-item');
      if (item && !e.target.closest('.ex-icon-btn:not(.ex-plus-btn)')) setTimeout(function () { setDrawer(false); }, 150);
    });
  }
  // An empty day opens it, once per day viewed, so closing it sticks. Not
  // until the page has settled: index.js draws the day's rows after load.
  var settled = false;
  window.addEventListener('load', function () { setTimeout(function () { settled = true; scheduleRefresh(); }, 600); });
  function autoDrawer() {
    var day = viewedDate();
    if (!drawer.root || !settled || drawer.autoDate === day) return;
    drawer.autoDate = day;
    setDrawer(!log.querySelector('.workout-entry'));
  }

  // ─── Session complete ─────────────────────────────────────────────────
  // Once every planned set is logged (or the day is marked complete), the
  // panel shows the session: each exercise against last time, records, and
  // the session RPE, which the coach's progression reads. A tap on a row
  // goes back to that exercise's charts for a while.
  var summary = { at: 0, date: '', rpe: null, saving: false, error: false };
  function sessionComplete() {
    var day = localDateStr(new Date());
    if (viewedDate() !== day || !log.querySelector('.workout-entry')) return false;
    if (log.querySelector('.workout-entry.entry-uncommitted')) return false;
    if (typeof completionForDate === 'function' && completionForDate(day)) return true;
    var s = plannedSession(), items = (s && s.Items) || [];
    return items.length > 0 && items.every(function (it) {
      return rowsFor(it.ExerciseName).filter(isLogged).length >= Math.max(1, it.TargetSets || 0);
    });
  }
  function loadRating(date) {
    fetch('/api/session-feedback?since=' + encodeURIComponent(date))
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (j) {
        var rated = (Array.isArray(j) ? j : []).filter(function (f) { return f.Date === date && f.RPE != null; });
        if (rated.length && summary.rpe == null) { summary.rpe = rated[rated.length - 1].RPE; scheduleRefresh(); }
      })
      .catch(function () {});
  }
  function dayNames() {
    var seen = {}, out = [];
    log.querySelectorAll('.workout-entry:not(.entry-uncommitted)').forEach(function (r) {
      var n = rowName(r);
      if (n && !seen[n]) { seen[n] = true; out.push(n); }
    });
    return out;
  }
  function renderSummary() {
    var date = viewedDate(), names = dayNames(), G = window.GymCharts;
    var parts = names.map(function (n) {
      fetchContext(n, date);
      var sets = rowsFor(n).filter(isLogged).map(rowSet), got = deck.cache[n + '|' + date], it = planItemFor(n);
      var plan = it && it.TargetSets > 0 ? { sets: it.TargetSets, w: Number(it.TargetWeight) || 0, r: it.TargetRepsLow || 0 } : null;
      var D = got && got.data ? G.shape(got.data.Exercise || { Name: n }, got.data.Sessions || [], date, sets, plan) : null;
      return { name: n, sets: sets, D: D };
    });
    var key = 'summary|' + date + '|' + JSON.stringify(parts.map(function (p) { return [p.name, p.sets, !!p.D]; })) +
      '|' + summary.rpe + '|' + summary.saving + '|' + summary.error;
    if (key === deck.key) return;
    destroyCharts();
    deck.key = key;
    deck.exKey = '';
    deck.moment = 'summary';
    deck.pages = [];
    deck.root.style.removeProperty('--deck-color');
    deck.name.textContent = 'Session complete';
    var s = plannedSession();
    deck.what.textContent = (s && s.Label) || '';
    var list = parts.map(function (p) {
      var top = p.sets.reduce(function (m, t) { return t.w > m.w || (t.w === m.w && t.r > m.r) ? t : m; }, { w: 0, r: 0 });
      var D = p.D, how = '';
      if (D && !D.last) how = '<span class="gym-sum-first">First time</span>';
      else if (D && D.weighted && D.last && D.last.e1) {
        how = G.delta((D.today.e1 - D.last.e1) / D.last.e1 * 100, D) +
          (D.today.e1 > D.bestPast.e1 ? ' <span class="gym-record">Record</span>' : '');
      }
      if (D && D.planMet) how += ' <span class="gym-sum-plan">Plan met</span>';
      var c = exColor(p.name);
      return '<li class="gym-sum-row"><span class="gym-sum-dot"' + (c ? ' style="background:' + escapeHtml(c) + '"' : '') + '></span>' +
        '<span class="gym-sum-name">' + escapeHtml(p.name) + '</span>' +
        '<span class="gym-sum-sets">' + p.sets.length + (p.sets.length === 1 ? ' set' : ' sets') + ' · top ' + escapeHtml(setStr(top.w, top.r)) + '</span>' +
        '<span class="gym-sum-how">' + how + '</span></li>';
    }).join('');
    var btns = '';
    for (var v = 6; v <= 10; v += 0.5) {
      btns += '<button type="button" class="gym-rpe-btn' + (summary.rpe === v ? ' is-on' : '') + '" data-rpe="' + v + '"' +
        (summary.saving ? ' disabled' : '') + ' aria-pressed="' + (summary.rpe === v) + '">' + v + '</button>';
    }
    var said = summary.saving ? 'Saving…'
      : summary.error ? 'Couldn\'t save that. Tap a number again.'
      : summary.rpe != null ? 'Saved: RPE ' + summary.rpe + '. Tap another number to change it.'
      : '6 easy · 8 two reps left in the tank · 10 nothing left';
    deck.track.style.transform = '';
    deck.track.innerHTML = '<div class="gym-deck-page is-summary"><ul class="gym-sum">' + list + '</ul>' +
      '<div class="gym-rpe" role="group" aria-labelledby="gymRpeQ"><div class="gym-rpe-q" id="gymRpeQ">How hard was the session?</div>' +
      '<div class="gym-rpe-btns">' + btns + '</div><div class="gym-rpe-said" aria-live="polite">' + said + '</div></div></div>';
    deck.dots.innerHTML = '';
  }
  if (deck.root) deck.track.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-rpe]');
    if (!b || summary.saving) return;
    var v = Number(b.dataset.rpe), date = viewedDate(), prev = summary.rpe;
    summary.rpe = v;
    summary.saving = true;
    summary.error = false;
    scheduleRefresh();
    // The phone's Rate session form posts here too (session_feedback, keyed
    // by date; the latest rating for a date wins).
    fetch('/feedback/', { method: 'POST', body: new URLSearchParams({ rpe: String(v), rpe_date: date }), redirect: 'manual' })
      .then(function (r) { if (r.type !== 'opaqueredirect' && !r.ok) throw new Error('HTTP ' + r.status); })
      .catch(function () { summary.rpe = prev; summary.error = true; })
      .then(function () { summary.saving = false; scheduleRefresh(); });
  });
  // showSummary: the session is complete and no row has been tapped since.
  function showSummary() {
    if (!sessionComplete()) { summary.at = 0; return false; }
    var day = viewedDate();
    if (!summary.at || summary.date !== day) {
      summary.at = Date.now();
      if (summary.date !== day) { summary.date = day; summary.rpe = null; loadRating(day); }
      // Opened for this, once; closing it again sticks.
      if (!document.body.classList.contains('gym-charts-open')) setCharts(true, false);
    }
    var tapped = Math.max(current.touchedAt, current.pickedAt);
    return !(tapped > summary.at && Date.now() - tapped < TOUCH_TTL);
  }

  function renderNow() {
    var name = activeName();
    current.name = name;
    log.querySelectorAll('.workout-entry-group.gym-active').forEach(function (g) { g.classList.remove('gym-active'); });
    var rows = name ? rowsFor(name) : [];
    var grp = rows.length && rows[0].closest('.workout-entry-group');
    if (grp) grp.classList.add('gym-active');
    autoDrawer();
    if (deck.root && showSummary()) {
      if (document.body.classList.contains('gym-charts-open')) renderSummary();
      return;
    }
    renderDeck(name);
  }

  var refreshTimer = null;
  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(renderNow, 120);
  }
  new MutationObserver(function (muts) {
    for (var i = 0; i < muts.length; i++) {
      muts[i].addedNodes.forEach(function (n) { if (n.nodeType === 1) noSoftKeyboard(n); });
    }
    scheduleRefresh();
  }).observe(log, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-set-id'] });
  // Typed values show in the panel's chips as they change.
  log.addEventListener('input', scheduleRefresh);
  // The Voltra arming a set changes no row markup by itself straight away.
  setInterval(function () {
    var vs = (typeof _voltraState === 'object' && _voltraState) || null;
    var id = vs ? vs.ArmedSetID : 0;
    if (id !== current._armed) { current._armed = id; scheduleRefresh(); }
  }, 1000);
  renderNow();

  // ─── Wake / sleep / self-reload ───────────────────────────────────────
  // gym-voice.js listens for gym:wake / gym:sleep: the mic is on only while
  // the screen is.
  function sleep() {
    if (kp.input) closeKeypad(true);
    document.body.classList.add('sleeping');
    document.dispatchEvent(new CustomEvent('gym:sleep'));
  }
  function wake() {
    if (!document.body.classList.contains('sleeping')) return;
    document.body.classList.remove('sleeping');
    document.dispatchEvent(new CustomEvent('gym:wake'));
    holdWakeLock();
    // Back from standby on a new day (overnight): show today.
    if (viewedDate() !== localDateStr(new Date()) && typeof goToToday === 'function') goToToday();
  }
  keepOpen('/api/wall/stream', function (es) {
    attachWallEvents(es, {
      buildSHA: window._gymBuildSHA, onWake: wake, onSleep: sleep, tag: 'gym',
      // A deploy waits for a quiet moment: no rest running, no number being
      // entered, nothing unsaved.
      canReload: function () {
        if (rest.state !== 'idle' || kp.input) return false;
        var rows = log.querySelectorAll('.workout-entry');
        for (var i = 0; i < rows.length; i++) if (rows[i].dataset.dirty === 'true' || rows[i]._saveInFlight) return false;
        return true;
      },
    });
  });
  // ─── Kiosk API (gym-voice.js) ─────────────────────────────────────────
  // Voice commands act through these, the same paths a tap takes, so
  // nothing here saves anything itself either.
  window.GymKiosk = {
    activeName: activeName,
    upNext: upNext,
    rowsFor: rowsFor,
    isLogged: isLogged,
    rowSet: rowSet,
    rowName: rowName,
    restState: function () { return { state: rest.state, endAt: rest.endAt, duration: rest.duration, name: rest.name }; },
    restoreRest: function (s) {
      rest.state = s.state; rest.endAt = s.endAt; rest.duration = s.duration; rest.name = s.name;
      if (s.state === 'idle') clearInterval(rest.timer); else runRest();
      saveRest();
      renderRest();
      scheduleRefresh();
    },
    startRest: startRest,
    stopRest: stopRest,
    setRest: setRest,
    adjustRest: adjustRest,
    // Write a number field as the keypad does: input, then a committed change.
    writeField: function (inp, v) {
      if (kp.input) closeKeypad(true);
      inp.value = String(v);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
    },
    fmtNum: fmtNum,
    awake: function () { return !document.body.classList.contains('sleeping'); },
  };

  $('gymSleep').addEventListener('click', function () {
    wake();
    fetch('/api/wall/wake', { method: 'POST' }).catch(function () {});
  });
})();
