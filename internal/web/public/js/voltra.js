// Voltra phase-2 controls on the workout page.
//
// Two states matter and they are not the same thing:
//
//   armed   this set is what the trainer's telemetry will be attributed to
//   loaded  the motor is confirmed engaged at this set's weight
//
// Recording needs BOTH. An armed-but-unloaded set is the dangerous one — you
// would do the set and nothing would be recorded — so it is drawn as
// deliberately unfinished (ghosted, dashed, no fill) and only becomes solid
// once the sidecar confirms the motor is engaged. Absence of substance reads
// as "not ready" from across the room, without reading text and without
// relying on colour.
//
// The page never talks to the trainer. It writes intent to PUMP; the sidecar
// does the hardware and reports back. So `loaded` here always means "the
// sidecar told us the read-back matched", never "we asked for it".

var _voltraState = {ArmedSetID: 0, WantLoad: false, Loaded: false, Error: '', CompletedSeq: 0};

// The last completion sequence this page has applied. The server bumps
// CompletedSeq once per finished set; we act only on a higher value, so an SSE
// reconnect — which re-sends the current state — or any duplicate delivery
// never applies the same set twice. This is what makes the trainer update the
// row exactly once instead of the old sidecar appending a duplicate.
// The last trainer completion applied, kept across page loads on this
// device: a reload (or reopening the app) must not apply the server's last
// completion again — as an extra set, or over a correction made since.
// (Matched on seq, set and reps together: the server's seq restarts at 1
// after a restart, so a bare "seq <= last" would ignore every later set.)
var _voltraLastSeq = 0;
var _voltraBoot = '';
function voltraLastApplied() {
    try { return JSON.parse(voltraLoad('pumpVoltraLastApplied') || 'null'); } catch (_) { return null; }
}
// Device storage shared by this device's tabs, with the session's as a
// fallback when it's blocked.
function voltraLoad(k) {
    try { var v = window.localStorage.getItem(k); if (v != null) return v; } catch (_) {}
    try { return window.sessionStorage.getItem(k); } catch (_) { return null; }
}
function voltraStore(k, v) {
    try { window.localStorage.setItem(k, v); return; } catch (_) {}
    try { window.sessionStorage.setItem(k, v); } catch (_) {}
}

// voltraFlagged reports whether an exercise is performed on the trainer.
// Driven by the per-exercise checkbox, not the name — plenty of exercises have
// "cable" in the name and run off a plate stack.
function voltraFlagged(name) {
    if (!name || !window._allExs) return false;
    var want = String(name).trim().toLowerCase();
    return window._allExs.some(function(ex) {
        return ex.Voltra && String(ex.Name || '').trim().toLowerCase() === want;
    });
}

function voltraEntryName(entry) {
    var el = entry.querySelector('input[name="name"]');
    return el ? el.value : '';
}

// voltraDecorate adds the per-set control to a workout entry, if its exercise
// uses the trainer. Idempotent — safe to call on re-render.
function voltraDecorate(entry) {
    if (!entry || entry.querySelector('.voltra-ctl')) return;
    if (!voltraFlagged(voltraEntryName(entry))) return;

    entry.classList.add('voltra-set');

    var controls = entry.querySelector('.entry-controls');
    if (!controls) return;

    var box = document.createElement('div');
    box.className = 'voltra-ctl';
    box.innerHTML =
        '<button type="button" class="voltra-load-btn" title="Set the weight on the trainer and engage">' +
            'LOAD</button>';
    // The trainer's status gets a full-width line of its own under the set,
    // where it can wrap: on the set's line it pushed ✓ away, and squeezed
    // into the caption it was cut off or ran under the buttons.
    var status = document.createElement('span');
    status.className = 'voltra-status';
    status.setAttribute('aria-live', 'polite');
    var body = entry.querySelector('.entry-body');
    if (body) body.appendChild(status); else box.appendChild(status);

    // LOAD sits in the row's action column, just before ✓, so ✓ stays the
    // last control and lines up with every other exercise; markup order is
    // visual order, so tab order matches the screen.
    var actions = entry.querySelector('.entry-actions');
    var confirmBtn = actions && actions.querySelector('.entry-confirm-btn');
    if (actions) actions.insertBefore(box, confirmBtn);
    else controls.appendChild(box);

    box.querySelector('.voltra-load-btn').addEventListener('click', function(ev) {
        ev.stopPropagation();
        voltraToggleLoad(entry);
    });

    // The trainer only takes whole pounds (the sidecar rounds anything else,
    // so a logged 17.5 would really be lifted at 18). The weight field steps
    // by 1, a suggested fractional value is rounded up front, and a typed one
    // is rounded on change with a note, so the log always matches the motor.
    var wIn = entry.querySelector('input[name="weight"]');
    if (wIn) {
        wIn.step = '1';
        wIn.inputMode = 'numeric';
        if (!voltraSetId(entry) && voltraFractional(wIn.value)) {
            wIn.value = String(Math.round(Number(wIn.value)));
        }
        wIn.addEventListener('input', function() { voltraPaint(entry); });
        var rIn = entry.querySelector('input[name="reps"]');
        if (rIn) rIn.addEventListener('input', function() { voltraChip(entry); });
        wIn.addEventListener('change', function() { voltraWholePound(entry); });
    }

    voltraPaint(entry);
}

// Clicking anywhere on a Voltra row makes it the current set. The pointer
// drifts for real reasons — the device splits a set on a long pause, a set is
// redone or skipped, the sidecar reconnects — and because the pointer selects
// the weight written to the motor, it has to be correctable without ceremony.
function voltraBindRowClick(entry) {
    if (!entry || entry.dataset.voltraBound) return;
    if (!voltraFlagged(voltraEntryName(entry))) return;
    entry.dataset.voltraBound = '1';
    entry.addEventListener('click', function(ev) {
        if (ev.target.closest('input, button, .voltra-ctl')) return;
        // A suggestion isn't logged by a stray tap: re-pointing the trainer
        // only applies to sets already logged. A suggestion is logged and
        // loaded by its Load button (or ✓).
        if (entry.classList.contains('entry-uncommitted') || !voltraSetId(entry)) return;
        // The set already armed: a tap on its row (dismissing the keyboard)
        // must never re-arm it — that would change the motor's weight under
        // load. Only Unload/Load change a loaded set's weight.
        if (_voltraState && _voltraState.ArmedSetID === voltraSetId(entry)) return;
        // Nor point the trainer elsewhere while it's holding a load.
        if (_voltraState && (_voltraState.Loaded || _voltraState.WantLoad)) return;
        voltraArm(entry);
    });
}

// Sets a Load press logged that the trainer hasn't confirmed yet, by set id.
// Kept in sessionStorage (not on the row), so a redraw, a day change or a
// reload can't lose the "keep it only once Loaded" promise.
var VOLTRA_PENDING_KEY = 'pumpVoltraLoadPending';
// After this long without the trainer confirming, the row says so (an
// asleep trainer or a dropped gym BLE proxy is the usual cause).
var VOLTRA_SLOW_MS = 12000;
function voltraPendingMap() {
    try { return JSON.parse(sessionStorage.getItem(VOLTRA_PENDING_KEY) || '{}') || {}; } catch (_) { return {}; }
}
function voltraPending(sid) { return !!(sid && voltraPendingMap()[String(sid)]); }
function voltraSetPending(sid, on, entry) {
    if (!sid) return;
    var m = voltraPendingMap();
    if (on) {
        m[String(sid)] = { name: entry ? voltraEntryName(entry) : '', day: (document.getElementById('formDate') || {}).value || '',
                           sugg: entry ? voltraSuggestion(entry) : null, at: Date.now() };
        // Repaint once it's been waiting long enough to say so.
        setTimeout(function() {
            var row = document.querySelector('#todayEx .workout-entry[data-set-id="' + sid + '"]');
            if (row && voltraPending(sid)) voltraPaint(row);
        }, VOLTRA_SLOW_MS + 50);
    }
    else delete m[String(sid)];
    try {
        if (Object.keys(m).length) sessionStorage.setItem(VOLTRA_PENDING_KEY, JSON.stringify(m));
        else sessionStorage.removeItem(VOLTRA_PENDING_KEY);
    } catch (_) {}
}

// voltraSuggestion: what's needed to put this row back as a suggestion.
function voltraSuggestion(entry) {
    var nameEl = entry.querySelector('input[data-exname]') || entry.querySelector('input[name="name"]');
    return {
        name: nameEl ? nameEl.value : voltraEntryName(entry),
        weight: (entry.querySelector('input[name="weight"]') || {}).value || '',
        reps: (entry.querySelector('input[name="reps"]') || {}).value || '',
        color: entry.dataset.exerciseColor || '',
        target: String(entry.dataset.target || '').replace(/ · last [^·]*$/, ''),
    };
}

// voltraLiveDay: the trainer is only driven from the day being trained —
// today, or the day a workout running past midnight is held on. On any other
// day a Voltra row is an ordinary logged set: Load there would arm an old set
// and the next reps the trainer reported would overwrite it.
function voltraLiveDay(day) {
    var shown = day || (document.getElementById('formDate') || {}).value || '';
    if (!shown) return true;
    if (typeof localDateStr !== 'function') return true;
    var now = localDateStr(new Date());
    if (shown === now) return true;
    // Yesterday, while a workout started then is still going past midnight.
    var y = new Date(); y.setDate(y.getDate() - 1);
    if (shown !== localDateStr(y)) return false;
    if (typeof _stayingOnDay !== 'undefined' && _stayingOnDay === shown) return true;
    var lastDay = '';
    try { lastDay = window.sessionStorage.getItem('pumpLastLogDay') || ''; } catch (_) {}
    return lastDay === shown && typeof sessionInProgress === 'function' && sessionInProgress();
}

function voltraSetId(entry) {
    var sid = entry.dataset.setId;
    return sid ? parseInt(sid, 10) : 0;
}

// voltraEntryBySetId finds the workout row for a PUMP set id, or null.
function voltraEntryBySetId(sid) {
    if (!sid) return null;
    var entries = document.querySelectorAll('.workout-entry');
    for (var i = 0; i < entries.length; i++) {
        if (voltraSetId(entries[i]) === sid) return entries[i];
    }
    return null;
}

// voltraMaybeApplyCompletion acts on a finished set the trainer just reported.
// The server carries the rep count (CompletedReps) for the set it was attributed
// to (CompletedSetID) plus a monotonic CompletedSeq. We apply each seq exactly
// once: write the reps into that set's own row, stamp its provenance, let the
// existing per-set autosave PATCH it in place, then advance to the next Voltra
// set. Nothing here creates a row — the set the athlete already has is updated.
function voltraMaybeApplyCompletion(state) {
    var seq = state.CompletedSeq || 0;
    // No completion yet in this run of PUMP: after the page has seen one,
    // that's a restart (a running PUMP's count never goes back to 0).
    if (!seq) { if (_voltraLastSeq > 0) _voltraLastSeq = 0; if (state.Boot) _voltraBoot = state.Boot; return; }
    // A new run of PUMP (it restarted; its count starts again at 1): the
    // page's guard starts again too.
    if (state.Boot && state.Boot !== _voltraBoot) {
        if (_voltraBoot) _voltraLastSeq = 0;
        _voltraBoot = state.Boot;
    }
    if (seq <= _voltraLastSeq) return;
    // Sets the trainer recorded while this page wasn't listening (a locked
    // phone) come through as a jump: only the last one's reps are here.
    var missed = _voltraLastSeq > 0 ? seq - _voltraLastSeq - 1 : 0;
    var firstSeen = _voltraLastSeq === 0;
    // Mark applied before doing the work: even if the arm below round-trips and
    // re-delivers this same state, the guard above now rejects it.
    _voltraLastSeq = seq;
    var sid0 = state.CompletedSetID || 0;
    var la = voltraLastApplied();
    // Already applied (this device, or another tab of it): the set is done.
    if (la && la.seq === seq && la.sid === sid0 && la.reps === state.CompletedReps && (la.boot || '') === (state.Boot || '')) { voltraDoneAdd(sid0); return; }
    // The first report a page sees, for a set already saved from the trainer
    // (another device, or a page without storage, applied it): that's the
    // server's last report, not a new set — never written over the set
    // (Rob may have corrected it since).
    var set0 = (window._allSets || []).find(function(x) { return x.ID === sid0; });
    if (firstSeen && set0 && set0.Source === 'voltra') { voltraDoneAdd(sid0); return; }
    voltraStore('pumpVoltraLastApplied', JSON.stringify({ seq: seq, sid: sid0, reps: state.CompletedReps, boot: state.Boot || '' }));

    var entry = voltraEntryBySetId(state.CompletedSetID || 0);
    // The set the trainer was loaded on was removed (deleted, or in its Undo
    // window): this is a set Rob did, so it goes to that exercise as a row
    // to ✓ rather than into a set that's gone.
    var gone = voltraGoneSet(sid0);
    if (gone) {
        if (gone.Date && !voltraLiveDay(gone.Date)) return;
        voltraRecordedForGone(gone, state.CompletedReps, state.WeightLb || gone.Weight);
        return;
    }
    // Reps are only written into a set on the day being trained: a set on
    // an older day is never overwritten by what the trainer reports now.
    var sidD = state.CompletedSetID || 0;
    var setD = (window._allSets || []).find(function(x) { return x.ID === sidD; });
    var dayD = setD ? setD.Date : (entry ? ((document.getElementById('formDate') || {}).value || '') : '');
    if (dayD && !voltraLiveDay(dayD)) return;
    if (!entry) {
        // Its day isn't shown (Rob looked at another day mid-set): the reps
        // are written to that set by id, and the next set is armed when its
        // day is shown again.
        var sidC = state.CompletedSetID || 0;
        var setC = sidC && (window._allSets || []).find(function(x) { return x.ID === sidC; });
        if (setC && voltraDoneHas(sidC)) {
            // Another set on the still-loaded trainer: kept until its day is
            // shown, then put on the next row to ✓.
            var pe = voltraPendingExtras();
            pe.push({ id: sidC, reps: state.CompletedReps, weight: state.WeightLb || setC.Weight });
            voltraSetPendingExtras(pe);
            return;
        }
        if (setC && typeof sendOffscreenEdit === 'function') {
            voltraDoneAdd(sidC);
            sendOffscreenEdit(setC.Date, sidC,
                { Name: setC.Name, Weight: setC.Weight, Note: setC.Note || '', AddedWeight: setC.AddedWeight },
                { weight: String(setC.Weight), reps: String(state.CompletedReps), addedWeight: setC.AddedWeight },
                { repsOnly: true });
            setC.Source = 'voltra';
            _voltraAdvanceOnShow = sidC;
        }
        return;
    }

    // This set already has the trainer's reps: the trainer stayed loaded and
    // recorded another set on it. That one goes to the next set (a
    // suggestion to ✓), never over the set already done.
    var extraFollows = voltraDoneHas(sidD);
    if (missed > 0) voltraMissedNote(entry, missed, extraFollows);
    if (extraFollows) { voltraExtraSet(entry, state.CompletedReps, state.WeightLb); return; }
    voltraDoneAdd(sidD);

    var repsInput = entry.querySelector('input[name="reps"]');
    if (repsInput) repsInput.value = state.CompletedReps;
    entry.dataset.voltraRepsN = String(state.CompletedReps);
    voltraRememberCount(sidD, state.CompletedReps);
    // The set was done at the weight on the trainer: if the row says
    // otherwise (changed after Load), it's logged at the trainer's, and the
    // row says so.
    var wInC = entry.querySelector('input[name="weight"]');
    var typedW = wInC ? wInC.value : '';
    if (wInC && state.WeightLb && Number(typedW) !== Number(state.WeightLb)) {
        wInC.value = String(state.WeightLb);
        voltraStickyNote(entry, 'Logged at ' + state.WeightLb + ' lb, the weight on the trainer' +
            (String(typedW).trim() ? ' (you\'d typed ' + typedW + ').' : '.'));
    }
    entry.dataset.source = 'voltra';
    markDirty(entry);
    scheduleAutosave();
    voltraChip(entry);

    voltraAdvance(entry);
}

// Sets the trainer has already reported reps for (kept across reloads).
function voltraDoneList() {
    try { return JSON.parse(voltraLoad('pumpVoltraDone') || '[]') || []; } catch (_) { return []; }
}
function voltraDoneHas(id) { return !!id && voltraDoneList().indexOf(Number(id)) !== -1; }
function voltraDoneAdd(id) {
    if (!id) return;
    var a = voltraDoneList();
    if (a.indexOf(Number(id)) !== -1) return;
    a.push(Number(id));
    voltraStore('pumpVoltraDone', JSON.stringify(a.slice(-200)));
}

// voltraExtraSet puts reps the trainer recorded on an already-finished set
// (it stayed loaded and Rob did another) into the next set of that exercise
// as a suggestion to ✓ — a new one if there's none left — and says so.
function voltraExtraSet(entry, reps, weight) {
    var grp = entry.closest('.workout-entry-group');
    if (!grp) return false;
    // At the weight that was on the trainer (or the finished set's).
    var w = String(weight || (_voltraState && _voltraState.WeightLb) || (entry.querySelector('input[name="weight"]') || {}).value || '');
    var rows = Array.prototype.slice.call(grp.querySelectorAll('.workout-entry'));
    // The next suggestion not already holding a set the trainer recorded.
    var next = rows.slice(rows.indexOf(entry) + 1).find(function(r) {
        return r.classList.contains('entry-uncommitted') && r.dataset.saving !== 'true' && r.dataset.voltraReps !== '1' &&
            r.dataset.touched !== 'true' && !r.classList.contains('entry-save-failed');
    });
    if (!next && typeof addExercise === 'function') {
        var nm = entry.querySelector('input[data-exname]') || entry.querySelector('input[name="name"]');
        next = addExercise(nm ? nm.value : voltraEntryName(entry), w, String(reps),
            entry.dataset.exerciseColor, true, undefined,
            { target: String(entry.dataset.target || '').replace(/ · last [^·]*$/, ''), keepWeight: true, keepReps: true });
    }
    if (!next) return false;
    var wi = next.querySelector('input[name="weight"]');
    if (wi && w) wi.value = w;
    var r = next.querySelector('input[name="reps"]');
    if (r) r.value = String(reps);
    next.dataset.touched = 'true';
    // A set already done: ✓ logs it; Load isn't offered on it (it would arm
    // a finished set).
    next.dataset.voltraReps = '1';
    next.dataset.voltraRepsN = String(reps);
    next.dataset.source = 'voltra';
    voltraPaint(next);
    if (typeof persistUncommittedPrefills === 'function') persistUncommittedPrefills();
    voltraStickyNote(next, 'The trainer recorded another set: ' + reps + ' reps at ' + w + ' lb. Tap ✓ to log it.');
    if (typeof refreshIdleStatus === 'function') refreshIdleStatus();
    return next;
}

// voltraGoneSet returns a removed set's record (its Undo still open, its
// delete done or failing), or null.
function voltraGoneSet(sid) {
    if (!sid) return null;
    if (typeof _pendingDelete === 'object' && _pendingDelete) {
        var it = _pendingDelete.items.find(function(x) { return String(x.entry.dataset.setId) === String(sid); });
        if (it) return (window._allSets || []).find(function(x) { return x.ID === sid; }) ||
            { Name: (it.entry.querySelector('input[name="name"]') || {}).value, Weight: (it.entry.querySelector('input[name="weight"]') || {}).value, Date: it.date };
    }
    if (typeof _forgottenSets === 'object' && _forgottenSets[sid]) return _forgottenSets[sid];
    return null;
}
// voltraRecordedForGone puts a set the trainer recorded on a removed set into
// that exercise's group as a row to ✓ (a new group when there's none left).
var _goneRows = {};
function voltraRecordedForGone(gone, reps, weight) {
    var shown = (document.getElementById('formDate') || {}).value || '';
    if (gone.Date && gone.Date !== shown) {
        // Its day isn't shown: kept, and put on that day when it is.
        var pe = voltraPendingExtras();
        pe.push({ gone: { ID: gone.ID, Name: gone.Name, Date: gone.Date, Weight: gone.Weight, WorkoutColor: gone.WorkoutColor }, reps: reps, weight: weight });
        voltraSetPendingExtras(pe);
        return;
    }
    var anchor = Array.prototype.find.call(document.querySelectorAll('#todayEx .workout-entry'), function(r) {
        return ((r.querySelector('input[name="name"]') || {}).value || '') === gone.Name && r.closest('.workout-entry-group');
    });
    var got = anchor && voltraExtraSet(anchor, reps, weight);
    if (got) { if (gone.ID) _goneRows[gone.ID] = got; return; }
    if (typeof addExercise !== 'function') return;
    var row = addExercise(gone.Name, String(weight || ''), String(reps), gone.WorkoutColor || '', true, undefined, { keepWeight: true, keepReps: true });
    if (!row) return;
    row.dataset.touched = 'true';
    row.dataset.voltraReps = '1';
    row.dataset.voltraRepsN = String(reps);
    row.dataset.source = 'voltra';
    voltraPaint(row);
    if (typeof persistUncommittedPrefills === 'function') persistUncommittedPrefills();
    voltraStickyNote(row, 'The trainer recorded another set: ' + reps + ' reps at ' + weight + ' lb. Tap ✓ to log it.');
    if (gone.ID) _goneRows[gone.ID] = row;
}

// voltraMissedNote says that sets the trainer recorded didn't reach this
// page (it only gets the latest), so Rob can add them.
var _voltraMissed = {};
function voltraMissedNote(entry, n, quiet) {
    // (base: the group's logged sets once the reported one, and the extra
    // set that follows it, are in; the note goes once n more are logged.)
    if (entry.dataset.setId) _voltraMissed[entry.dataset.setId] = { n: n, base: voltraGroupLogged(entry) + (quiet ? 1 : 0) };
    // (Quiet when another note follows at once: it's said with that one.)
    if (quiet) _voltraSayFirst = (n === 1 ? '1 earlier set' : n + ' earlier sets') + ' from the trainer didn\'t reach this page.';
    voltraStickyNote(entry, (n === 1 ? '1 earlier set' : n + ' earlier sets') + ' from the trainer didn\'t reach this page while it was away (only the latest did). Add ' + (n === 1 ? 'it' : 'them') + ' with + Add set.', quiet);
}

function voltraGroupLogged(entry) {
    var g = entry.closest('.workout-entry-group');
    return g ? g.querySelectorAll('.workout-entry[data-set-id]:not([data-set-id=""]):not(.entry-uncommitted)').length : 0;
}
// voltraMissedSettle drops a missed-set note once Rob has logged that many
// more sets of the exercise.
function voltraMissedSettle() {
    Object.keys(_voltraMissed).forEach(function(id) {
        var m = _voltraMissed[id], row = voltraEntryBySetId(Number(id));
        if (!row || voltraGroupLogged(row) < m.base + m.n) return;
        delete _voltraMissed[id];
        var note = row.querySelector('.voltra-note');
        if (note && /earlier sets? from the trainer/.test(note.textContent)) note.remove();
    });
}

// Extra sets the trainer recorded while their day wasn't shown, applied
// when it is: [{id, reps, weight}].
function voltraPendingExtras() {
    try { return JSON.parse(window.sessionStorage.getItem('pumpVoltraExtras') || '[]') || []; } catch (_) { return []; }
}
function voltraSetPendingExtras(a) {
    try { if (a.length) window.sessionStorage.setItem('pumpVoltraExtras', JSON.stringify(a)); else window.sessionStorage.removeItem('pumpVoltraExtras'); } catch (_) {}
}

// voltraAdvance arms the next Voltra set after `entry` in DOM order, so the
// athlete moves straight onto it. Arming only points recording at the set and
// marks it current (green); it never engages the motor — LOAD stays a deliberate
// press. With no next Voltra set, nothing is armed.
function voltraAdvance(entry) {
    var entries = Array.prototype.slice.call(document.querySelectorAll('.workout-entry'));
    var from = entries.indexOf(entry);
    for (var i = from + 1; i < entries.length; i++) {
        var next = entries[i];
        if (voltraFlagged(voltraEntryName(next)) && voltraSetId(next)) {
            voltraArm(next);
            return;
        }
    }
}

// voltraChip shows (or removes) the non-editable "Updated by Voltra" marker on a
// row, driven purely by its source. It renders on fresh page load too — the
// server-rendered rows carry their source — so the provenance survives a reload
// and the consistency-page round-trip. It lives beside the controls, never in
// the editable note field.
function voltraChip(entry) {
    if (!entry) return;
    var has = entry.dataset.source === 'voltra';
    var chip = entry.querySelector('.voltra-updated-chip');
    if (has && !chip) {
        var controls = entry.querySelector('.entry-controls');
        if (!controls) return;
        chip = document.createElement('span');
        chip.className = 'voltra-updated-chip';
        chip.textContent = 'Updated by Voltra';
        chip.setAttribute('title', 'Reps filled in by the Voltra trainer');
        // (Retitled below when Rob has changed the trainer's count.)
        var ctl = entry.querySelector('.voltra-ctl');
        var metaLine = entry.querySelector('.entry-meta');
        if (metaLine) metaLine.insertBefore(chip, metaLine.firstChild);
        else if (ctl) ctl.parentNode.insertBefore(chip, ctl);
        else controls.appendChild(chip);
    } else if (!has && chip) {
        chip.remove();
    }
    // Reps Rob changed from the trainer's count say so (the set stays
    // trainer-sourced, so a later report never writes over his number).
    if (chip) {
        if (!entry.dataset.voltraRepsN && entry.dataset.setId) {
            var known = voltraCounts()[entry.dataset.setId];
            if (known != null) entry.dataset.voltraRepsN = String(known);
        }
        var n = entry.dataset.voltraRepsN, r = (entry.querySelector('input[name="reps"]') || {}).value || '';
        var edited = n && r !== '' && String(r) !== String(n);
        chip.textContent = edited ? 'Edited (trainer: ' + n + ')' : 'Updated by Voltra';
        chip.setAttribute('title', edited ? 'You changed the reps the Voltra trainer recorded' : 'Reps filled in by the Voltra trainer');
    }
}

// The trainer's own count per set id, kept on the device (so a corrected
// set still reads "Edited (trainer: N)" after a reload).
function voltraCounts() {
    try { return JSON.parse(voltraLoad('pumpVoltraCounts') || '{}') || {}; } catch (_) { return {}; }
}
function voltraRememberCount(sid, n) {
    if (!sid) return;
    var m = voltraCounts();
    m[String(sid)] = n;
    var keys = Object.keys(m);
    if (keys.length > 300) keys.slice(0, keys.length - 300).forEach(function(k) { delete m[k]; });
    voltraStore('pumpVoltraCounts', JSON.stringify(m));
}

// voltraUnloadRemoved: the set the trainer is loaded on was deleted, so the
// trainer is unloaded and disarmed (nothing on the page could do it after).
function voltraUnloadRemoved(sid) {
    if (!sid || !_voltraState || _voltraState.ArmedSetID !== Number(sid)) return;
    // The disarm names the set, so if the next set was armed meanwhile the
    // server leaves that one alone.
    var disarm = function() {
        return fetch('/api/voltra/disarm', { method: 'POST', headers: writeHeaders(), body: JSON.stringify({ SetID: Number(sid) }) })
            .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); });
    };
    if (!_voltraState.Loaded && !_voltraState.WantLoad) { disarm().catch(function() {}); return; }
    var say = function(msg) {
        var live = document.getElementById('reorderStatus');
        if (live) { live.textContent = ''; requestAnimationFrame(function() { live.textContent = msg; }); }
    };
    // A failed release is said in the page's error banner, whose Retry
    // sends it again.
    var release = function() {
        fetch('/api/voltra/load', { method: 'POST', headers: writeHeaders(), body: JSON.stringify({ Load: false }) })
            .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return disarm(); })
            .then(function() { say('The trainer was loaded on that set: it has been unloaded.'); })
            .catch(function() {
                var b = document.getElementById('saveErrorBanner');
                var msg = 'The trainer is still loaded on a deleted set: unloading it failed.';
                if (b && typeof setRetryAction === 'function') {
                    _pageFailLabel = 'Trainer not unloaded';
                    b.querySelector('.save-error-text').textContent = msg + ' Retry, or Unload on the trainer.';
                    b.hidden = false;
                    setRetryAction(release);
                    if (typeof syncBarSaveError === 'function') syncBarSaveError();
                }
                say(msg);
            });
    };
    release();
}

function voltraWeight(entry) {
    var el = entry.querySelector('input[name="weight"]');
    return el ? el.value : '';
}

// voltraEnsurePersisted resolves once `entry` has a server set id. A Voltra
// scaffold row is now an uncommitted PREFILL row — the #192 touched-only
// guarantee extends to Voltra, so nothing is written at scaffold time. The
// first real Voltra action (arm or LOAD) is what persists the row, via the same
// POST /api/sets the manual ✓ uses, so the set lands at position = MAX+1 (true
// lift order) and a never-acted-on scaffold row never reaches the DB. A row that
// already carries an id — reloaded/SSE, or already committed here — resolves
// immediately with nothing to write.
function voltraEnsurePersisted(entry) {
    if (voltraSetId(entry)) return Promise.resolve();
    if (entry && entry.dataset.prefill === 'true' &&
        typeof commitUncommittedEntry === 'function') {
        return commitUncommittedEntry(entry);
    }
    return Promise.resolve();
}

function voltraArm(entry) {
    if (!voltraLiveDay()) return;
    var sid = voltraSetId(entry);
    if (!sid && typeof newSetProblem === 'function' && newSetProblem(entry)) {
        showEntryHint(entry, newSetProblem(entry)); focusMissingNumber(entry); return;
    }
    // A slip-sized number on a new set is asked about here (Load logs it):
    // the next Load with the same numbers goes ahead. Not a failed save.
    if (!sid && typeof plausibilityProblem === 'function' && plausibilityProblem(entry) && entry._bigOk !== rowNums(entry)) {
        entry._bigOk = rowNums(entry);
        showEntryHint(entry, plausibilityProblem(entry) + ' Check it, then tap Load again.');
        return;
    }
    if (sid && typeof logEditProblem === 'function' && logEditProblem(entry)) {
        showEntryHint(entry, logEditProblem(entry)); focusMissingNumber(entry); return;
    }
    // A slip on a logged set isn't put on the trainer until it's kept.
    if (sid && typeof plausibilityProblem === 'function' && plausibilityProblem(entry) && entry._bigOk !== rowNums(entry)) {
        showEntryHint(entry, plausibilityProblem(entry) + ' Fix it first.'); return;
    }
    if (!sid) {
        // Uncommitted prefill Voltra row: no server set id yet. Arming it IS the
        // athlete's first intent to do this set, so persist it now (not at
        // scaffold) and arm the freshly-created row. A commit already in flight
        // leaves the id unset this tick — fall back to the old "saving…" nudge,
        // and the next tap arms it.
        var numsAtArm = typeof rowNums === 'function' ? rowNums(entry) : '';
        voltraEnsurePersisted(entry).then(function() {
            // The day was redrawn while it saved: the set's result is shown on
            // the current row; the trainer isn't touched from a stale one.
            if (!entry.isConnected) return;
            // Numbers changed while it saved: not armed with them unasked.
            if (voltraSetId(entry) && typeof rowNums === 'function' && rowNums(entry) !== numsAtArm) {
                voltraStickyNote(entry, 'Changed while saving, so the trainer wasn\'t set. Tap again to set it.');
                return;
            }
            if (voltraSetId(entry)) voltraArm(entry);
            else voltraFlash(entry, 'Saving…');
        });
        return;
    }
    fetch('/api/voltra/arm', {
        method: 'POST',
        headers: writeHeaders(),
        body: JSON.stringify({SetID: sid, WeightLb: voltraWeight(entry)}),
    }).then(function(r) {
        return r.ok ? r.json() : r.json().catch(function() { return {}; }).then(function(e) {
            throw new Error(e.error || 'HTTP ' + r.status);
        });
    }).then(function(state) {
        voltraKeepSet(entry);
        voltraClearFailed(entry);
        voltraApply(state);
    }).catch(function(e) {
        voltraMarkFailed(entry, voltraFailureWhy(e, null), function() { voltraArm(entry); });
    });
}

// voltraWholePound rounds a Voltra row's weight to a whole pound in place,
// with a note, and reports whether it changed anything. Every save path calls
// it (entryToSet, the bulk save), so Enter, ✓, Log all and edits all send
// what the motor will actually carry, not only a blur of the field.
function voltraWholePound(entry) {
    if (!entry || !entry.classList.contains('voltra-set')) return false;
    var wIn = entry.querySelector('input[name="weight"]');
    if (!wIn || !voltraFractional(wIn.value)) return false;
    var was = wIn.value;
    wIn.value = String(Math.round(Number(was)));
    // Remembered briefly so a Load tap that caused this rounding (its blur
    // fires change first) stops and says so instead of loading the new number.
    entry._roundedAt = Date.now();
    voltraFlash(entry, 'Voltra uses whole pounds: ' + was + ' → ' + wIn.value + ' lb');
    voltraPaint(entry);
    return true;
}

// voltraFractional reports a weight the trainer can't hold exactly.
function voltraFractional(v) {
    var n = Number(v);
    return v !== '' && isFinite(n) && n !== Math.round(n);
}

function voltraToggleLoad(entry) {
    if (entry._loadGuardUntil && Date.now() < entry._loadGuardUntil) return;
    if (!voltraLiveDay()) {
        // The day stopped being live (midnight passed): its Load controls go,
        // and the row says why nothing happened.
        voltraPaintAll();
        if (typeof showEntryHint === 'function') showEntryHint(entry, 'The trainer is for today\'s workout: go to today to load it.');
        if (typeof followCalendar === 'function') followCalendar();
        return;
    }
    // A take-back of this set is on its way: loading it now would race the
    // delete (and could delete a set that was then done).
    var sidNow = voltraSetId(entry);
    if (entry.classList.contains('voltra-taking-back') ||
        (sidNow && typeof _deletesInFlight === 'object' && _deletesInFlight[String(sidNow)])) {
        var stt = entry.querySelector('.voltra-status');
        if (stt) stt.textContent = 'Taking it back…';
        return;
    }
    // Another set is still waiting on the trainer: one Load at a time. Its
    // Cancel (or the trainer confirming) settles it first, so it's never left
    // logged without the trainer having taken it.
    var waiting = Object.keys(voltraPendingMap()).filter(function(id) { return String(id) !== String(sidNow || ''); })
        .map(function(id) { return document.querySelector('#todayEx .workout-entry[data-set-id="' + id + '"]'); })
        .filter(function(r) { return r && r.isConnected; })[0];
    if (waiting) {
        var wb = waiting.querySelector('.voltra-load-btn');
        // Named by set (and exercise, when it's another one): "it" between
        // two sets of the same exercise would be ambiguous.
        var grpW = waiting.closest('.workout-entry-group');
        var nW = grpW ? Array.prototype.indexOf.call(grpW.querySelectorAll('.workout-entry'), waiting) + 1 : 0;
        var sameEx = grpW && grpW === entry.closest('.workout-entry-group');
        var whoW = (nW ? 'Set ' + nW : 'Another set') + (sameEx ? '' : ' of ' + voltraEntryName(waiting));
        // Said on the loading row itself, next to its Cancel (where focus goes),
        // in its existing status line: nothing pops in under the tapped row.
        voltraFlash(waiting, 'Still loading: Cancel it first, or wait for the trainer.');
        var liveW = document.getElementById('reorderStatus');
        if (liveW) { liveW.textContent = ''; requestAnimationFrame(function() { liveW.textContent = whoW + ' is still loading. Cancel it first, or wait for the trainer.'; }); }
        if (wb) wb.focus({ preventScroll: false });
        return;
    }
    var staleNote = entry.querySelector('.voltra-note');
    if (staleNote) staleNote.remove();
    if (sidNow) { delete _voltraNotLoaded[String(sidNow)]; delete _voltraMissed[String(sidNow)]; }
    // This tap's own blur just rounded a typed fraction: show the whole-pound
    // number and let the next tap load it, rather than loading a weight Rob
    // didn't type without asking.
    if (entry._roundedAt && Date.now() - entry._roundedAt < 1000) {
        entry._roundedAt = 0;
        voltraFlash(entry, 'Voltra uses whole pounds: rounded to ' + voltraWeight(entry) + ' lb. Tap Load again to load it.');
        return;
    }
    // Never send a fractional weight: the motor would quietly round it and
    // the set would be logged at a load that was never lifted.
    if (voltraFractional(voltraWeight(entry))) {
        voltraFlash(entry, 'Voltra uses whole pounds: set ' + Math.floor(Number(voltraWeight(entry))) +
            ' or ' + Math.ceil(Number(voltraWeight(entry))) + ' lb first');
        return;
    }
    var sid = voltraSetId(entry);
    // A blank or invalid number is asked for (as ✓ does), not a save failure.
    if (!sid && typeof newSetProblem === 'function' && newSetProblem(entry)) {
        showEntryHint(entry, newSetProblem(entry)); focusMissingNumber(entry); return;
    }
    // A slip-sized number on a new set is asked about here (Load logs it):
    // the next Load with the same numbers goes ahead. Not a failed save.
    if (!sid && typeof plausibilityProblem === 'function' && plausibilityProblem(entry) && entry._bigOk !== rowNums(entry)) {
        entry._bigOk = rowNums(entry);
        showEntryHint(entry, plausibilityProblem(entry) + ' Check it, then tap Load again.');
        return;
    }
    if (!sid) {
        // Same as voltraArm: an uncommitted prefill Voltra row is persisted on
        // first LOAD (a strong statement of intent to perform the set), then this
        // runs again with the new id. In-flight commit → "saving…"; next tap works.
        var numsAtTap = typeof rowNums === 'function' ? rowNums(entry) : '';
        entry.dataset.loadIntent = '1';
        voltraEnsurePersisted(entry).then(function() {
            // Redrawn while it saved (a day change and back): the save's
            // result lands on the current row, and the trainer is left alone
            // rather than loaded for a row that's no longer on screen.
            if (!entry.isConnected) return;
            // The numbers changed while it saved (a new weight, rounded or
            // blanked): the set is logged, but the trainer isn't loaded with
            // a weight that wasn't tapped. Load again loads it.
            if (voltraSetId(entry) && typeof rowNums === 'function' && rowNums(entry) !== numsAtTap) {
                voltraStickyNote(entry, voltraWeight(entry) === ''
                    ? 'Changed while saving, so the trainer wasn\'t loaded. Enter the weight, then tap Load.'
                    : 'Changed while saving, so the trainer wasn\'t loaded. Tap Load to put ' + voltraWeight(entry) + ' lb on it.');
                return;
            }
            if (voltraSetId(entry)) {
                voltraSetPending(voltraSetId(entry), true, entry);
                // Logging moved focus on to the next set's ✓; while this set
                // is on the trainer, keep focus on its Cancel/Unload instead,
                // so the next Enter can't log set 2 mid-set.
                var lb = entry.querySelector('.voltra-load-btn');
                if (lb) lb.focus({ preventScroll: true });
                voltraToggleLoad(entry);
                return;
            }
            if (entry.dataset.saving === 'true') { voltraFlash(entry, 'Saving…'); return; }
            // The set couldn't be written, so the motor was never asked to
            // engage. Say so on the row, in the error style, until it saves:
            // a status line that flashed and cleared was easy to miss under
            // the cable. Retry saves the set and then loads the trainer.
            markEntryFailed(entry, function() {
                return commitUncommittedEntry(entry).then(function() {
                    if (voltraSetId(entry)) voltraToggleLoad(entry);
                });
            }, null, 'Not saved, so the trainer isn\'t loaded. Retry to save the set and load the trainer.');
        });
        return;
    }

    // Toggle on the *request*, not on confirmed engagement. A load that keeps
    // failing never sets Loaded, so keying off Loaded left the button stuck on
    // "LOAD" with every press re-sending the same failing request and no way
    // to call it off. Pressing a set that already has a load requested — armed
    // and WantLoad — cancels it, whether or not the motor ever confirmed.
    var wantLoad = !(_voltraState.ArmedSetID === sid && _voltraState.WantLoad);
    // A logged set edited to a blank or invalid weight: ask for it rather
    // than load the trainer at the old weight (or send one it refuses).
    // Cancel/Unload always goes through.
    if (wantLoad && typeof logEditProblem === 'function' && logEditProblem(entry)) {
        showEntryHint(entry, logEditProblem(entry)); focusMissingNumber(entry); return;
    }
    if (wantLoad && typeof plausibilityProblem === 'function' && plausibilityProblem(entry) && entry._bigOk !== rowNums(entry)) {
        showEntryHint(entry, plausibilityProblem(entry) + ' Fix it first.'); return;
    }

    // Loading a set that isn't current arms it first — pressing LOAD is a
    // clear statement of which set you are about to do. The arm must succeed
    // before we load: a failed arm that still proceeded would tell the motor
    // to engage at a weight PUMP never attributed to a set.
    // (Also when this set is armed but the trainer holds another weight —
    // the row was changed since: Load puts the row's weight on it.)
    var pre = (_voltraState.ArmedSetID === sid && !(wantLoad && _voltraState.WeightLb && Number(_voltraState.WeightLb) !== Number(voltraWeight(entry))))
        ? Promise.resolve()
        : fetch('/api/voltra/arm', {
              method: 'POST', headers: writeHeaders(),
              body: JSON.stringify({SetID: sid, WeightLb: voltraWeight(entry)}),
          }).then(function(r) {
              if (!r.ok) return r.json().catch(function() { return {}; }).then(function(e) { throw new Error(e.error || 'HTTP ' + r.status); });
          });

    pre.then(function() {
        return fetch('/api/voltra/load', {
            method: 'POST', headers: writeHeaders(),
            body: JSON.stringify({Load: wantLoad}),
        });
    }).then(function(r) {
        if (!r.ok) return r.json().catch(function() { return {}; }).then(function(e) {
            throw new Error(e.error || 'HTTP ' + r.status);
        });
        return r.json();
    }).then(function(state) {
        voltraClearFailed(entry);
        // A set this press logged is kept only once the trainer confirms it
        // loaded (voltraApply watches for that, or for a trainer error).
        // Cancelling before then takes the log back too.
        if (!wantLoad && voltraPending(sid)) {
            voltraSetPending(sid, false);
            voltraApply(state);
            voltraRollback(entry, 'Load cancelled; the set wasn\'t logged.', { neutral: true });
            return;
        }
        if (!voltraPending(sid)) voltraKeepSet(entry);
        voltraApply(state);
        // Unloading a logged set also releases the trainer, so the row isn't
        // left looking unfinished ("Not loaded: tap Load"). Load re-arms it.
        // (Only while this set is still the armed one.)
        if (!wantLoad) {
            fetch('/api/voltra/disarm', { method: 'POST', headers: writeHeaders(), body: JSON.stringify({ SetID: sid }) })
                .then(function(r) { return r.ok ? r.json() : null; })
                .then(function(st) { if (st) voltraApply(st); })
                .catch(function() {});
        }
    }).catch(function(e) {
        // A failed arm or load stays on the row, with Retry, until it works:
        // a 2.5 s flash was easy to miss with a hand on the cable.
        var why = voltraFailureWhy(e, wantLoad);
        // This Load press is what logged the set, and the trainer never
        // engaged: take the log back, so the set is a suggestion again (no
        // set is logged that wasn't done).
        if (wantLoad && voltraPending(sid)) {
            voltraSetPending(sid, false);
            voltraRollback(entry, why);
            return;
        }
        var undoable = false;
        if (wantLoad) {
            // The set is saved at the numbers on screen even though the
            // trainer never engaged; say so, and if this Load press is what
            // logged it, offer to take it back.
            var wv = (entry.querySelector('input[name="weight"]') || {}).value;
            var rv = (entry.querySelector('input[name="reps"]') || {}).value;
            why += ' The set was logged at ' + wv + ' lb × ' + rv + '.';
            undoable = voltraPending(sid);
        }
        voltraMarkFailed(entry, why, function() { voltraToggleLoad(entry); }, undoable);
    });
}

// voltraRollback deletes a set that a failed Load had just logged and puts the
// suggestion back in its place, with the failure and a Retry (which logs and
// loads again). If the delete itself fails, the logged row stays, saying so,
// with Remove set.
function voltraRollback(entry, why, opts) {
    opts = opts || {};
    var sid = voltraSetId(entry);
    var keep = function(err) {
        var wv = (entry.querySelector('input[name="weight"]') || {}).value;
        var rv = (entry.querySelector('input[name="reps"]') || {}).value;
        // One meaning everywhere (here, after a redraw, after a reload):
        // Retry takes the set back again; it never re-loads the trainer.
        // (The reason's own "retry in a moment" would read as retrying the
        // Load; here Retry only takes the set back.)
        var reason = String(why).split(/(?<=\.)\s+/).filter(function(s) { return !/retry|tap Load/i.test(s); }).join(' ')
            .replace(/,?\s*then retry\.?$/i, '.');
        var text = (opts.neutral ? 'Cancelled, but the set is still logged at ' + wv + ' lb × ' + rv + ': PUMP couldn\'t take it back.'
                                 : reason + ' The set is still logged at ' + wv + ' lb × ' + rv + ': PUMP couldn\'t take it back.') +
            ' Retry to take it back.';
        // A set logged for a Load that never engaged is a failed delete as far
        // as the page is concerned: the header and sticky bar say so, it
        // follows a day change, and it is taken back once the connection
        // returns, unless the set has been loaded (kept) in the meantime.
        // Its day is the one the take-back was for, not whatever is showing.
        var day = (tb && tb.day) || ((document.getElementById('formDate') || {}).value || '');
        if (entry.isConnected) {
            voltraMarkFailed(entry, text, function() { voltraRollback(entry, why, opts); }, false);
            entry.classList.add('entry-delete-failed');
            voltraPaint(entry); // drop the armed-trainer hint from this row
        }
        if (typeof _failedDeletes === 'object') {
            _failedDeletes[String(sid)] = { id: String(sid), name: voltraEntryName(entry),
                day: day, err: err || null, kind: 'load',
                text: text, neutral: !!opts.neutral, why: why, sugg: (tb && tb.sugg) || voltraSuggestion(entry) };
            // Persisted, so a reload still knows to take it back.
            if (typeof saveFailedDeletes === 'function') saveFailedDeletes();
        }
        // The row was redrawn or the day changed while the request was out:
        // mark the redrawn row (with Retry), or name it in the banner.
        if (!entry.isConnected && typeof syncFailedDeletes === 'function') syncFailedDeletes();
        if (typeof refreshIdleStatus === 'function') refreshIdleStatus();
        // Retried when the connection returns by the page's one 'online'
        // handler (index.js), which also covers rows redrawn since.
    };
    // One take-back per set at a time (Retry, 'online' and a reload retry
    // can all fire): a second one in flight is a no-op.
    var inflight = (typeof _deletesInFlight === 'object') ? _deletesInFlight : {};
    if (inflight[String(sid)]) return;
    // What to put back, recorded before the DELETE is sent: if the row is
    // redrawn or the day changes before it finishes, the suggestion still
    // comes back (once).
    var tb = { day: (document.getElementById('formDate') || {}).value || '', sugg: voltraSuggestion(entry), restored: false };
    // While it's in flight the row says so and won't take a Load.
    entry.classList.add('voltra-taking-back');
    var st = entry.querySelector('.voltra-status');
    if (st) st.textContent = 'Taking it back…';
    var req = fetch('/api/sets/' + sid, { method: 'DELETE', headers: writeHeaders() }).then(function(r) {
        if (!r.ok && r.status !== 404) throw new Error('HTTP ' + r.status);
    });
    inflight[String(sid)] = req;
    var done = function() {
        delete inflight[String(sid)];
        entry.classList.remove('voltra-taking-back');
        var r2 = (typeof rowBySetId === 'function') ? rowBySetId(sid) : null;
        if (r2) r2.classList.remove('voltra-taking-back');
    };
    req.then(done, done);
    // Only a failed request (network or HTTP) means "couldn't take it back";
    // the success handler's own problems never land in keep().
    req.then(function() {
        if (typeof forgetSavedSet === 'function') forgetSavedSet(sid);
        // Taken back: no longer a pending take-back anywhere.
        var was = (typeof _failedDeletes === 'object') ? _failedDeletes[String(sid)] : null;
        if (was) {
            delete _failedDeletes[String(sid)];
            if (typeof saveFailedDeletes === 'function') saveFailedDeletes();
        }
        if (!entry.isConnected) {
            // This row is gone (the log was redrawn, or the day changed):
            // drop any redrawn copy of the set and put the suggestion back on
            // its day, from what was recorded before the request went out.
            var redrawn = (typeof rowBySetId === 'function') ? rowBySetId(sid) : null;
            if (redrawn) { clearEntryFailed(redrawn); redrawn.remove(); afterEntriesChanged(); }
            if (!tb.restored && typeof restoreSuggestion === 'function') {
                tb.restored = true;
                restoreSuggestion(tb.day, (was && was.sugg) || tb.sugg);
            }
            if (typeof syncFailedDeletes === 'function') syncFailedDeletes();
            return;
        }
        tb.restored = true;
        if (entry._onlineRetry) { window.removeEventListener('online', entry._onlineRetry); entry._onlineRetry = null; }
        var nameEl = entry.querySelector('input[data-exname]') || entry.querySelector('input[name="name"]');
        var w = (entry.querySelector('input[name="weight"]') || {}).value || '';
        var rp = (entry.querySelector('input[name="reps"]') || {}).value || '';
        // Bulk (non-autolog) mode has no suggestions: a re-added row would be
        // saved, i.e. logged. Just take the row away there.
        if (!window._autoLog) { entry.remove(); afterEntriesChanged(); return; }
        var fresh = addExercise(nameEl ? nameEl.value : voltraEntryName(entry), w, rp, entry.dataset.exerciseColor, true, undefined,
            // The stored target already carries " · last N lb"; addExercise
            // appends it again, so pass the bare prescription.
            { target: String(entry.dataset.target || '').replace(/ · last [^·]*$/, ''), keepWeight: true, keepReps: true });
        if (!fresh) { keep(); return; }
        entry.parentNode.insertBefore(fresh, entry);
        // The set that was taken back is the one to do next.
        if (typeof window !== 'undefined') window._preferNextRow = fresh;
        // The row (or <body>, when the pressed button was just replaced) had
        // focus: it moves to the new row's Load, never to <body>.
        var ae = document.activeElement;
        var hadFocus = entry.contains(ae) || !ae || ae === document.body;
        entry.remove();
        afterEntriesChanged();
        if (opts.neutral) {
            // You chose this: a plain note, not the red error treatment.
            var note = document.createElement('div');
            note.className = 'voltra-note small text-body-secondary';
            note.textContent = why;
            (fresh.querySelector('.entry-body') || fresh).appendChild(note);
            // Announced through the page's existing live region: a status
            // element created with its text already in it is often skipped.
            var live = document.getElementById('reorderStatus');
            // (Only when focus isn't moved to the note: a focused note is read
            // out anyway, and the live region would repeat it.)
            if (live && !hadFocus) {
                // Cleared first, so the same message twice is announced twice.
                live.textContent = '';
                requestAnimationFrame(function() { live.textContent = why; });
            }
            setTimeout(function() {
                if (!note.parentNode) return;
                // Focus stays in the row when the note goes (still not on Load).
                // Focus moves to the row before the note goes, so it never
                // drops to the page (and keeps its visible ring).
                if (note === document.activeElement && fresh.isConnected) {
                    fresh.tabIndex = -1; fresh.focus({ preventScroll: true, focusVisible: true });
                    fresh.scrollIntoView({ block: 'nearest' });
                }
                note.remove();
            }, 8000);
            // Focus goes to the note, not the restored Load: Enter there does
            // nothing, so a cancelled set is never logged and loaded again by
            // one key press (Shift+Tab reaches the row's controls). A tap on
            // Load in the first moment (a repeat of the Cancel press) is
            // ignored too.
            if (hadFocus) {
                note.tabIndex = -1; note.focus({ preventScroll: true });
                // Enter and Space on the note do nothing (Space would scroll
                // the page out from under it).
                note.addEventListener('keydown', function(ev) { if (ev.key === ' ' || ev.key === 'Enter') ev.preventDefault(); });
            }
            fresh._loadGuardUntil = Date.now() + 2500;
            return;
        }
        voltraMarkFailed(fresh, why + ' The set wasn\'t logged.', function() { voltraToggleLoad(fresh); });
        if (hadFocus) { var rb = fresh.querySelector('.voltra-error .entry-error-retry'); if (rb) rb.focus({ preventScroll: true }); }
    }, keep);
}

// voltraSettleLoggedByLoad resolves a set that a Load press just logged:
// kept once the trainer reports it loaded; rolled back to a suggestion if the
// trainer reports an error instead (the request itself succeeded, but the
// motor never engaged, so the set wasn't done).
function voltraSettleLoggedByLoad(state) {
    if (!state) return;
    var m = voltraPendingMap();
    Object.keys(m).forEach(function(id) {
        if (parseInt(id, 10) !== state.ArmedSetID) return;
        var row = (typeof rowBySetId === 'function') ? rowBySetId(id) : null;
        if (state.Loaded) {
            voltraSetPending(id, false);
            if (row) voltraKeepSet(row);
        } else if (state.WantLoad && state.Error) {
            voltraSetPending(id, false);
            // Stop the pending load request before taking the set back.
            fetch('/api/voltra/load', { method: 'POST', headers: writeHeaders(), body: JSON.stringify({ Load: false }) }).catch(function() {});
            // A curated, actionable sidecar message is shown as is; a raw
            // BLE/GATT string isn't something to read mid-set.
            // Curated sidecar text as is; known causes ("not connected") in
            // the same words as a failed request; anything else (a raw
            // BLE/GATT string) as "didn't respond". One action: Retry.
            var raw = String(state.Error);
            var why = voltraActionable(raw)
                ? 'Not loaded: ' + raw.replace(/\bLOAD\b/g, 'Load').replace(/\.$/, '') + '.'
                : /not connected|no trainer|unavailable/i.test(raw) ? voltraFailureWhy(new Error(raw), true)
                : 'Not loaded: the trainer didn\'t respond. Wake it, then retry.';
            if (row) voltraRollback(row, why);
            // Not on screen (another day): just take the log back; a failure
            // joins the failed-delete list with its own Retry.
            else if (typeof deleteSetById === 'function') deleteSetById(id, { name: m[id].name, day: m[id].day, kind: 'load', sugg: m[id].sugg });
        }
    });
}

// voltraFailureWhy turns an arm/load failure into words the athlete can act
// on. The set itself is saved either way; only the trainer didn't follow.
function voltraFailureWhy(e, wantLoad) {
    var what = wantLoad === null ? 'Not set on the trainer'
        : wantLoad ? 'Not loaded' : 'Didn\'t unload';
    var msg = String((e && e.message) || '');
    if (navigator.onLine === false) return what + ': you\'re offline. Retry once you\'re back online.';
    if (/not connected|no trainer|unavailable|HTTP 503/i.test(msg)) return what + ': the trainer isn\'t connected. Wake it, then retry.';
    if (/failed to fetch|networkerror|load failed/i.test(msg) || !msg) return what + ': couldn\'t reach PUMP. Check the connection, then retry.';
    if (/HTTP 5\d\d/.test(msg)) return what + ': PUMP had a problem. Retry in a moment.';
    return what + ': ' + msg.replace(/\bLOAD\b/g, 'Load') + '. Retry when ready.';
}

// voltraStickyNote is a plain note on the row that stays until Load is
// tapped again (voltraToggleLoad clears it) or the row is edited, and is
// announced once.
function voltraStickyNote(entry, msg, quiet) {
    var old = entry.querySelector('.voltra-note');
    if (old) old.remove();
    var note = document.createElement('div');
    note.className = 'voltra-note small text-body-secondary';
    note.textContent = msg;
    (entry.querySelector('.entry-body') || entry).appendChild(note);
    var drop = function() {
        if (note.parentNode) note.remove();
        entry.removeEventListener('input', drop);
        if (entry.dataset.setId) { delete _voltraNotLoaded[entry.dataset.setId]; delete _voltraMissed[entry.dataset.setId]; }
    };
    entry.addEventListener('input', drop);
    if (quiet) return;
    // A message held back to be said together with this one goes first.
    var say = _voltraSayFirst ? _voltraSayFirst + ' ' + msg : msg;
    _voltraSayFirst = '';
    var live = document.getElementById('reorderStatus');
    if (live) { live.textContent = ''; requestAnimationFrame(function() { live.textContent = say; }); }
}
var _voltraSayFirst = '';

// Sets a Load logged without loading the trainer (its row was redrawn while
// it saved), by set id: the row keeps saying so across redraws until Load is
// tapped on it or it's edited.
var _voltraNotLoaded = {};
function voltraNoteNotLoaded(id) {
    _voltraNotLoaded[String(id)] = true;
    voltraApplyNotLoaded(false);
}
var _voltraAdvanceOnShow = 0;
function voltraApplyNotLoaded(quiet) {
    // Missed-set notes stay on their set across redraws (until the sets
    // are logged).
    voltraMissedSettle();
    Object.keys(_voltraMissed).forEach(function(id) {
        var mr = voltraEntryBySetId(Number(id));
        if (mr && !mr.querySelector('.voltra-note')) {
            var n = _voltraMissed[id].n;
            voltraStickyNote(mr, (n === 1 ? '1 earlier set' : n + ' earlier sets') + ' from the trainer didn\'t reach this page while it was away (only the latest did). Add ' + (n === 1 ? 'it' : 'them') + ' with + Add set.', true);
        }
    });
    // Extra sets recorded while this day wasn't shown.
    var pe = voltraPendingExtras();
    if (pe.length) {
        var keep = [];
        pe.forEach(function(x) {
            if (x.gone) {
                var shownG = (document.getElementById('formDate') || {}).value || '';
                if (shownG === x.gone.Date && document.querySelector('#todayEx .workout-entry')) voltraRecordedForGone(x.gone, x.reps, x.weight);
                else keep.push(x);
                return;
            }
            // (Kept until its row is drawn and grouped.)
            var row = voltraEntryBySetId(x.id);
            if (!(row && voltraExtraSet(row, x.reps, x.weight))) keep.push(x);
        });
        voltraSetPendingExtras(keep);
    }
    // A set the trainer finished while its day wasn't shown: move on from it
    // now that its row is back.
    if (_voltraAdvanceOnShow) {
        var doneRow = voltraEntryBySetId(_voltraAdvanceOnShow);
        if (doneRow) { _voltraAdvanceOnShow = 0; voltraChip(doneRow); voltraAdvance(doneRow); }
    }
    Object.keys(_voltraNotLoaded).forEach(function(id) {
        // Gone (deleted) sets are forgotten; one whose delete failed says
        // that instead.
        if (typeof _failedDeletes === 'object' && _failedDeletes[id]) return;
        if (!(window._allSets || []).some(function(x) { return String(x.ID) === id; })) { delete _voltraNotLoaded[id]; return; }
        var row = typeof rowBySetId === 'function' ? rowBySetId(id) : null;
        if (!row || row.querySelector('.voltra-note')) return;
        var w = (row.querySelector('input[name="weight"]') || {}).value || '';
        voltraStickyNote(row, 'Logged, but the trainer wasn\'t loaded. Tap Load to put ' + w + ' lb on it.', quiet);
    });
}

function voltraMarkFailed(entry, text, retry, undoable) {
    // An older "Load cancelled" note would contradict this message.
    var oldNote = entry.querySelector('.voltra-note');
    if (oldNote) oldNote.remove();
    var body = entry.querySelector('.entry-body') || entry;
    var box = entry.querySelector('.voltra-error');
    if (!box) {
        box = document.createElement('div');
        box.className = 'entry-error voltra-error';
        box.setAttribute('role', 'alert');
        box.innerHTML = '<i class="bi bi-exclamation-triangle-fill" aria-hidden="true"></i>' +
            '<span class="entry-error-text"></span>' +
            '<button type="button" class="btn btn-sm btn-link entry-error-retry">Retry</button>';
        body.appendChild(box);
    }
    box.querySelector('.entry-error-text').textContent = text;
    var retryBtn = box.querySelector('.entry-error-retry');
    retryBtn.onclick = function() {
        var sidR = voltraSetId(entry);
        if (sidR && typeof _deletesInFlight === 'object' && _deletesInFlight[String(sidR)]) {
            // Already being taken back (e.g. the connection just returned):
            // keep the message up and say so, rather than clear it early.
            box.querySelector('.entry-error-text').textContent = 'Taking it back…';
            return;
        }
        voltraClearFailed(entry);
        retry();
    };
    // "Remove set": undo the log a failed Load made, through the normal
    // delete (with its Undo toast).
    var rm = box.querySelector('.voltra-remove-set');
    if (undoable && !rm) {
        rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'btn btn-sm btn-link entry-error-retry voltra-remove-set';
        rm.textContent = 'Remove set';
        box.appendChild(rm);
    }
    if (rm) {
        rm.hidden = !undoable;
        rm.onclick = function() { voltraClearFailed(entry); removeEntryWithUndo(entry); };
    }
    // A keyboard Load that failed (the commit may already have moved focus to
    // the next set's ✓) lands on this Retry, so the next key press doesn't
    // log the next set with the trainer unloaded. Typing in a field is left
    // alone.
    var a = document.activeElement;
    if (!a || a === document.body || (a.tagName === 'BUTTON' && a.closest('#todayEx'))) {
        retryBtn.focus({ preventScroll: true });
    }
}

// voltraKeepSet: the trainer took this set, so it is kept: cancel any pending
// "take it back" (failed rollback) for it.
function voltraKeepSet(entry) {
    var sid = voltraSetId(entry);
    if (typeof noteSetLogged === 'function') noteSetLogged();
    entry.classList.remove('entry-delete-failed');
    if (entry._onlineRetry) { window.removeEventListener('online', entry._onlineRetry); entry._onlineRetry = null; }
    if (sid && typeof dropFailedDelete === 'function') dropFailedDelete(sid);
    else if (typeof refreshIdleStatus === 'function') refreshIdleStatus();
}

function voltraClearFailed(entry) {
    var box = entry.querySelector('.voltra-error');
    if (box && box.contains(document.activeElement)) {
        var to = entry.querySelector('.voltra-load-btn');
        if (to) to.focus({ preventScroll: true });
    }
    if (box) box.remove();
}

function voltraFlash(entry, msg) {
    var s = entry.querySelector('.voltra-status');
    if (!s) return;
    s.textContent = msg;
    s.title = '';
    s.classList.add('voltra-status-warn');
    setTimeout(function() { s.classList.remove('voltra-status-warn'); voltraPaint(entry); }, 2500);
}

// voltraActionable reports whether a sidecar error is one of the curated,
// human-readable conditions the athlete can act on directly — as opposed to a
// raw BLE/GATT failure string. These are short enough to live in the row and
// they name the fix ("press LOAD again", correct the weight), so voltraPaint
// shows them verbatim instead of flattening them to a generic banner with the
// detail hidden on hover — otherwise the one message that tells the athlete how
// to recover is the one they never see. The phrases are the stable, instructive
// parts of the strings the sidecar/server already emit (pump_voltra control.py,
// voltra/state.go); match on those rather than the whole string so wording
// tweaks around them don't silently re-bury the message.
function voltraActionable(err) {
    if (!err) return false;
    return err.indexOf('press LOAD again') !== -1 ||
           err.indexOf('unusable weight') !== -1;
}

// voltraPaint renders one entry against the current state. Everything visual
// lives here so there is exactly one place that decides what "ready" looks
// like.
function voltraPaint(entry) {
    if (!entry.classList.contains('voltra-set')) return;
    var sid = voltraSetId(entry);
    var armed = sid !== 0 && _voltraState.ArmedSetID === sid;
    var loaded = armed && !!_voltraState.Loaded;
    // Requested but not (yet) confirmed — the mid-flight and the failing cases.
    var pending = armed && !loaded && !!_voltraState.WantLoad;
    // A set the trainer already finished, now unloaded: it's done, not the
    // one to load next (that's the next set's Load).
    if (armed && !loaded && !pending && voltraDoneHas(sid)) armed = false;

    // The armed-but-not-yet-loaded set is the one you are on now ("current"):
    // highlighted green so it reads as the active set after an auto-advance.
    // This is NOT the engaged state — LOAD is still a deliberate press, and the
    // status text below says so. voltra-loaded (motor confirmed) is a separate,
    // filled style.
    entry.classList.toggle('voltra-current', armed && !loaded);
    entry.classList.toggle('voltra-loaded', loaded);

    var btn = entry.querySelector('.voltra-load-btn');
    var status = entry.querySelector('.voltra-status');
    if (!btn || !status) return;
    // Another day: no trainer controls (✓ and edits still work).
    var live = voltraLiveDay() && !(entry.dataset.voltraReps === '1' && entry.classList.contains('entry-uncommitted'));
    var ctl = btn.closest('.voltra-ctl');
    if (ctl) ctl.hidden = !live;
    if (!live) {
        entry.classList.remove('voltra-current', 'voltra-loaded');
        status.textContent = '';
        return;
    }

    // Whenever a load is requested the button cancels it — labelled UNLOAD once
    // the motor confirms, CANCEL while it is still pending or failing. Only
    // with no request outstanding does it read LOAD.
    // The label names the weight it will set, and the accessible name says
    // which set, so a column of identical "LOAD" buttons is never ambiguous.
    var w = (entry.querySelector('input[name="weight"]') || {}).value || '';
    if (voltraFractional(w)) w = String(Math.round(Number(w))); // what LOAD would set
    var which = (entry.querySelector('.set-badge') || {}).textContent || '';
    var exName = voltraEntryName(entry);
    // "Load 12 lb"; a phone drops the unit ("Load 12", see .vl-unit).
    btn.innerHTML = loaded ? 'Unload' : (pending ? 'Cancel'
        : 'Load' + (w ? ' ' + escapeHtml(w) + '<span class="vl-unit"> lb</span>' : ''));
    btn.setAttribute('aria-label', loaded ? 'Unload the trainer'
        : pending ? 'Cancel loading the trainer'
        : 'Load ' + (w ? w + ' lb ' : '') + 'on the Voltra trainer for ' + which.toLowerCase() + ' of ' + exName +
          (entry.classList.contains('entry-uncommitted') ? '; this also logs the set' : ''));
    btn.title = entry.classList.contains('entry-uncommitted')
        ? 'Logs this set and sets its weight on the trainer'
        : 'Set this weight on the trainer and engage';
    btn.classList.toggle('is-loaded', loaded || pending);

    if (status.classList.contains('voltra-status-warn')) return;
    // A set PUMP is trying to take back: its row message says what's going
    // on; an armed-trainer hint ("tap Load") would contradict it.
    var sidP = voltraSetId(entry);
    if (entry.classList.contains('voltra-taking-back') ||
        (sidP && typeof _deletesInFlight === 'object' && _deletesInFlight[String(sidP)])) {
        status.textContent = 'Taking it back…'; status.title = '';
        btn.setAttribute('aria-disabled', 'true');
        return;
    }
    btn.removeAttribute('aria-disabled');
    if (entry.classList.contains('entry-delete-failed')) { status.textContent = ''; status.title = ''; return; }
    status.title = '';
    status.classList.remove('is-slow');
    var trW = _voltraState && _voltraState.WeightLb;
    var rowW = (entry.querySelector('input[name="weight"]') || {}).value || '';
    if (loaded && trW && rowW !== '' && Number(rowW) !== Number(trW)) {
        // Changed after Load: the trainer still holds the old weight.
        status.textContent = 'Trainer is at ' + trW + ' lb, not ' + rowW + '. Unload, then Load ' + rowW + ' to change it.';
    } else if (loaded) {
        status.textContent = 'Loaded: recording';
    } else if (pending && _voltraState.Error) {
        if (voltraActionable(_voltraState.Error)) {
            // A curated, actionable condition — e.g. reconnected while a load
            // was pending. It is short and names exactly what to do, so show it
            // in full: the whole point is that it gets read and acted on rather
            // than buried behind a generic label.
            // The sidecar names the button in capitals ("press LOAD again");
            // say it the way the button reads.
            status.textContent = String(_voltraState.Error).replace(/\bLOAD\b/g, 'Load').replace(/\bCANCEL\b/g, 'Cancel');
        } else {
            // The raw error is a BLE/GATT string that overflows the row and
            // reads as noise. Show a short label and keep the full text on
            // hover.
            status.textContent = 'Trainer error: tap Cancel to stop';
            status.title = _voltraState.Error;
        }
    } else if (pending) {
        var pinfo = voltraPendingMap()[String(voltraSetId(entry))];
        var slow = pinfo && pinfo.at && Date.now() - pinfo.at > VOLTRA_SLOW_MS;
        status.textContent = slow ? 'Trainer hasn\'t responded. Is it awake? Cancel takes the set back.' : 'Loading…';
        status.classList.toggle('is-slow', !!slow);
    } else if (armed) {
        status.textContent = 'Not loaded: tap Load';
    } else {
        status.textContent = '';
    }
}

function voltraPaintAll() {
    document.querySelectorAll('.workout-entry').forEach(function(entry) {
        voltraDecorate(entry);
        voltraBindRowClick(entry);
        voltraChip(entry);
        voltraPaint(entry);
    });
    if (voltraPendingExtras().length) voltraApplyNotLoaded(true);
}

function voltraApply(state) {
    if (state) {
        _voltraState = state;
        voltraSettleLoggedByLoad(state);
        // Apply a finished set before repainting so the advanced-to row shows as
        // current in the same pass.
        voltraMaybeApplyCompletion(state);
    }
    voltraPaintAll();
    // The "next" highlight follows the trainer (a set still loading keeps it).
    if (typeof refreshIdleStatus === 'function') refreshIdleStatus();
}

// voltraInit wires the page to PUMP's Voltra state. Safe to call when the
// trainer is not in use — with nothing armed, nothing is drawn differently.
function voltraInit() {
    // A Load still unconfirmed from before a reload gets its "hasn't
    // responded" repaint too (the state stream only sends on change).
    Object.keys(voltraPendingMap()).forEach(function(sid) {
        var p = voltraPendingMap()[sid], wait = p && p.at ? p.at + VOLTRA_SLOW_MS + 50 - Date.now() : 0;
        setTimeout(function() {
            var row = document.querySelector('#todayEx .workout-entry[data-set-id="' + sid + '"]');
            if (row && voltraPending(sid)) voltraPaint(row);
        }, Math.max(0, wait));
    });
    fetch('/api/voltra/state').then(function(r) { return r.json(); })
        .then(voltraApply).catch(function() {});

    // Kept open across PUMP restarts (keepOpen); after a reconnect the state
    // is read again (the stream re-sends it too).
    return keepOpen('/api/voltra/stream', function(es) {
        es.addEventListener('state', function(ev) {
            try { voltraApply(JSON.parse(ev.data)); } catch (e) { /* ignore */ }
        });
    }, function() {
        fetch('/api/voltra/state').then(function(r) { return r.json(); }).then(voltraApply).catch(function() {});
    });
}
