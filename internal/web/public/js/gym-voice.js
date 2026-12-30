// Voice commands on the gym touchscreen (/gym/): "pump, 135 for 8".
//
// While the screen is awake the page streams its microphone to PUMP over
// /api/voice (16 kHz mono PCM, from gym-voice-worklet.js). PUMP listens for
// the wake word, transcribes the command with the in-cluster whisper and
// sends back what it parsed. Audio never leaves the network and is never
// stored. Asleep (gym:sleep from gym.js), the mic is closed.
//
// A command is carried out here through the same controls a tap uses (the
// row's ✓ and ✕, Add set, the picker, the Voltra's LOAD, the rest timer via
// window.GymKiosk), so index.js and voltra.js save, guard and undo exactly
// as they do for a tap. Each one shows in a banner with Undo and gets a short
// spoken reply (Kokoro, via /api/voice/say).
//
// Voice is best-effort: unconfigured, the mic chip never shows; with a
// service down, it says so and taps work as always.
(function () {
  'use strict';

  var K = window.GymKiosk;
  var chip = document.getElementById('gymVoiceChip');
  var banner = document.getElementById('gymVoice');
  if (!K || !chip || !banner || !window.WebSocket || !navigator.mediaDevices) return;

  var me = document.currentScript;
  var WORKLET = (me && me.dataset.worklet) || '/fs/public/js/gym-voice-worklet.js';
  var MUTE_KEY = 'pumpGymVoiceMuted';
  var UNDO_MS = 10000, BANNER_MS = 6000, UNDO_TTL = 120000;

  var cfg = { enabled: false, tts: false, word: 'pump' };
  var mic = null;      // { stream, ctx, node }
  var ws = null;
  var want = false;    // should be streaming (awake, enabled, not muted)
  var retry = null;
  var lastUndo = null; // { fn, label, at }

  // ─── Chip ─────────────────────────────────────────────────────────────
  var chipText = chip.querySelector('.gym-voice-chip-text');
  var chipIcon = chip.querySelector('i');
  function setChip(state) {
    chip.dataset.state = state;
    var t = {
      off: 'Voice off', wait: 'Voice…', ready: 'Say “' + String(cfg.word).replace(/_/g, ' ') + '”',
      listening: 'Listening…', working: 'Working…', error: 'Voice unavailable', blocked: 'Mic blocked',
    }[state] || '';
    chipText.textContent = t;
    chipIcon.className = 'bi ' + (state === 'off' || state === 'error' || state === 'blocked' ? 'bi-mic-mute' : 'bi-mic');
    chip.setAttribute('aria-pressed', state === 'off' ? 'false' : 'true');
  }
  function muted() { try { return sessionStorage.getItem(MUTE_KEY) === '1'; } catch (_) { return false; } }
  chip.addEventListener('click', function () {
    var m = !muted();
    try { sessionStorage.setItem(MUTE_KEY, m ? '1' : '0'); } catch (_) {}
    sync();
  });

  // ─── Banner ───────────────────────────────────────────────────────────
  var bHeard = banner.querySelector('.gym-voice-heard');
  var bText = banner.querySelector('.gym-voice-text');
  var bChoices = banner.querySelector('.gym-voice-choices');
  var bUndo = banner.querySelector('.gym-voice-undo');
  var bTimer = null;
  function show(state, heard, text, opts) {
    opts = opts || {};
    clearTimeout(bTimer);
    banner.dataset.state = state;
    bHeard.textContent = heard ? '“' + heard + '”' : '';
    bText.textContent = text || '';
    bChoices.innerHTML = '';
    (opts.choices || []).forEach(function (c) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'gym-btn gym-voice-choice';
      b.textContent = c.label;
      b.addEventListener('click', c.fn);
      bChoices.appendChild(b);
    });
    bUndo.hidden = !opts.undo;
    banner.hidden = false;
    if (opts.stay) return;
    bTimer = setTimeout(hide, opts.ms || (opts.undo ? UNDO_MS : BANNER_MS));
  }
  function hide() { clearTimeout(bTimer); banner.hidden = true; }
  bUndo.addEventListener('click', function () { runUndo(true); });

  // ─── Sound ────────────────────────────────────────────────────────────
  var playCtx = null;
  // A soft two-note blip when the wake word is heard.
  function blip() {
    try {
      playCtx = playCtx || new (window.AudioContext || window.webkitAudioContext)();
      var t = playCtx.currentTime;
      [660, 880].forEach(function (f, i) {
        var o = playCtx.createOscillator(), g = playCtx.createGain();
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t + i * 0.09);
        g.gain.exponentialRampToValueAtTime(0.18, t + i * 0.09 + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.09 + 0.08);
        o.connect(g).connect(playCtx.destination);
        o.start(t + i * 0.09);
        o.stop(t + i * 0.09 + 0.1);
      });
    } catch (_) {}
  }
  var speaking = null;
  function say(text) {
    if (!cfg.tts || !text) return;
    try {
      if (speaking) speaking.pause();
      speaking = new Audio('/api/voice/say?text=' + encodeURIComponent(text.slice(0, 120)));
      speaking.play().catch(function () {});
    } catch (_) {}
  }

  // ─── Mic + socket ─────────────────────────────────────────────────────
  function sync() {
    want = cfg.enabled && K.awake() && !muted();
    if (want) start(); else stop();
  }
  function start() {
    if (!mic) {
      setChip('wait');
      openMic().then(function () { if (want) connect(); else stop(); }, function () { setChip('blocked'); });
      return;
    }
    connect();
  }
  function openMic() {
    return navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    }).then(function (stream) {
      var AC = window.AudioContext || window.webkitAudioContext;
      var ctx;
      try { ctx = new AC({ sampleRate: 16000 }); } catch (_) { ctx = new AC(); }
      return ctx.audioWorklet.addModule(WORKLET).then(function () {
        var src = ctx.createMediaStreamSource(stream);
        var node = new AudioWorkletNode(ctx, 'pump-voice-capture');
        node.port.onmessage = function (e) {
          // A socket that can't keep up drops frames rather than queueing them.
          if (ws && ws.readyState === 1 && ws.bufferedAmount < 65536) ws.send(e.data);
        };
        src.connect(node);
        mic = { stream: stream, ctx: ctx, node: node, src: src };
      }).catch(function (err) {
        stream.getTracks().forEach(function (t) { t.stop(); });
        try { ctx.close(); } catch (_) {}
        throw err;
      });
    });
  }
  function connect() {
    if (ws || !want) return;
    clearTimeout(retry);
    var sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/voice');
    sock.binaryType = 'arraybuffer';
    ws = sock;
    sock.onmessage = function (e) {
      var ev;
      try { ev = JSON.parse(e.data); } catch (_) { return; }
      onEvent(ev);
    };
    sock.onclose = function () {
      if (ws !== sock) return;
      ws = null;
      if (!want) return;
      setChip('error');
      retry = setTimeout(connect, 5000);
    };
  }
  function stop() {
    clearTimeout(retry);
    if (ws) { var s = ws; ws = null; try { s.close(); } catch (_) {} }
    if (mic) {
      try { mic.src.disconnect(); mic.node.disconnect(); } catch (_) {}
      mic.stream.getTracks().forEach(function (t) { t.stop(); });
      try { mic.ctx.close(); } catch (_) {}
      mic = null;
    }
    hide();
    setChip(muted() ? 'off' : 'wait');
  }

  var heard = '';
  function onEvent(ev) {
    switch (ev.type) {
      case 'ready': setChip('ready'); break;
      case 'error': setChip('error'); break;
      case 'listening':
        heard = '';
        setChip('listening');
        blip();
        show('listening', '', 'Listening…', { stay: true });
        break;
      case 'heard':
        heard = ev.text || '';
        setChip('working');
        break;
      case 'unknown':
        setChip('ready');
        show('unknown', ev.text, ev.text ? 'Didn’t catch that' : 'Didn’t hear a command', { ms: 4000 });
        break;
      case 'command':
        setChip('ready');
        run(ev.intent || {});
        break;
    }
  }

  // ─── Commands ─────────────────────────────────────────────────────────
  function Fail(msg) { this.msg = msg; }
  function fail(msg) { throw new Fail(msg); }

  function run(it) {
    if (it.kind === 'undo') { runUndo(false); return; }
    var text = heard || it.text || '';
    var res;
    try {
      res = (COMMANDS[it.kind] || function () { fail('Not a command'); })(it);
    } catch (e) {
      if (!(e instanceof Fail)) throw e;
      show('fail', text, e.msg, { ms: 5000 });
      say(e.msg);
      return;
    }
    if (!res) { hide(); return; }
    if (res.undo) lastUndo = { fn: res.undo, label: res.msg, at: Date.now() };
    show(res.state || 'done', text, res.msg, { undo: !!res.undo, choices: res.choices, ms: res.ms });
    say(res.say);
  }
  function runUndo(tapped) {
    var u = lastUndo;
    lastUndo = null;
    if (!u || Date.now() - u.at > UNDO_TTL) {
      if (!tapped) { show('fail', '', 'Nothing to undo', { ms: 3000 }); say('Nothing to undo'); }
      else hide();
      return;
    }
    u.fn();
    show('done', '', 'Undone: ' + u.label, { ms: 3000 });
    say('Undone');
  }

  function current() {
    var name = K.activeName();
    if (!name) fail('Add an exercise first');
    return name;
  }
  function inp(row, field) { return row && row.querySelector('input[name="' + field + '"]'); }
  function isVoltraRow(row) { return row && row.classList.contains('voltra-set'); }
  function setNo(name, row) { return K.rowsFor(name).indexOf(row) + 1; }
  function setStr(w, r) { return w > 0 ? K.fmtNum(w) + ' × ' + r : r + ' reps'; }
  function sayNums(w, r) { return w > 0 ? K.fmtNum(w) + ' for ' + r : r + ' reps'; }
  function vs() { return (typeof _voltraState === 'object' && _voltraState) || {}; }

  // A bare number goes to whichever of the row's weight or reps it is
  // nearer, by ratio: "8" on a 135 × 10 row is reps; "140" is weight.
  function resolve(it, row) {
    var cur = K.rowSet(row), w = it.weight, r = it.reps;
    if (it.num != null) {
      var n = it.num, toReps;
      if (!(cur.w > 0)) toReps = !(n > 50 && cur.r > 0) && (n === Math.floor(n));
      else if (!(cur.r > 0)) toReps = n <= 30 && n === Math.floor(n);
      else toReps = n === Math.floor(n) && Math.abs(Math.log(n / cur.r)) < Math.abs(Math.log(n / cur.w));
      if (n <= 0) toReps = false;
      if (toReps) r = n; else w = n;
    }
    return { w: w, r: r };
  }
  // Write weight/reps onto a row; returns a function that puts them back.
  function writeNums(row, v) {
    var prev = [];
    [['weight', v.w], ['reps', v.r]].forEach(function (p) {
      var f = inp(row, p[0]);
      if (p[1] == null || !f) return;
      prev.push([p[0], f.value]);
      if (String(f.value) !== String(p[1])) K.writeField(f, p[1]);
    });
    return prev;
  }
  function addSetRow(name) {
    var rows = K.rowsFor(name);
    var grp = rows.length && rows[rows.length - 1].closest('.workout-entry-group');
    var btn = grp && grp.querySelector('.group-add-set');
    if (!btn) fail('Can’t add a set to ' + name);
    btn.click();
    var now = K.rowsFor(name);
    if (now.length <= rows.length) fail('Can’t add a set to ' + name);
    return now[now.length - 1];
  }
  // Remove the row at index i of name's rows, by its ✕ (index.js offers its
  // own undo toast for a logged set; an unsaved row just goes).
  function removeAt(name, i) {
    var row = K.rowsFor(name)[i];
    var del = row && (row.querySelector('.entry-del-btn') || row.querySelector('.entry-reject-btn'));
    if (del) del.click();
  }

  function addExercise(name) {
    var items = document.querySelectorAll('#exercisePicker .exercise-item, .exercise-item');
    var item = null;
    for (var i = 0; i < items.length; i++) if (items[i].dataset.name === name) { item = items[i]; break; }
    var btn = item && item.querySelector('.ex-name-btn');
    if (!btn) fail('Can’t find ' + name);
    var before = K.rowsFor(name).length;
    btn.click();
    return {
      msg: 'Added ' + name, say: 'Added ' + name,
      undo: function () {
        var rows = K.rowsFor(name);
        for (var j = rows.length - 1; j >= before; j--) if (!K.isLogged(rows[j])) removeAt(name, j);
      },
    };
  }

  function restSay(secs) {
    var m = Math.floor(secs / 60), s = secs % 60;
    if (!m) return s + ' seconds';
    return m + (m === 1 ? ' minute' : ' minutes') + (s ? ' ' + s : '');
  }
  function restUndo() {
    var snap = K.restState();
    return function () { K.restoreRest(snap); };
  }

  var COMMANDS = {
    log_set: function (it) {
      var name = current();
      var rows = K.rowsFor(name);
      var row = rows.filter(function (r) { return r.querySelector('.entry-confirm-btn') && !isVoltraRow(r); })[0];
      if (!row && rows.some(isVoltraRow)) fail('Voltra sets log from the trainer: say “load”');
      if (!row) row = addSetRow(name);
      var v = resolve(it, row);
      writeNums(row, v);
      var cur = K.rowSet(row);
      if (!(cur.r > 0)) fail('How many reps?');
      var n = setNo(name, row), idx = n - 1;
      var restBefore = restUndo();
      var ok = row.querySelector('.entry-confirm-btn');
      if (!ok) fail('Can’t log that set');
      ok.click();
      return {
        msg: 'Set ' + n + ' logged · ' + setStr(cur.w, cur.r),
        say: 'Set ' + n + ', ' + sayNums(cur.w, cur.r),
        undo: function () { removeAt(name, idx); restBefore(); },
      };
    },
    add_set: function () {
      var name = current();
      var row = addSetRow(name), n = setNo(name, row);
      return { msg: 'Set ' + n + ' added · ' + name, say: 'Set ' + n + ' added', undo: function () { removeAt(name, n - 1); } };
    },
    edit_set: function (it) {
      var name = current();
      var rows = K.rowsFor(name), row;
      if (it.set === -1) row = rows.filter(K.isLogged).pop();
      else row = rows[it.set - 1];
      if (!row) fail(it.set === -1 ? 'No set logged yet' : 'There’s no set ' + it.set);
      var st = vs();
      if (isVoltraRow(row) && String(st.ArmedSetID) === row.dataset.setId && (st.Loaded || st.WantLoad)) fail('Unload the trainer first');
      var v = resolve(it, row), n = setNo(name, row);
      var prev = writeNums(row, v);
      var cur = K.rowSet(row);
      return {
        msg: 'Set ' + n + ' · ' + setStr(cur.w, cur.r), say: 'Set ' + n + ', ' + sayNums(cur.w, cur.r),
        undo: function () {
          var r = K.rowsFor(name)[n - 1];
          if (r) prev.forEach(function (p) { var f = inp(r, p[0]); if (f) K.writeField(f, p[1]); });
        },
      };
    },
    delete_last: function () {
      var name = current();
      var rows = K.rowsFor(name);
      var logged = rows.filter(K.isLogged);
      if (!logged.length) fail('No set logged yet');
      var row = logged[logged.length - 1], n = setNo(name, row);
      removeAt(name, n - 1);
      return {
        msg: 'Set ' + n + ' deleted', say: 'Set ' + n + ' deleted',
        // index.js holds the delete for its own Undo toast; this is that button.
        undo: function () {
          var t = document.getElementById('undoToast');
          var b = t && !t.hidden && t.querySelector('.undo-toast-btn');
          if (b) b.click();
        },
      };
    },
    add_exercise: function (it) {
      var c = it.candidates || [];
      if (!c.length) fail('No exercise by that name');
      if (it.sure) return addExercise(c[0].name);
      return {
        state: 'choose', msg: 'Did you mean…', say: 'Which one?', ms: 10000,
        choices: c.map(function (m) {
          return { label: m.name, fn: function () { run({ kind: 'add_exercise', candidates: [m], sure: true }); } };
        }),
      };
    },
    rest: function (it) {
      var undo = restUndo(), name = current();
      if (it.secs) K.setRest(name, it.secs); else K.startRest(name);
      var secs = K.restState().duration;
      return { msg: 'Rest ' + Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0'), say: 'Resting ' + restSay(secs), undo: undo };
    },
    rest_skip: function () {
      if (K.restState().state === 'idle') fail('No rest running');
      var undo = restUndo();
      K.stopRest();
      return { msg: 'Rest skipped', say: 'Skipped', undo: undo };
    },
    rest_adjust: function (it) {
      var undo = restUndo();
      K.adjustRest(it.delta);
      var d = Math.abs(it.delta);
      return { msg: (it.delta > 0 ? '+' : '−') + d + ' s rest', say: (it.delta > 0 ? 'Plus ' : 'Minus ') + restSay(d), undo: undo };
    },
    voltra_load: function (it) {
      var name = current();
      var rows = K.rowsFor(name);
      if (!rows.some(isVoltraRow)) fail(name + ' isn’t on the Voltra');
      var st = vs();
      if (st.Loaded || st.WantLoad) fail('Already loaded: say “unload” first');
      var row = rows.filter(function (r) { return isVoltraRow(r) && !K.isLogged(r); })[0] || addSetRow(name);
      if (it.lb) writeNums(row, { w: it.lb });
      var lb = K.rowSet(row).w;
      if (!(lb > 0)) fail('What weight?');
      var btn = row.querySelector('.voltra-load-btn');
      if (!btn) fail('Can’t load the trainer');
      btn.click();
      // voltra.js reports what happened on the row; there's no undo past
      // the trainer, "unload" releases it.
      return { msg: 'Loading ' + K.fmtNum(lb) + ' lb · say “unload” to release', say: 'Loading ' + K.fmtNum(lb) };
    },
    voltra_unload: function () {
      var st = vs();
      if (!(st.Loaded || st.WantLoad)) fail('Nothing is loaded');
      var row = document.querySelector('#todayEx .workout-entry[data-set-id="' + st.ArmedSetID + '"]');
      var btn = row && row.querySelector('.voltra-load-btn');
      if (!btn) fail('Can’t find the loaded set');
      btn.click();
      return { msg: 'Unloaded', say: 'Unloaded' };
    },
    cancel: function () { return null; },
  };

  // ─── Lifecycle ────────────────────────────────────────────────────────
  document.addEventListener('gym:wake', sync);
  document.addEventListener('gym:sleep', sync);
  fetch('/api/voice/config').then(function (r) { return r.ok ? r.json() : null; }).then(function (c) {
    if (!c || !c.enabled) return;
    cfg = c;
    chip.hidden = false;
    setChip(muted() ? 'off' : 'wait');
    sync();
  }).catch(function () {});

  // For tests and the console: run a command as if it had been spoken.
  window.GymVoice = { run: run, onEvent: onEvent };
})();
