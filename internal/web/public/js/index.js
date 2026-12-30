var id = 0;
var today = null;
var _saveTimer = null;

// Every write the page sends bumps _writeSeq, and _writesInFlight counts the
// ones not yet answered. A day refresh (syncDayFromServer) that started
// before a write, or while one is out, may carry the old numbers: it's
// thrown away and asked again once writes have settled, so it can never
// redraw a saved edit back to what it was.
var _writeSeq = 0, _writesInFlight = 0;
// Edits in flight by set id (a redrawn row is a new element; this isn't).
var _patchInFlight = {};
(function() {
    var f0 = window.fetch;
    if (!f0) return;
    window.fetch = function(url, opts) {
        var m = (opts && opts.method || 'GET').toUpperCase();
        if (m === 'GET' || m === 'HEAD') return f0.apply(this, arguments);
        _writeSeq++; _writesInFlight++;
        var done = function() {
            _writesInFlight = Math.max(0, _writesInFlight - 1);
            // A "Saving…" put up only because writes were out is re-checked
            // once they're all answered (each reply's own status lands first).
            if (!_writesInFlight) setTimeout(function() {
                var st = document.getElementById('saveStatus');
                if (!_writesInFlight && st && st.dataset.inflight === '1' && typeof refreshIdleStatus === 'function') {
                    st.dataset.inflight = '';
                    if (/saving/.test(st.className)) st.className = 'save-status';
                    refreshIdleStatus();
                }
            }, 0);
        };
        var p = f0.apply(this, arguments);
        p.then(done, done);
        // PUMP answered: any live stream it closed while away reopens now.
        p.then(function(r) { if (r && r.ok && window._keepOpenKicks) window._keepOpenKicks.forEach(function(k) { k(); }); }, function() {});
        return p;
    };
})();

// saveStatus sets the header status word. For an error, `err` (the caught
// failure) picks the explanation, and `onRow` marks a failure already shown on
// its own row: then the header word is enough and the page banner stays down,
// so one failed ✓ isn't announced three times.
// failureSummary is the one description of everything currently failing,
// used by the header, the sticky bar and the plan line so they never name
// different things: unsaved rows, the page-level failure (new order, plan
// advance), and deletes that didn't go through (on this day or others).
function failureSummary() {
    var rows = document.querySelectorAll('#todayEx .entry-save-failed').length;
    // A failed ✓ is a set not saved; a failed edit to a logged set is a
    // change not saved (the set is still logged at its saved numbers).
    var edits = document.querySelectorAll('#todayEx .entry-save-failed:not(.entry-uncommitted)').length;
    var newRows = rows - edits;
    var banner = document.getElementById('saveErrorBanner');
    var page = banner && !banner.hidden && _pageFailLabel && !/delet/i.test(_pageFailLabel) ? _pageFailLabel : '';
    // Deletes you asked for vs. Voltra sets PUMP tried to take back after a
    // Load that never engaged: worded for what happened to you.
    var dels = 0, loads = 0;
    var fd = (typeof _failedDeletes === 'object') ? _failedDeletes : {};
    // Only this day's (another day's are in the other-day note).
    var shownDay = (document.getElementById('formDate') || {}).value || '';
    Object.keys(fd).forEach(function(id) {
        if (fd[id].day && fd[id].day !== shownDay && !rowBySetId(id)) return;
        if (fd[id].kind === 'load') loads++; else dels++;
    });
    document.querySelectorAll('#todayEx .entry-delete-failed').forEach(function(r) {
        if (!fd[String(r.dataset.setId)]) dels++;
    });
    var parts = [];
    if (newRows) parts.push(newRows + (newRows === 1 ? ' set' : ' sets') + ' not saved');
    if (edits) parts.push(edits + (edits === 1 ? ' change' : ' changes') + ' not saved');
    if (page) parts.push(parts.length ? page.charAt(0).toLowerCase() + page.slice(1) : page);
    if (dels) parts.push(dels + (dels === 1 ? ' set' : ' sets') + ' not deleted');
    if (loads) parts.push(loads + (loads === 1 ? ' set' : ' sets') + ' still to take back');
    dels += loads;
    var short = rows ? 'Not saved'
        : page ? (/advance/i.test(page) ? 'Not advanced' : /order/i.test(page) ? 'Order not saved' : 'Not saved')
        : loads && dels === loads ? 'Still logged'
        : dels ? 'Not deleted' : '';
    return { text: parts.join(' · '), short: short, rows: rows, page: page, dels: dels, any: parts.length > 0 };
}

function saveStatus(state, text, err, onRow) {
    var s = document.getElementById('saveStatus');
    if (!s) return;
    // While Mark complete runs, saves under it are part of completing.
    if (window._completing && (state === 'saving' || state === 'saved')) { state = 'saving'; text = 'Completing…'; }
    s.className = 'save-status' + (state ? ' ' + state : '');
    s.dataset.inflight = '';
    // A failure on one row is reported on that row (with Retry) and in the
    // sticky bar; the section header stays quiet rather than say it a third time.
    // In per-set mode an unrelated save succeeding doesn't fix a page-level
    // failure (e.g. the new order): leave its banner and Retry up.
    var bannerEl = document.getElementById('saveErrorBanner');
    var keepBanner = window._autoLog && state !== 'error' && _retryAction && bannerEl && !bannerEl.hidden;
    if (keepBanner) {
        var sumK = failureSummary();
        s.className = 'save-status error';
        s.textContent = sumK.text || _pageFailLabel || 'Not saved';
        syncBarSaveError();
        if (typeof updatePlanProgress === 'function') updatePlanProgress();
        return;
    }
    s.textContent = (state === 'error' && onRow) ? '' : (text || '');
    // A row-level failure is shown on its row; it must not clear a page-level
    // failure (e.g. "New order not saved") that is still waiting for Retry.
    if (!(state === 'error' && onRow && _retryAction)) showSaveError(state === 'error' && !onRow ? text : '', err);
    // Mirror a failure into the sticky date bar, which is always on screen;
    // the log header and the banner can be scrolled out of view.
    // The bar's "Not saved" stays up while any row is still failed, even if
    // an unrelated save just succeeded.
    // While anything is still failing the header keeps saying so (all of it,
    // in one line): a "Saved" for an unrelated set would contradict it.
    var sum = failureSummary();
    if (sum.any && state !== 'saving') {
        s.className = 'save-status error';
        s.textContent = sum.text;
    }
    syncBarSaveError();
    // (The bar shows only what failureSummary says is failing on this page.)
    if (!sum.any && state === 'error' && onRow) { s.className = 'save-status'; s.textContent = ''; }
    if (typeof updatePlanProgress === 'function') updatePlanProgress();
    if (state === 'saved') {
        setTimeout(function() {
            if (s.className === 'save-status saved') refreshIdleStatus();
        }, 2000);
    }
}

// showSaveError raises (or clears) the failed-save banner above the log: what
// went wrong, that the sets are still on screen, and a Retry that re-runs the
// save. A failed save must never be a quiet 11px word in the header.
var _retryAction = null;
function setRetryAction(fn) { _retryAction = fn; }

// A day left with failed sets on it (they're kept there with their Retry):
// other days say so, with a way back. Cleared once that day is shown again.
function getLeftUnsaved() {
    try { return JSON.parse(sessionStorage.getItem('pumpLeftUnsaved') || 'null'); } catch (e) { return null; }
}
function setLeftUnsaved(v) {
    try { if (v) sessionStorage.setItem('pumpLeftUnsaved', JSON.stringify(v)); else sessionStorage.removeItem('pumpLeftUnsaved'); } catch (e) {}
}
var _awayDeletes = null;
function syncLeftUnsaved(date) {
    var el = document.getElementById('leftUnsaved');
    if (!el) return;
    var v = getLeftUnsaved();
    if (v && v.day === date) { setLeftUnsaved(null); v = null; }
    var ad = _awayDeletes;
    var rb = el.querySelector('.left-unsaved-retry');
    if (rb) {
        rb.hidden = !ad;
        if (ad) rb.onclick = function() {
            // Busy while it goes; then say how it went (the note's own text
            // is redrawn from what's still failing).
            rb.disabled = true; rb.textContent = 'Retrying…';
            var live = document.getElementById('reorderStatus');
            var done = function() { return true; };
            Promise.all(ad.ids.map(function(id) { return deleteSetById(id).then(done, done); }))
                .then(function() {
                    rb.disabled = false; rb.textContent = 'Retry delete';
                    // Gone from the failure list = deleted.
                    var ok = ad.ids.every(function(id) { return !_failedDeletes[String(id)]; });
                    // The cause from the retry's own failure, not a guess.
                    var left = ad.ids.filter(function(id) { return _failedDeletes[String(id)]; });
                    var cause = ok ? '' : saveFailureWhy((_failedDeletes[String(left[0])] || {}).err).replace('saving it', 'deleting it');
                    var msg = ok ? 'Deleted.' : 'Still couldn\'t delete: ' + cause;
                    if (live) { live.textContent = ''; requestAnimationFrame(function() { live.textContent = msg; }); }
                    if (!ok) {
                        var t = el.querySelector('.left-unsaved-text');
                        // "Couldn't delete X from Nov 29; it's still logged." →
                        // "Still couldn't delete X from Nov 29: <cause>"
                        if (t) t.textContent = t.textContent.replace(/(?:Still c|C)ouldn't (delete|take back)([^;:]*)(?:; (?:it's|they're) still logged\.|: [^]*$)/, function(_, verb, what) { return 'Still couldn\'t ' + verb + what + ': ' + cause; });
                        rb.focus();
                    } else {
                        var go = el.querySelector('.left-unsaved-go');
                        if (go && !go.hidden && !el.hidden) go.focus();
                        else { var h = document.getElementById('workoutLogTitle'); if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); } }
                    }
                });
        };
    }
    var goBtn = el.querySelector('.left-unsaved-go');
    if (!v && ad) {
        // Only deletes from another day: say so, with Retry (and a way there
        // when they're all from one day).
        el.querySelector('.left-unsaved-text').textContent = ad.text;
        if (goBtn) {
            goBtn.hidden = ad.days.length !== 1;
            if (ad.days.length === 1) { goBtn.textContent = 'Go to ' + (ad.days[0] === todayStr() ? 'today' : fmtDate(ad.days[0])); goBtn.onclick = function() { navigateToDate(ad.days[0]); }; }
        }
        el.hidden = false;
        return;
    }
    if (!v) { el.hidden = true; return; }
    if (goBtn) goBtn.hidden = false;
    var label = typeof fmtDate === 'function' ? fmtDate(v.day) : v.day;
    var sets = v.sets != null ? v.sets : (v.n || 0), changes = v.changes || 0;
    var what = [];
    if (sets) what.push(sets + ' set' + (sets === 1 ? '' : 's'));
    if (changes) what.push(changes + ' change' + (changes === 1 ? '' : 's'));
    var one = sets + changes === 1;
    // "Nov 29 has 1 set that didn't save. Go there to retry it."
    el.querySelector('.left-unsaved-text').textContent = label + ' has ' + what.join(' and ') +
        ' that didn\'t save. Go there to retry ' + (one ? 'it' : 'them') + '.' + (ad ? ' ' + ad.text : '');
    var btn = el.querySelector('.left-unsaved-go');
    btn.textContent = 'Go to ' + (v.day === todayStr() ? 'today' : label);
    btn.onclick = function() {
        navigateToDate(v.day);
        // Then to what the note pointed at: the first unsaved set's Retry.
        var tries = 0;
        (function focusRetry() {
            var r = document.querySelector('#todayEx .entry-save-failed .entry-error-retry');
            if (r) { r.focus({ preventScroll: true }); r.scrollIntoView({ block: 'center' }); return; }
            if (++tries < 20) setTimeout(focusRetry, 100);
        })();
    };
    el.hidden = false;
}

// _pageFailLabel names the page-level failure the banner is about ("New
// order not saved", "Plan didn't advance"), so the header, sticky bar, plan
// progress and leave dialog say the same thing instead of "a set".
var _pageFailLabel = '';
function showSaveError(text, err) {
    var b = document.getElementById('saveErrorBanner');
    if (!b) return;
    if (!text) {
        b.hidden = true; _retryAction = null; _pageFailLabel = ''; syncBarSaveError();
        // Deletes that failed on other days get the banner back once another
        // failure stops using it.
        if (!_syncingDeletes && typeof _failedDeletes === 'object' && Object.keys(_failedDeletes).length) syncFailedDeletes();
        return;
    }
    _pageFailLabel = text;
    b.querySelector('.save-error-text').textContent = (text || 'Not saved') + '. ' +
        saveFailureWhy(err) + ' Your changes are still on this page.';
    b.hidden = false;
}

// syncBarSaveError shows the sticky "Not saved" while anything is failing,
// worded for what it is.
function syncBarSaveError() {
    var bar = document.getElementById('barSaveError');
    if (!bar) return;
    var banner = document.getElementById('saveErrorBanner');
    var sum = failureSummary();
    var bannerUp = !!(banner && !banner.hidden);
    bar.hidden = !sum.any && !bannerUp;
    var t = bar.querySelector('.bar-save-error-text');
    var full = sum.text || _pageFailLabel || 'Not saved';
    // On a phone the bar keeps a short word so the date beside it stays on
    // one line (unsaved work outranks a failed delete); the full wording is
    // in its accessible name and the header.
    var narrow = window.matchMedia && window.matchMedia('(max-width: 575.98px)').matches;
    if (t) t.textContent = narrow ? (sum.short || 'Not saved') : (sum.rows ? 'Not saved' : sum.page || (sum.dels ? 'Not deleted' : full));
    bar.setAttribute('aria-label', full + ': show what failed');
    bar.title = full;
}

// showSaveFailure brings the failure into view (the first failed row, else the
// page banner) and puts focus on its Retry.
function showSaveFailure() {
    var target = document.querySelector('#todayEx .entry-save-failed, #todayEx .entry-delete-failed') ||
        document.getElementById('saveErrorBanner');
    if (!target || target.hidden) return;
    target.scrollIntoView({ block: 'center' });
    // Retry, never the row's × that comes before it in the markup.
    var retry = target.querySelector('.entry-error-retry') || target.querySelector('button');
    var group = target.closest && target.closest('.workout-entry-group.multi-fail');
    if (group) retry = group.querySelector('.group-error .entry-error-retry');
    if (retry) retry.focus({ preventScroll: true });
}

// saveFailureWhy explains a failed request in plain words. fetch() rejects
// with a TypeError when nothing came back (no network, server unreachable);
// the save paths throw Error('HTTP <status>') when the server answered no.
function saveFailureWhy(err) {
    if (navigator.onLine === false) return "You're offline; retry once you're back online.";
    var m = err && /HTTP (\d+)/.exec(String(err.message || err));
    if (m) {
        var code = +m[1];
        if (code === 400 || code === 422) return 'PUMP couldn\'t accept those numbers; check the weight and reps, then retry.';
        if (code === 404) return 'That set no longer exists; reload the page to see the current log.';
        if (code === 409) return 'That set changed on another device; reload the page, then retry.';
        if (code === 401 || code === 403) return 'You\'re signed out or not allowed to do that; reload the page to sign in again.';
        if (code >= 500) return 'PUMP had a problem saving it; retry in a moment.';
        return 'PUMP turned it down (error ' + code + ').';
    }
    return "Couldn't reach PUMP; check the connection and retry.";
}

// settleSaveStatus clears a "Saving…" that turned out to have nothing to send
// back to the at-rest summary.
function settleSaveStatus() {
    // Mark complete's "Completing…" stands until it reloads or stops.
    if (window._completing) return;
    var s = document.getElementById('saveStatus');
    if (s && /saving/.test(s.className)) s.className = 'save-status';
    refreshIdleStatus();
}

// Leaving the page while something is unsaved loses it: ask first.
window.addEventListener('beforeunload', function(e) {
    if (window._dayAdvanced) return;
    if (unsavedOnPage()) {
        e.preventDefault();
        e.returnValue = '';
    }
});

function retrySave() {
    var again = _retryAction || saveWorkout;
    // The banner (and its focused Retry) is about to hide; keep focus on the
    // log rather than letting it drop to <body>.
    var banner = document.getElementById('saveErrorBanner');
    if (banner && banner.contains(document.activeElement)) {
        var head = document.getElementById('workoutLogTitle');
        if (head) { head.setAttribute('tabindex', '-1'); head.focus({ preventScroll: true }); }
    }
    showSaveError('');
    again();
}

// refreshIdleStatus paints the at-rest save state so the header always says
// where the day stands: how many prefilled sets still await ✓, otherwise that
// everything logged is saved. Leaves an in-flight or error state alone.
// The suggested-sets tip explains itself once; after "Hide this tip" it stays
// hidden on this device. The dashed styling still marks suggested rows.
function prefillHintDismissed() {
    try { return window.localStorage.getItem('pumpPrefillHintHidden') === '1'; } catch (_) { return false; }
}
function dismissPrefillHint() {
    try { window.localStorage.setItem('pumpPrefillHintHidden', '1'); } catch (_) {}
    var hint = document.getElementById('prefillHint');
    if (hint) hint.hidden = true;
    var log = document.getElementById('workoutLogTitle');
    if (log) { log.setAttribute('tabindex', '-1'); log.focus({ preventScroll: true }); }
}

function refreshIdleStatus() {
    if (typeof updatePlanProgress === 'function') updatePlanProgress();
    if (typeof updateCompletedSummary === 'function') updateCompletedSummary();
    // "Plan loaded" follows whether its sets are actually on screen.
    if (typeof updateQueueButton === 'function') updateQueueButton();
    // Only the next set to do gets the filled ✓; later suggestions show an
    // outlined one, so the eye lands on "now" rather than a column of green.
    // "Next" follows on from the set just logged: the next suggestion after
    // it (its own exercise first, then the ones below), else the first on
    // the page — finishing an exercise early or going out of order is normal.
    var pendingAll = Array.prototype.slice.call(document.querySelectorAll('#todayEx .workout-entry.entry-uncommitted'));
    var anchor = _lastLoggedRow && _lastLoggedRow.isConnected && !_lastLoggedRow.classList.contains('entry-uncommitted') ? _lastLoggedRow : null;
    var firstPending = null;
    if (anchor) {
        firstPending = pendingAll.find(function(r) {
            return anchor.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING;
        }) || null;
    }
    // A set just taken back is the next one; one still loading on the
    // trainer keeps the highlight (its Load is its Cancel) until it settles.
    var pref = window._preferNextRow;
    if (pref && pref.isConnected && pref.classList.contains('entry-uncommitted')) firstPending = pref;
    else window._preferNextRow = null;
    firstPending = firstPending || pendingAll[0] || null;
    var loadingRow = null;
    // The set on the trainer while it hasn't confirmed loading yet.
    var vs = (typeof _voltraState === 'object' && _voltraState) || null;
    if (vs && vs.WantLoad && !vs.Loaded && vs.ArmedSetID) {
        loadingRow = document.querySelector('#todayEx .workout-entry[data-set-id="' + vs.ArmedSetID + '"]');
    }
    if (!loadingRow && typeof voltraPendingMap === 'function') {
        Object.keys(voltraPendingMap()).some(function(id) {
            var r = document.querySelector('#todayEx .workout-entry[data-set-id="' + id + '"]');
            if (r) loadingRow = r;
            return !!r;
        });
    }
    // On a Voltra set the next action is Load (which also logs it), so Load
    // gets the highlight and ✓ stays outlined.
    // The dictate mic shows on the latest logged set (and on any row being
    // edited), not on every logged row.
    var loggedRows = document.querySelectorAll('#todayEx .workout-entry:not(.entry-uncommitted)');
    var lastLogged = anchor || (loggedRows.length ? loggedRows[loggedRows.length - 1] : null);
    loggedRows.forEach(function(r) { r.classList.toggle('is-last-logged', r === lastLogged); });
    var nextOk = loadingRow ? loadingRow.querySelector('.voltra-load-btn') : firstPending && (
        (firstPending.classList.contains('voltra-set') && firstPending.dataset.voltraReps !== '1' && (typeof voltraLiveDay !== 'function' || voltraLiveDay()) && firstPending.querySelector('.voltra-load-btn')) ||
        firstPending.querySelector('.entry-confirm-btn'));
    document.querySelectorAll('#todayEx .is-next').forEach(function(b) {
        if (b !== nextOk) b.classList.remove('is-next');
    });
    if (nextOk) nextOk.classList.add('is-next');
    var vHint = document.querySelector('.prefill-hint-voltra');
    if (vHint) vHint.hidden = !document.querySelector('#todayEx .workout-entry.voltra-set.entry-uncommitted') ||
        (typeof voltraLiveDay === 'function' && !voltraLiveDay());
    var hint = document.getElementById('prefillHint');
    // The tip has done its job once a set is logged; it stops taking room.
    if (hint) hint.hidden = prefillHintDismissed() ||
        !document.querySelector('#todayEx .workout-entry.entry-uncommitted') ||
        !!document.querySelector('#todayEx .workout-entry:not(.entry-uncommitted)');
    var s = document.getElementById('saveStatus');
    // Leave a save in flight, or a whole-page failure (its banner is up),
    // alone; row-level failures are counted below.
    var banner = document.getElementById('saveErrorBanner');
    // The sticky "Not saved" follows what is actually failing on the page,
    // so it never outlives the rows (or banner) it points at.
    if (!(s && /saving/.test(s.className) && s.dataset.inflight !== '1')) syncBarSaveError();
    // A save's own "Saving…" stands until its reply; one put up below only
    // because writes were out is re-derived every time (a failure wins).
    if (!s || (/saving/.test(s.className) && s.dataset.inflight !== '1')) return;
    var logged = document.querySelectorAll('#todayEx .workout-entry:not(.entry-uncommitted)').length;
    // Suggested rows are counted by the plan card ("0 of 11 planned sets
    // logged") and marked by their own styling, so the header only reports
    // the save state: everything failing, in one line, or All saved.
    var sum = failureSummary();
    if (sum.any || (banner && !banner.hidden)) {
        s.className = 'save-status error';
        s.textContent = sum.text || _pageFailLabel || 'Not saved';
    } else if (_writesInFlight > 0 || document.querySelector('#todayEx .workout-entry[data-dirty="true"]:not(.entry-save-failed)')) {
        // An edit or set is still on its way (e.g. sent as the day was left
        // and redrawn): not "All saved" until it's answered.
        s.className = 'save-status saving';
        s.dataset.inflight = '1';
        s.textContent = window._completing ? 'Completing…' : 'Saving…';
    } else if (logged) {
        s.className = 'save-status idle';
        // Another day still has something unsaved (its note says which): this
        // one is saved, not everything.
        var lu = document.getElementById('leftUnsaved');
        s.innerHTML = '<i class="bi bi-check2" aria-hidden="true"></i>' + (lu && !lu.hidden ? 'This day saved' : 'All saved');
    } else {
        s.className = 'save-status'; s.textContent = '';
    }
}

// saveWorkout picks the save strategy. Per-set is required whenever a sidecar
// may be writing: saveWorkoutBulk rewrites the entire day from the DOM, so any
// row this browser never saw — a set pump-cv or pump-voltra just wrote — is
// deleted, and the rows that survive lose source/confidence/pending/clip_path.
function saveWorkout() {
    if (window._autoLog) {
        return saveWorkoutPerSet();
    } else {
        saveWorkoutBulk();
    }
}

// Failed edits to logged sets are kept per day (sessionStorage
// pumpFailedEdits:<date>, by set id), like failed ✓s are in the prefill
// store: leaving the day or reloading never drops them, and the row comes
// back with the typed numbers, "Not saved" and Retry.
function readFailedEdits(day) {
    try { return JSON.parse(sessionStorage.getItem('pumpFailedEdits:' + day) || '{}') || {}; } catch (e) { return {}; }
}
function writeFailedEdits(day, m) {
    try {
        if (Object.keys(m).length) sessionStorage.setItem('pumpFailedEdits:' + day, JSON.stringify(m));
        else sessionStorage.removeItem('pumpFailedEdits:' + day);
    } catch (e) {}
}
function keepFailedEdit(day, sid, entry, err) {
    if (!day || !sid) return;
    var m = readFailedEdits(day);
    var v = function(n) { var i = entry.querySelector('input[name="' + n + '"]'); return i ? i.value : undefined; };
    var prevMsg = m[sid] && m[sid].msg;
    m[sid] = { weight: v('weight'), reps: v('reps'), added: v('added_weight'), msg: err && err.message ? err.message : (err === null ? (prevMsg || '') : '') };
    writeFailedEdits(day, m);
}
function dropFailedEdit(day, sid) {
    if (!day || !sid) return;
    var m = readFailedEdits(day);
    if (m[sid]) { delete m[sid]; writeFailedEdits(day, m); }
}
// restoreFailedEdits puts a day's kept failed edits back on its drawn rows.
function restoreFailedEdits(date) {
    var m = readFailedEdits(date), any = false;
    // (An edit already on its way isn't sent again; its reply settles it.)
    Object.keys(m).forEach(function(sid) {
        if (typeof _failedDeletes === 'object' && _failedDeletes[sid]) return; // being deleted
        var row = rowBySetId(sid);
        if (!row) { return; }
        var e = m[sid];
        var set = function(n, val) { var i = row.querySelector('input[name="' + n + '"]'); if (i && val !== undefined) i.value = val; };
        set('weight', e.weight); set('reps', e.reps); set('added_weight', e.added);
        row.dataset.dirty = 'true';
        any = true;
    });
    // Re-sent now; a failure marks the row "Change not saved" with Retry.
    if (any) setTimeout(function() {
        if (!window._autoLog) return;
        // Something is going out: the header says so (not "All saved").
        if (document.querySelector('#todayEx .workout-entry[data-dirty="true"]:not(.entry-delete-failed)')) saveStatus('saving', 'Saving…');
        saveWorkoutPerSet({ skipFailed: true });
    }, 0);
}

// flushPendingSave sends a change still waiting on the 600 ms autosave timer
// now, before the log is redrawn or the page goes (a day change, a midnight
// follow, a link): otherwise the redraw drops the edit unsent. Resolves once
// it has settled (failures stay marked on their rows, with Retry).
var _flushKeepalive = false;
function flushPendingSave(keepalive) {
    // Rows already marked failed wait for their Retry (or 'online'): leaving
    // the day doesn't re-send them.
    var pending = _saveTimer || document.querySelector('#todayEx .workout-entry[data-dirty="true"]:not(.entry-uncommitted):not(.entry-save-failed):not(.entry-delete-failed)');
    if (!pending || !window._autoLog) return Promise.resolve();
    clearTimeout(_saveTimer); _saveTimer = null;
    _flushKeepalive = !!keepalive;
    var p;
    try { p = window._autoLog ? saveWorkoutPerSet({ skipFailed: true }) : saveWorkout(); } finally { _flushKeepalive = false; }
    return Promise.resolve(p).catch(function() {});
}

function saveWorkoutBulk() {
    var form = document.forms['sets'];
    if (!form) return;
    if (typeof voltraWholePound === 'function') {
        form.querySelectorAll('.workout-entry.voltra-set').forEach(voltraWholePound);
    }
    saveStatus('saving', 'Saving…');
    fetch('/set/', { method: 'POST', body: new FormData(form) })
        .then(function(r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            saveStatus('saved', 'Saved');
        })
        .catch(function(err) { saveStatus('error', 'Not saved', err); });
}

// Read the current field values from a workout entry.
function entryToSet(entry) {
    // A Voltra set is saved in whole pounds, as the trainer loads it.
    if (typeof voltraWholePound === 'function') voltraWholePound(entry);
    var name   = entry.querySelector('input[name="name"]').value;
    var weight = entry.querySelector('input[name="weight"]').value;
    var reps   = entry.querySelector('input[name="reps"]').value;
    var color  = entry.querySelector('input[name="workout_color"]').value;
    var note   = entry.querySelector('input[name="note"]').value;
    var dateInput = document.getElementById('formDate');
    var out = {
        Date: dateInput ? dateInput.value : (today || ''),
        Name: name,
        Color: color,
        WorkoutColor: color,
        Weight: weight || '0',
        Reps: parseInt(reps, 10) || 0,
        Note: note,
        Source: entry.dataset.source || 'manual',
    };
    // Only bodyweight rows carry AddedWeight; leaving it off keeps ordinary
    // sets' added_weight NULL server-side.
    if (entry.dataset.bodyweight === 'true') {
        var addedInput = entry.querySelector('input[name="added_weight"]');
        var raw = addedInput ? addedInput.value : '';
        out.AddedWeight = raw === '' ? '0' : raw;
    }
    return out;
}

// showEntryHint puts a short prompt on a row (cleared once it's typed in).
function showEntryHint(entry, text) {
    var body = entry.querySelector('.entry-body') || entry;
    var h = body.querySelector('.entry-hint');
    if (!h) {
        h = document.createElement('p');
        h.className = 'entry-hint small mb-0';
        h.setAttribute('role', 'alert');
        body.appendChild(h);
        entry.addEventListener('input', function clr() { if (h.parentNode) h.remove(); entry.removeEventListener('input', clr); });
    }
    h.textContent = text;
}

// newSetProblem: what stops a suggestion being logged as shown, or ''. A
// blank or invalid number would be saved as 0; a bodyweight set needs no weight.
function newSetProblem(e) {
    var w = (e.querySelector('input[name="weight"]') || {}).value, r = (e.querySelector('input[name="reps"]') || {}).value;
    if (r === '' || isNaN(+r) || +r < 1) return 'Enter the reps to log this set.';
    if (e.dataset.bodyweight !== 'true' && (w === '' || isNaN(+w) || +w < 0)) return 'Enter the weight to log this set.';
    return '';
}
// A number in the log is selected when its field is focused, so typing
// replaces it (tapping "140" and typing 145 gave 141450).
document.addEventListener('focusin', function(e) {
    var t = e.target;
    if (!t || t.tagName !== 'INPUT' || !/^(weight|reps|added_weight)$/.test(t.name || '')) return;
    // Suggestions and logged sets alike: a tap then typing replaces the
    // number (a logged 140 corrected to 135 became 141350).
    if (!t.closest('#todayEx .workout-entry')) return;
    setTimeout(function() { if (document.activeElement === t) { try { t.select(); } catch (_) {} } }, 0);
});

// implausibleWeight returns the typed weight when it is far above anything
// this exercise has been done at (a slip like 141450 for 145), else ''.
function implausibleWeight(e) {
    var w = +((e.querySelector('input[name="weight"]') || {}).value || 0);
    if (!(w > 0)) return '';
    var name = (e.querySelector('input[name="name"]') || {}).value || '';
    var ref = 0;
    (window._allExs || []).forEach(function(x) { if (x.Name === name && +x.Weight > ref) ref = +x.Weight; });
    (window._allSets || []).forEach(function(x) { if (x.Name === name && +x.Weight > ref) ref = +x.Weight; });
    var m = /Target ([\d.]+) lb/.exec(e.dataset.target || '');
    if (m && +m[1] > ref) ref = +m[1];
    var limit = ref > 0 ? Math.max(ref * 2, ref + 50) : 1000;
    return w > limit ? String(w) : '';
}
// plausibilityProblem says when a row's numbers look like a slip (a weight
// far above anything logged for the exercise, or reps far beyond any set of
// it), else ''. Asked once per value: _bigOk holds the numbers Rob kept.
function plausibilityProblem(e) {
    var w = implausibleWeight(e);
    if (w) return w + ' lb is far above anything logged for this.';
    var r = +((e.querySelector('input[name="reps"]') || {}).value || 0);
    var name = (e.querySelector('input[name="name"]') || {}).value || '';
    var refR = 0;
    (window._allSets || []).forEach(function(x) { if (x.Name === name && +x.Reps > refR && String(x.ID) !== String(e.dataset.setId || '')) refR = +x.Reps; });
    if (r > Math.max(60, refR * 3)) return r + ' reps is far beyond any set of this.';
    var aw = +((e.querySelector('input[name="added_weight"]') || {}).value || 0);
    if (aw > 0) {
        var refA = 0;
        (window._allSets || []).forEach(function(x) { if (x.Name === name && +x.AddedWeight > refA && String(x.ID) !== String(e.dataset.setId || '')) refA = +x.AddedWeight; });
        if (aw > (refA > 0 ? Math.max(refA * 2, refA + 50) : 200)) return '+' + aw + ' lb added is far above anything logged for this.';
    }
    return '';
}
function focusMissingNumber(e) {
    // The same rules as newSetProblem: reps blank/invalid/under 1 first, then
    // a weight that's blank (unless bodyweight), invalid or negative.
    var r = e.querySelector('input[name="reps"]'), w = e.querySelector('input[name="weight"]');
    var badR = r && (r.value === '' || isNaN(+r.value) || +r.value < 1);
    var badW = w && ((w.value === '' && e.dataset.bodyweight !== 'true') || isNaN(+w.value) || +w.value < 0);
    var inp = badR ? r : badW ? w : null;
    if (inp) { inp.focus(); inp.scrollIntoView({ block: 'nearest' }); }
}

// logEditProblem says what's wrong with a logged set's numbers, or ''.
function logEditProblem(e) {
    var w = (e.querySelector('input[name="weight"]') || {}).value, r = (e.querySelector('input[name="reps"]') || {}).value;
    var saved = (window._allSets || []).find(function(x) { return String(x.ID) === String(e.dataset.setId); });
    var wasZero = saved && !(Number(saved.Weight) > 0);
    if (r === '' || isNaN(+r) || +r < 0) return 'Enter the reps to save this change.';
    if ((w === '' && !wasZero) || isNaN(+w) || +w < 0) return 'Enter the weight to save this change.';
    return '';
}

function saveWorkoutPerSet(opts) {
    opts = opts || {};
    var saveDay = (document.getElementById('formDate') || {}).value || '';
    var dirty = Array.prototype.filter.call(document.querySelectorAll('.workout-entry[data-dirty="true"]'), function(e) {
        // A flush (leaving, hiding) sends pending edits only: failed rows wait
        // for their Retry, and a row's save already out isn't sent twice.
        // A set being deleted has no change to save, whatever the call.
        if (e.classList.contains('entry-delete-failed') || (e.dataset.setId && typeof _failedDeletes === 'object' && _failedDeletes[e.dataset.setId])) return false;
        if (opts.skipFailed && (e.classList.contains('entry-save-failed') || e._saveInFlight || (e.dataset.setId && _patchInFlight[e.dataset.setId]))) return false;
        // Hiding the page mid-edit with a blank or invalid number: kept for
        // the day instead of sent (a blank weight would save as 0 lb).
        // A logged set is never saved with a blank or invalid number (a
        // blank weight would become 0 lb): the change is kept for the day and
        // the row asks for the number. A bodyweight set saved at 0 may stay blank.
        if (e.dataset.setId && !e.classList.contains('entry-uncommitted')) {
            var bad = logEditProblem(e);
            if (bad) {
                keepFailedEdit(saveDay, e.dataset.setId, e, null);
                // Its Retry goes to the empty field (there's nothing to resend).
                if (!opts.skipInvalid) markEntryFailed(e, function() { focusMissingNumber(e); }, null, bad);
                return false;
            }
            // A slip (a number far beyond anything logged) isn't saved until
            // Rob says so: Retry keeps it.
            var odd = plausibilityProblem(e);
            if (odd && e._bigOk !== rowNums(e)) {
                keepFailedEdit(saveDay, e.dataset.setId, e, null);
                if (!opts.skipInvalid) markEntryFailed(e, function() {
                    e._bigOk = rowNums(e);
                    e.dataset.dirty = 'true';
                    return saveWorkoutPerSet();
                }, null, 'Change not saved: ' + odd + ' Fix it, or Retry to save it anyway.');
                return false;
            }
        }
        if (opts.skipInvalid) {
            var w = (e.querySelector('input[name="weight"]') || {}).value, r = (e.querySelector('input[name="reps"]') || {}).value;
            if (w === '' || r === '' || isNaN(+w) || isNaN(+r)) return false;
        }
        return true;
    });
    if (dirty.length === 0) { settleSaveStatus(); return; }
    var promises = [];
    dirty.forEach(function(entry) {
        // A create already in flight has no id yet. Starting a second one
        // would POST the same row twice — type a weight within ~600 ms of
        // adding an exercise on a slow connection and you get two sets, one
        // blank. Leave it dirty; the next autosave PATCHes it with an id.
        if (entry.dataset.saving === 'true') return;

        var sid = entry.dataset.setId;
        var body = entryToSet(entry);
        var p;
        // Only the latest save of a row decides its state: a slow older one
        // finishing later mustn't clear (or set) a newer one's result.
        var gen = entry._saveGen = (entry._saveGen || 0) + 1;
        entry._saveInFlight = true;
        if (sid) _patchInFlight[sid] = (_patchInFlight[sid] || 0) + 1;
        // An edit is kept for its day before it's sent, and dropped only when
        // the server has it: a reload, a closed tab or a day change while it's
        // in flight (or a keepalive send that fails) can't lose it.
        if (sid) keepFailedEdit(saveDay, sid, entry, null);
        if (sid) {
            var patch = {
                Name: body.Name,
                Weight: body.Weight,
                Reps: body.Reps,
                Note: body.Note,
            };
            if (body.AddedWeight !== undefined) patch.AddedWeight = body.AddedWeight;
            // Carry provenance so a Voltra-filled set keeps its source across
            // the next load — the "Updated by Voltra" chip is driven by it. Only
            // sent when the row is Voltra-stamped; a manual edit leaves source
            // untouched server-side.
            if (entry.dataset.source === 'voltra') patch.Source = 'voltra';
            p = fetch('/api/sets/' + sid, {
                method: 'PATCH',
                keepalive: _flushKeepalive,
                headers: writeHeaders(),
                body: JSON.stringify(patch),
            }).then(function(r) {
                // Without this a 500 resolves normally, the entry is marked
                // clean, and the UI reports "Saved" for an edit that was never
                // persisted and will never be retried.
                if (!r.ok) throw new Error('HTTP ' + r.status);
            });
        } else {
            entry.dataset.saving = 'true';
            p = fetch('/api/sets', {
                method: 'POST',
                headers: writeHeaders(),
                body: JSON.stringify(body),
            }).then(function(r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.json();
            }).then(function(out) {
                entry.dataset.setId = out.id;
            }).finally(function() {
                entry.dataset.saving = 'false';
            });
        }
        // A failed edit is marked on its own row, with a Retry that re-sends
        // it, so a later successful save elsewhere can't paper over it with
        // "All saved" while the server still holds the old numbers.
        var settled = function() {
            if (entry._saveGen === gen) entry._saveInFlight = false;
            if (sid && _patchInFlight[sid] && !--_patchInFlight[sid]) delete _patchInFlight[sid];
        };
        p.then(settled, settled);
        // The row on screen for this set now: the one the save started from,
        // or (after a redraw of the same day) the row that replaced it.
        var onScreen = function() {
            if (entry.isConnected) return entry;
            var shown = (document.getElementById('formDate') || {}).value || '';
            var r = sid && shown === saveDay ? rowBySetId(sid) : null;
            // Only when the redrawn row isn't carrying a newer edit of its own.
            return r && !r._saveGen ? r : null;
        };
        promises.push(p.then(function() {
            if (entry._saveGen !== gen) return;
            entry.dataset.dirty = 'false';
            var cur0 = onScreen();
            if (cur0 && cur0 !== entry) { cur0.dataset.dirty = 'false'; if (cur0.classList.contains('entry-save-failed')) clearEntryFailed(cur0); }
            if (sid) {
                dropFailedEdit(saveDay, sid);
                // The page's copy of the day follows, so a redraw shows the
                // saved numbers (offline too).
                var cached = (window._allSets || []).find(function(x) { return String(x.ID) === String(sid); });
                if (cached) {
                    cached.Weight = body.Weight; cached.Reps = body.Reps;
                    if (body.AddedWeight !== undefined) cached.AddedWeight = body.AddedWeight;
                    // The note and source too: a later redraw (or a retry
                    // sent from it) mustn't put back an older note.
                    if (body.Note !== undefined) cached.Note = body.Note;
                    if (body.Source) cached.Source = body.Source;
                }
            }
            if (entry.classList.contains('entry-save-failed')) clearEntryFailed(entry);
        }, function(err) {
            if (entry._saveGen !== gen) return;
            if (sid) keepFailedEdit(saveDay, sid, entry, err);
            var cur1 = onScreen() || entry;
            markEntryFailed(cur1, function() {
                cur1.dataset.dirty = 'true';
                saveWorkoutPerSet();
            }, err, sid ? 'Change not saved. ' + saveFailureWhy(err) : null);
            // Sent on the way off the day: that day says it has an unsaved set.
            if (!cur1.isConnected && saveDay) {
                var lu = getLeftUnsaved();
                // Counted from the day's kept failures, not added up per send.
                var same = lu && lu.day === saveDay, store = readFailedEdits(saveDay);
                var nFailed = Object.keys(store).filter(function(k) { return store[k].msg; }).length;
                setLeftUnsaved({ day: saveDay, sets: same ? (lu.sets != null ? lu.sets : lu.n || 0) : 0, changes: Math.max(1, nFailed) });
                syncLeftUnsaved((document.getElementById('formDate') || {}).value || '');
            }
            throw err;
        }));
    });
    if (promises.length === 0) { settleSaveStatus(); return Promise.resolve(); }
    if (!opts.skipFailed) saveStatus('saving', 'Saving…');
    var sameDay = function() { return ((document.getElementById('formDate') || {}).value || '') === saveDay; };
    return Promise.all(promises)
        .then(function() { if (sameDay()) saveStatus('saved', 'Saved'); else settleSaveStatus(); })
        .catch(function(err) { if (sameDay()) saveStatus('error', 'Not saved', err, true); else settleSaveStatus(); });
}

function scheduleAutosave() {
    clearTimeout(_saveTimer);
    // Say so from the first change, not 600 ms later when the request starts,
    // so the header never claims "All saved" over a pending edit.
    saveStatus('saving', 'Saving…');
    _saveTimer = setTimeout(saveWorkout, 600);
}

function markDirty(entry) {
    if (entry) entry.dataset.dirty = 'true';
}

// While a logged set's number is being changed, the header doesn't claim
// "All saved" for it: it says the change is pending until it's saved.
document.addEventListener('input', function(e) {
    var row = e.target && e.target.closest && e.target.closest('#todayEx .workout-entry:not(.entry-uncommitted)');
    if (!row || !/^(weight|reps|added_weight)$/.test(e.target.name || '')) return;
    var s = document.getElementById('saveStatus');
    if (s && /idle|saved/.test(s.className)) { s.className = 'save-status'; s.textContent = 'Unsaved change'; }
});

// markTouched records that the user has entered or edited a value on this row
// (or otherwise signalled intent to log it). It is the signal the safety nets
// key on: a touched-but-unconfirmed prefill row is flush-committed on
// Mark complete (the dialog lists them first); a pristine, never-touched prefill row is
// NEVER auto-committed. Keeping these distinct is the whole point of the fix —
// it's what stops scaffolded placeholders becoming phantom logged sets.
function markTouched(entry) {
    if (entry) entry.dataset.touched = 'true';
    // Mirror the edited value so an un-confirmed prefill's typed weight/reps/note
    // survives a reload too (see persistUncommittedPrefills). Only for a prefill
    // row with no server id — committed rows persist through the API already.
    if (window._autoLog && entry && entry.dataset.prefill === 'true' && !entry.dataset.setId) {
        persistUncommittedPrefills();
    }
}

// onEntryEdited handles a committed edit (a blur/change, a cleared note, a
// dictated note). It always marks the row touched. It persists immediately only
// for rows that already live server-side (a committed set or a CV/Voltra
// pending row carrying a server id) or in legacy bulk mode, where the whole-day
// /set/ save rewrites the day from the DOM. An uncommitted PREFILL row in
// autolog mode stays client-only until the user taps ✓ or a safety net
// flush-commits it — editing it must not silently persist a placeholder.
function onEntryEdited(entry) {
    markTouched(entry);
    updateLastTrend(entry);
    if (entry.dataset.setId || !window._autoLog) {
        markDirty(entry);
        scheduleAutosave();
    }
}

// Return the weight/reps from the setPosition-th (1-indexed) occurrence of
// `name` on the most recent past date it was performed before `currentDate`.
// Falls back to the last occurrence on that date if setPosition exceeds the count.
function getAutoFillData(name, setPosition, currentDate) {
    var sets = window._allSets;
    if (!sets || sets.length === 0) return null;

    // Collect past dates that have this exercise, grouping sets per date in order.
    var byDate = {};
    for (var i = 0; i < sets.length; i++) {
        var s = sets[i];
        if (s.Name !== name) continue;
        if (s.Date >= currentDate) continue; // only strictly past dates
        if (!byDate[s.Date]) byDate[s.Date] = [];
        byDate[s.Date].push(s);
    }

    var dates = Object.keys(byDate).sort();
    if (dates.length === 0) return null;

    var lastDate = dates[dates.length - 1];
    var daySets  = byDate[lastDate];

    // Use the k-th set (clamp to last if not enough sets that day)
    var idx = Math.min(setPosition - 1, daySets.length - 1);
    return daySets[idx];
}

// priorSetAt returns {set, date} for the same set number (1-indexed) of the
// most recent earlier date this exercise was done, or null when that session
// had fewer sets. Unlike getAutoFillData it never clamps to the last set: the
// "Last" hint must not show set 3's numbers on a fourth set. Only dates inside
// the loaded window (window._allSets) are seen.
function priorSetAt(name, setPosition, currentDate) {
    var sets = window._allSets;
    if (!sets || !currentDate) return null;
    var lastDate = '', daySets = [];
    for (var i = 0; i < sets.length; i++) {
        var s = sets[i];
        if (s.Name !== name || s.Pending || s.Date >= currentDate) continue;
        if (s.Date > lastDate) { lastDate = s.Date; daySets = []; }
        if (s.Date === lastDate) daySets.push(s);
    }
    if (!lastDate) return null;
    // _allSets is in id order; a day's display order is its position.
    daySets.sort(function(a, b) { return (a.Position || 0) - (b.Position || 0) || a.ID - b.ID; });
    var set = daySets[setPosition - 1];
    return set ? { set: set, date: lastDate } : null;
}

// lastSetLabel formats a set as "135×12"; a bodyweight set reads "BW×10" or
// "BW+25×8" (its Weight is the body-weight snapshot, not the load chosen).
function lastSetLabel(s) {
    var reps = Number(s.Reps) || 0;
    if (s.AddedWeight !== undefined && s.AddedWeight !== null) {
        var add = Number(s.AddedWeight) || 0;
        return 'BW' + (add ? '+' + add : '') + '×' + reps;
    }
    return Number(s.Weight) + '×' + reps;
}

// renderLastSet shows, on a set row, the same set from the exercise's previous
// session ("LAST 135×12"), or removes the hint when there is none. It lives in
// .entry-meta beside the coach's target: between the fields and the actions on
// wide screens, on the caption line under the row on a phone.
function renderLastSet(entry, name, ordinal) {
    var meta = entry.querySelector('.entry-meta');
    if (!meta) return;
    var el = meta.querySelector('.entry-last');
    var prior = priorSetAt(name, ordinal, today);
    if (!prior) { if (el) el.remove(); return; }
    if (!el) {
        el = document.createElement('span');
        el.className = 'entry-last';
        meta.appendChild(el);
    }
    var label = lastSetLabel(prior.set);
    var when = parseDateStr(prior.date).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    el._prior = prior.set;
    el.title = 'Set ' + ordinal + ' last time (' + when + '): ' + label;
    el.innerHTML = '<span class="entry-last-k" aria-hidden="true">Last</span> <span class="entry-last-v">' +
        '<span class="entry-last-arrow" aria-hidden="true"></span>' + escapeHtml(label) + '</span>' +
        '<span class="visually-hidden"> (set ' + ordinal + ' last time, ' + escapeHtml(when) + '<span class="entry-last-said"></span>)</span>';
    updateLastTrend(entry);
}

// updateLastTrend colours a row's "Last" hint for how the logged set compares
// (lastSetTrend). Runs when the hint is drawn, when a row is logged, and when
// a logged row is edited, none of which always redraws the badges.
function updateLastTrend(entry) {
    var el = entry.querySelector('.entry-last');
    if (!el || !el._prior) return;
    var dir = lastSetTrend(entry, el._prior);
    var plan = !!planTargetOf(entry);
    el.classList.toggle('is-up', dir === 'up' || dir === 'met');
    el.classList.toggle('is-down', dir === 'down');
    el.querySelector('.entry-last-arrow').textContent = dir === 'up' ? '▲ ' : dir === 'down' ? '▼ ' : dir === 'met' ? '✓ ' : '';
    el.querySelector('.entry-last-said').textContent = dir === 'up' ? (plan ? ', plan met and beaten' : ', beaten')
        : dir === 'down' ? (plan ? ', below plan' : ', not matched') : dir === 'met' ? ', plan met' : '';
}

// lastSetTrend compares a logged row with the same set last session by
// estimated 1RM (Epley, as on Stats), so trading weight for reps is judged
// fairly: 'up', 'down', or '' when equal, not yet logged, or bodyweight.
// A row with a plan target is judged against the plan first: below it is
// 'down'; meeting it is 'up' if it also beat last time, else 'met' (so a
// planned back-off isn't shown as a failure).
function lastSetTrend(entry, prev) {
    if (entry.classList.contains('entry-uncommitted') || entry.dataset.bodyweight === 'true') return '';
    var w = entry.querySelector('input[name="weight"]'), r = entry.querySelector('input[name="reps"]');
    var wv = Number(w && w.value), rv = Number(r && r.value);
    var plan = planTargetOf(entry);
    if (plan && (plan.w || plan.r)) {
        if ((plan.w && wv < plan.w) || (plan.r && rv < plan.r)) return 'down';
    }
    var e1 = function (wt, rp) { wt = Number(wt); rp = Number(rp); return wt > 0 && rp > 0 ? wt * (1 + rp / 30) : 0; };
    var now = e1(wv, rv), then = prev.AddedWeight != null ? 0 : e1(prev.Weight, prev.Reps);
    var dir = now && then ? (now > then + 0.01 ? 'up' : now < then - 0.01 ? 'down' : '') : '';
    if (plan && (plan.w || plan.r)) return dir === 'up' ? 'up' : 'met';
    return dir;
}

// planTargetOf is a row's plan target as {w, r} (r the bottom of the rep
// range), or null: from the target line a planned row carries ("Target 135 lb
// · 8–10 reps · RIR 2"), or, for a logged row redrawn from the server on
// today's page, from the day's planned session.
function planTargetOf(entry) {
    var t = entry.dataset.target || '';
    if (t) {
        var mw = /Target ([\d.]+) lb/.exec(t), mr = /(\d+)(?:–\d+)? reps/.exec(t);
        return { w: mw ? Number(mw[1]) : 0, r: mr ? Number(mr[1]) : 0 };
    }
    var q = window._queue;
    if (!q || today !== localDateStr(new Date())) return null;
    var s = (typeof queueSessionById === 'function' && queueSessionById(window._activeSessionID)) || q.Current;
    var name = (entry.querySelector('input[name="name"]') || {}).value;
    var it = ((s && s.Items) || []).find(function(i) { return i.ExerciseName === name; });
    if (!it || !(Number(it.TargetWeight) > 0 || it.TargetRepsLow > 0)) return null;
    return { w: Number(it.TargetWeight) || 0, r: it.TargetRepsLow || 0 };
}

// exerciseByName returns the exercise metadata object (from window._allExs)
// for a name, or null. Used to read the Bodyweight flag when building a row.
function exerciseByName(name) {
    var exs = window._allExs || [];
    for (var i = 0; i < exs.length; i++) {
        if (exs[i].Name === name) return exs[i];
    }
    return null;
}

// bodyWeightOnOrBefore returns the most recent body-weight reading on or
// before dateStr (YYYY-MM-DD), or null. window._allWeight is oldest-first.
function bodyWeightOnOrBefore(dateStr) {
    var ws = window._allWeight || [];
    var best = null;
    for (var i = 0; i < ws.length; i++) {
        if (ws[i].Date <= dateStr) best = ws[i];
        else break;
    }
    return best ? best.Weight : null;
}

// Count how many entries for `name` already exist in #todayEx.
function countExistingEntries(name) {
    var inputs = document.querySelectorAll('#todayEx input[data-exname]');
    var count  = 0;
    for (var i = 0; i < inputs.length; i++) {
        if (inputs[i].getAttribute('data-exname') === name) count++;
    }
    return count;
}

// addExercise — builds one workout entry row.
// fromPicker: when true, auto-fill logic is applied (if enabled).
// note: existing note text for this set (used when reloading saved data).
// meta:  optional {id, source, pending, confidence} — set when loading a
//        saved entry or when an SSE add event delivers a CV detection.
function addExercise(name, weight, reps, color, fromPicker, note, meta) {
    id++;
    meta = meta || {};
    var container = document.getElementById("todayEx");
    var entry = document.createElement('div');
    entry.className = 'workout-entry';
    entry.id = 'entry-' + id;
    if (meta.id)         entry.dataset.setId = meta.id;
    if (meta.source)     entry.dataset.source = meta.source;
    if (meta.pending)    entry.dataset.pending = 'true';
    if (meta.confidence !== undefined) entry.dataset.confidence = meta.confidence;

    var safeColor = color || '#6c757d';
    // Stored on the entry so refreshSetBadges() can read it when wrapping
    // contiguous same-name entries in a .workout-entry-group (the group
    // owns the visible color stripe — no per-entry strip element).
    entry.dataset.exerciseColor = safeColor;

    // Determine which set number this will be (1-indexed).
    var setNum = countExistingEntries(name) + 1;

    // Look up the matching set from the last past date this exercise was done.
    // Used both for auto-fill (weight/reps) and for showing the previous note.
    var prior = today ? getAutoFillData(name, setNum, today) : null;

    // meta.keepWeight / meta.keepReps: a plan or routine prescribed this value,
    // so auto-fill must not replace it with last time's.
    if (fromPicker && window._autoFill && prior) {
        if (!meta.keepWeight) weight = prior.Weight;
        if (!meta.keepReps)   reps   = prior.Reps;
    }

    // Bodyweight handling (Feature 6). An exercise flagged bodyweight logs the
    // athlete's body weight as the base load (Weight), with an optional
    // added-weight field. A saved row is a bodyweight set when it carries an
    // AddedWeight value (nil for ordinary weighted sets).
    var exMeta        = exerciseByName(name);
    var addedProvided = meta.addedWeight !== undefined && meta.addedWeight !== null;
    var isBodyweight  = addedProvided || !!(exMeta && exMeta.Bodyweight);
    var addedVal      = '';
    if (isBodyweight) {
        if (addedProvided) {
            addedVal = String(meta.addedWeight);
        } else if (prior && prior.AddedWeight !== undefined && prior.AddedWeight !== null) {
            addedVal = String(prior.AddedWeight);
        } else {
            addedVal = '0';
        }
        // From the picker, seed the base with the most recent body weight
        // rather than a stale prior snapshot.
        if (fromPicker) {
            var bw = bodyWeightOnOrBefore(today || todayStr());
            if (bw !== null && bw !== undefined) weight = bw;
        }
    }

    // Escaped: these can come from another row's field (Add set) or the
    // prefill store, and the row is built with innerHTML.
    var safeWeight = escapeHtml((weight !== undefined && weight !== '' && weight !== '0') ? String(weight) : '');
    var safeReps   = escapeHtml((reps   !== undefined && reps   !== '' && reps   !== '0') ? String(reps)   : '');
    var safeNote   = note || '';
    var priorNote  = (prior && prior.Note) ? prior.Note : '';
    // Exercise names are unrestricted free text and this row is built with
    // innerHTML, so an unescaped name is script. Names reach here both from
    // the exercise list and from sidecar-written sets arriving over SSE, so an
    // injected one would execute on every render of the workout page.
    var safeName   = escapeHtml(name);

    var setBadge = '<span class="set-badge"><span class="set-badge-word">Set </span>' + setNum + '</span>';

    // Note dictation runs off the microphone through PUMP's own /api/stt →
    // self-hosted whisper, not the browser's cloud speech API. Support is
    // just mic capture + Web Audio, which every current browser has.
    var micSupported = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia &&
        (window.AudioContext || window.webkitAudioContext));
    var micBtn = micSupported
        ? `<button type="button" class="entry-mic-btn" title="Dictate note" aria-label="Dictate note">
               <i class="bi bi-mic"></i>
           </button>
           <span class="entry-mic-status" aria-live="polite"></span>`
        : '';

    var priorNoteIndicator = priorNote
        ? `<button type="button" class="entry-prior-note-btn" title="Show note from last time" aria-label="Show note from last time">
               <i class="bi bi-sticky"></i>
           </button>`
        : '';

    var sourceBadge = meta.source === 'cv'
        ? `<i class="bi bi-camera-video entry-source-badge" title="Detected by CV" role="img" aria-label="Detected by camera"></i>`
        : '';

    // A manual row that hasn't been written yet is an UNCOMMITTED PREFILL: it
    // shows the prior/prescribed reps/weight as a non-persisted hint and is
    // written to the DB only when the user taps ✓ (or a safety net flush-commits
    // it after they've touched it). This is autolog-mode behaviour only — bulk
    // mode persists the whole day from the DOM, so there is no per-set ✓ there.
    //
    // Carve-outs that must keep persisting immediately (no prefill gating):
    //  - meta.id  — a row already on the server (reload, CV/Voltra over SSE).
    //  - meta.pending — a CV/Voltra detection; it has its own ✓/✗ model below.
    //
    // Voltra-flagged scaffold rows are NOT carved out any more: a Voltra set the
    // athlete never performs must not linger as a phantom placeholder either. It
    // stays an uncommitted prefill and is written on its first real Voltra action
    // — arm (row tap) or LOAD — which is where voltra.js creates the row just
    // before arming the motor. Arming the motor still needs a server set id; that
    // id is now minted at first intent instead of at scaffold time. See
    // voltraEnsurePersisted in voltra.js.
    var isUncommitted = !!window._autoLog && !meta.id && !meta.pending;
    if (isUncommitted) {
        entry.dataset.prefill = 'true';
        entry.classList.add('entry-uncommitted');
    }

    var confirmBtnHtml =
        `<button type="button" class="entry-confirm-btn" title="Confirm set" aria-label="Confirm set">
               <i class="bi bi-check-lg"></i>
           </button>`;
    var rejectBtnHtml =
        `<button type="button" class="entry-reject-btn" title="Reject — delete this set" aria-label="Reject and delete this set">
               <i class="bi bi-x-lg"></i>
           </button>`;
    var delBtnHtml =
        `<button type="button" class="entry-del-btn" title="Remove set" aria-label="Remove set">
               <i class="bi bi-x-lg"></i>
           </button>`;

    // ✓ sits at the row's trailing edge; the destructive × has its own slot
    // at the start of the row's second line (.entry-remove), well away from it,
    // so a hurried tap on one can't land on the other.
    //  - CV/Voltra detection: ✓ commits (clears pending), × rejects (deletes).
    //  - Manual prefill: ✓ writes the set, × drops the un-persisted row.
    //  - Saved set: × removes it (undoable).
    var removeButton = meta.pending ? rejectBtnHtml : delBtnHtml;
    var actionButtons = (meta.pending || isUncommitted) ? confirmBtnHtml : '';

    var pendingBanner;
    if (meta.pending) {
        pendingBanner = `<div class="entry-pending-banner">
               Pending: ${typeof meta.confidence === 'number' ? Math.round(meta.confidence * 100) + '% confidence' : 'low confidence'}. Edit values then confirm.
           </div>`;
    } else {
        pendingBanner = '';
    }

    // Bodyweight rows label the base field "BW" and add a "+ lb" added-weight
    // field; ordinary rows carry an empty hidden added_weight so the bulk-save
    // form's parallel arrays stay aligned (every row emits exactly one).
    var weightLabel = isBodyweight ? 'BW' : 'lb';

    // The coach's prescription for this set ("Target 8–10 · RIR 2"), shown on
    // the row it applies to. How to log a suggested row is explained once,
    // above the log (#prefillHint), not repeated on every row.
    var target = meta.target || '';
    // A prescribed weight that differs from last time's gets last time's as
    // context ("last 10 lb"), never as the value.
    if (target && meta.keepWeight && prior && String(Number(prior.Weight)) !== String(Number(weight))) {
        target += ' · last ' + Number(prior.Weight) + ' lb';
    }
    if (target) entry.dataset.target = target;
    var targetHtml = target
        ? `<span class="entry-target">${escapeHtml(target).replace(/\bRIR\b/, '<abbr title="reps in reserve">RIR</abbr>')}</span>`
        : '';
    var addedField = isBodyweight
        ? `<label class="entry-field">
               <span class="entry-label">+ lb</span>
               <input type="number" inputmode="decimal" class="form-control entry-num entry-added" name="added_weight"
                   value="${escapeHtml(addedVal)}" min="0" step="any" placeholder="0"
                   aria-label="${safeName} set ${setNum} added weight, pounds">
           </label>`
        : `<input type="hidden" name="added_weight" value="">`;
    entry.dataset.bodyweight = isBodyweight ? 'true' : 'false';

    // Markup in visual (and so tab) order: ×, set number, the fields, the
    // target, then the actions with ✓ last. The header is display:contents
    // inside an exercise card, so these are one flex row; on a phone CSS
    // only drops the target caption (nothing focusable) to a second line.
    entry.innerHTML = `
        <div class="entry-main">
            <div class="entry-body">
                <div class="entry-header">
                    <input type="hidden" name="name" value="${safeName}" data-exname="${safeName}">
                    ${sourceBadge}
                    <span class="entry-name" title="${safeName}">${safeName}</span>
                    <div class="entry-remove">${removeButton}</div>
                    ${setBadge}
                    <div class="entry-controls">
                        <label class="entry-field">
                            <span class="entry-label">${weightLabel}</span>
                            <input type="number" inputmode="decimal" class="form-control entry-num" name="weight"
                                value="${safeWeight}" min="0" step="any" placeholder="${weightLabel}"
                                aria-label="${safeName} set ${setNum} ${isBodyweight ? 'body weight' : 'weight'}, pounds">
                        </label>
                        ${addedField}
                        <label class="entry-field">
                            <span class="entry-label">reps</span>
                            <input type="number" inputmode="numeric" class="form-control entry-num" name="reps"
                                value="${safeReps}" min="0" placeholder="reps"
                                aria-label="${safeName} set ${setNum} reps">
                        </label>
                        <input type="hidden" name="workout_color" value="${escapeHtml(safeColor)}">
                        <input type="hidden" class="entry-note-input" name="note" value="">
                    </div>
                    <span class="entry-break" aria-hidden="true"></span>
                    <span class="entry-meta">${targetHtml}</span>
                    <div class="entry-actions">
                        ${priorNoteIndicator}
                        ${micBtn}
                        ${actionButtons}
                    </div>
                </div>
                ${pendingBanner}
            </div>
        </div>
        <div class="entry-prior-note" style="display:none;"></div>
        <div class="entry-note-row" style="display:none;">
            <i class="bi bi-mic-fill entry-note-icon"></i>
            <span class="entry-note-text"></span>
            <button type="button" class="entry-note-clear" title="Clear note" aria-label="Clear note">
                <i class="bi bi-x"></i>
            </button>
        </div>
    `;

    // Set initial note value/visibility
    var noteInput = entry.querySelector('.entry-note-input');
    noteInput.value = safeNote;
    if (safeNote) renderNote(entry, safeNote);

    // Prior-note expand/collapse
    if (priorNote) {
        var priorPanel = entry.querySelector('.entry-prior-note');
        priorPanel.textContent = priorNote;
        var priorBtn = entry.querySelector('.entry-prior-note-btn');
        priorBtn.setAttribute('aria-expanded', 'false');
        priorBtn.addEventListener('click', function() {
            var open = priorPanel.style.display === 'none';
            priorPanel.style.display = open ? '' : 'none';
            priorBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
    }

    // Wire up weight/reps/added inputs. The first keystroke marks the row
    // touched (so a safety net can flush-commit an un-confirmed prefill the user
    // started filling in) but does NOT persist. A committed change (blur) runs
    // onEntryEdited, which persists only for server-backed or bulk-mode rows.
    entry.querySelectorAll('.entry-num').forEach(function(inp) {
        inp.addEventListener('input', function() { markTouched(entry); });
        // Enter in a suggested set's number logs it, as ✓ would: the keyboard
        // path from typing the reps to the next set.
        inp.addEventListener('keydown', function(e) {
            if (e.key !== 'Enter' || !entry.querySelector('.entry-confirm-btn')) return;
            e.preventDefault();
            markTouched(entry);
            entry._viaEnter = true; // keep typing: next set's weight gets focus
            confirmEntry(entry);
        });
        inp.addEventListener('change', function() { onEntryEdited(entry); });
    });

    // Mic dictation
    if (micSupported) {
        var micButton = entry.querySelector('.entry-mic-btn');
        micButton.addEventListener('click', function() {
            toggleDictation(entry, micButton);
        });
    }

    // Clear note
    entry.querySelector('.entry-note-clear').addEventListener('click', function() {
        noteInput.value = '';
        renderNote(entry, '');
        onEntryEdited(entry);
    });

    // Delete entry — locally always; in per-set mode, and if the row has a
    // server id, also send DELETE to the API so it actually goes away. In bulk
    // mode the following /set/ save rewrites the day, which does the deleting.
    var delBtn = entry.querySelector('.entry-del-btn');
    if (delBtn) {
        // A mis-tap on a sweaty phone must be recoverable, so a delete is
        // undoable for a few seconds instead of guarded by a blocking
        // confirm() (see removeEntryWithUndo).
        delBtn.addEventListener('click', function() {
            removeEntryWithUndo(entry);
        });
    }

    // Pending: confirm and reject buttons.
    var confirmBtn = entry.querySelector('.entry-confirm-btn');
    if (confirmBtn) {
        confirmBtn.addEventListener('click', function() {
            confirmEntry(entry);
        });
    }
    var rejectBtn = entry.querySelector('.entry-reject-btn');
    if (rejectBtn) {
        // Rejecting a camera/trainer detection is a delete like any other, so
        // it gets the same undo window and focus hand-off as Remove.
        rejectBtn.addEventListener('click', function() {
            removeEntryWithUndo(entry, 'Detection rejected');
        });
    }

    // Keep sets of the same exercise contiguous: insert this row immediately
    // after the last existing row for the same name, rather than always at the
    // bottom. Appending to the bottom is what interleaves a day — add Bench,
    // Incline, then a 2nd Bench from the picker and the 2nd Bench lands below
    // Incline. Grouped insertion keeps the live log (and, via the whole-day
    // rewrite save, the persisted position) in the same order setFormContent
    // renders in. Falls back to append for a new exercise or an empty log,
    // which preserves first-appearance order. refreshSetBadges() below re-wraps
    // from document order, so inserting into a group wrapper is fine.
    var anchor = null;
    var existingNames = container.querySelectorAll('.workout-entry input[data-exname]');
    for (var ei = 0; ei < existingNames.length; ei++) {
        if (existingNames[ei].getAttribute('data-exname') === safeName) {
            anchor = existingNames[ei].closest('.workout-entry');
        }
    }
    if (anchor) {
        anchor.parentNode.insertBefore(entry, anchor.nextSibling);
    } else {
        container.appendChild(entry);
    }
    // Voltra sets get their per-set LOAD control and row-click arming. No-op
    // for every other exercise.
    if (typeof voltraDecorate === 'function') {
        voltraDecorate(entry);
        if (typeof voltraChip === 'function') voltraChip(entry);
        voltraBindRowClick(entry);
    }
    refreshSetBadges();
    updateEmptyState();
    refreshWeekStreak();
    // Mark new (no server id yet) entries dirty so the next autosave POSTs them.
    //
    // Only schedule a save for genuinely new rows. Rendering a day calls this
    // once per existing set, and an unconditional autosave meant simply
    // *looking* at a day rewrote it: in bulk mode that is DELETE-the-day plus
    // re-INSERT from the DOM, so any set the browser had not seen — one added
    // from the wall kiosk or another tab since page load — was destroyed by a
    // save the user never asked for. A row that arrived with a server id is
    // already persisted and has nothing to write back.
    if (!meta.id) {
        if (isUncommitted) {
            // Uncommitted PREFILL hint (autolog mode): the row shows the
            // prior/prescribed values but is written NOTHING until the user taps
            // ✓ (or a safety net flush-commits it after they've touched it).
            // This is the fix — scaffolded placeholders no longer persist in
            // prescribed-plan order before a single lift happens, and an
            // un-overwritten placeholder can't survive as a fabricated set.
            // Deliberately no markDirty / scheduleAutosave here.
        } else {
            // Legacy bulk mode only. Autolog prefill rows — Voltra included —
            // take the branch above and stay unwritten until the user acts on
            // them, so the only rows left here are bulk-mode ones: mark dirty so
            // the whole-day /set/ autosave persists the day from the DOM.
            markDirty(entry);
            scheduleAutosave();
        }
    }

    // Keep the reload-survival mirror in sync: a user-initiated prefill row
    // (picker tap, or a routine/plan scaffold) must be recoverable if the page
    // reloads before it is confirmed. Only fromPicker adds mirror here — the
    // render and restore passes (fromPicker=false) deliberately leave the store
    // alone so they can't clobber it before restoreUncommittedPrefills runs.
    if (fromPicker && isUncommitted) persistUncommittedPrefills();

    return entry;
}

// pickExercise adds an exercise from the list and says so where the tap was:
// the new row is in the log (often off screen on a phone, above the list),
// so the list item shows "Added" for a moment and the add is announced.
function pickExercise(btn, name, weight, reps, color) {
    var entry = addExercise(name, weight, reps, color, true);
    if (!entry) return entry;
    var grp = entry.closest('.workout-entry-group');
    var n = grp ? grp.querySelectorAll('.workout-entry').length : 1;
    var msg = 'Added ' + name + (n > 1 ? ', set ' + n : '') + ' to the log.';
    var live = document.getElementById('reorderStatus');
    if (live) { live.textContent = ''; requestAnimationFrame(function() { live.textContent = msg; }); }
    var item = btn && btn.closest('.exercise-item');
    if (item) {
        var tag = item.querySelector('.ex-added');
        if (!tag) {
            tag = document.createElement('span');
            tag.className = 'ex-added';
            tag.setAttribute('aria-hidden', 'true');
            var nameBtn = item.querySelector('.ex-name-btn');
            if (nameBtn) nameBtn.after(tag); else item.appendChild(tag);
        }
        tag.innerHTML = '<i class="bi bi-check2" aria-hidden="true"></i><span class="ex-added-txt">' + (n > 1 ? 'Set ' + n + ' added' : 'Added') + '</span>';
        clearTimeout(tag._t);
        tag._t = setTimeout(function() { tag.remove(); }, 2500);
    }
    return entry;
}

// removeEntryWithUndo takes a row out of the log at once and offers Undo in a
// toast. The irreversible part waits for the toast to lapse:
//  - an autolog row already on the server is DELETEd only then (and on
//    pagehide, with keepalive, so leaving the page still commits it);
//  - a bulk-mode row is removed and the day re-saved straight away, as before,
//    and Undo puts it back and re-saves (bulk rewrites the whole day);
//  - an unsaved prefill row just leaves the reload mirror, and Undo restores it.
// The row is detached rather than hidden, so set numbering, grouping and the
// bulk form all see the log without it.
var _pendingDelete = null;
var UNDO_MS = 6000;

var _lastDeleteAt = 0;
function removeEntryWithUndo(entry, toastText) {
    // A second × within 0.7 s is the same tap bouncing onto the row that
    // slid up under the finger, not a decision to delete that set too.
    if (Date.now() - _lastDeleteAt < 700) return;
    _lastDeleteAt = Date.now();
    // Keyboard deletes move focus to Undo (and hold its timer while it has
    // focus); a tap shouldn't freeze the toast, so touch focus goes to the
    // neighbouring row and the toast times out as usual.
    var viaKeyboard = !!(document.activeElement && entry.contains(document.activeElement) &&
                         document.activeElement.matches(':focus-visible'));
    var all = Array.prototype.slice.call(document.querySelectorAll('#todayEx .workout-entry'));
    var idx = all.indexOf(entry);
    var prev = all[idx - 1] || null;
    // Where keyboard focus lands once the toast goes: the neighbouring row.
    var neighbour = all[idx + 1] || prev;
    var deferApi = !!(window._autoLog && entry.dataset.setId);
    // A removed set no longer needs "tap Load" (whether or not the delete
    // goes through).
    if (entry.dataset.setId && typeof _voltraNotLoaded === 'object' && _voltraNotLoaded[entry.dataset.setId]) {
        delete _voltraNotLoaded[entry.dataset.setId];
        var vn = entry.querySelector('.voltra-note');
        if (vn) vn.remove();
    }
    entry.remove();
    afterEntriesChanged();
    if (!deferApi && !window._autoLog) scheduleAutosave();
    // Deletes made while the toast is still up join the same Undo, so two
    // separate deletes in a row come back with one Undo. (A bounce within
    // 0.7 s of the first is ignored above, so a double-tap removes one set.)
    var item = { entry: entry, prev: prev, deferApi: deferApi,
                 date: (document.getElementById('formDate') || {}).value || '' };
    // Its ✓ is still saving: the reply mustn't log a set that was removed.
    if (!entry.dataset.setId && entry.dataset.saving === 'true' && entry.dataset.pid) {
        _removedCreates[entry.dataset.pid] = item;
        var rmc = readRemovedCreates();
        rmc[entry.dataset.pid] = { day: item.date, name: (entry.querySelector('input[name="name"]') || {}).value || '',
            weight: (entry.querySelector('input[name="weight"]') || {}).value || '', reps: (entry.querySelector('input[name="reps"]') || {}).value || '',
            baseMax: entry.dataset.baseMax || '0' };
        writeRemovedCreates(rmc);
    }
    var p = _pendingDelete;
    if (p) {
        clearTimeout(p.timer);
        p.items.push(item);
        p.neighbour = neighbour;
        p.remaining = UNDO_MS;
        p.started = Date.now();
        p.timer = setTimeout(commitPendingDelete, UNDO_MS);
    } else {
        p = _pendingDelete = {
            items: [item], neighbour: neighbour,
            remaining: UNDO_MS, started: Date.now(),
            timer: setTimeout(commitPendingDelete, UNDO_MS),
        };
    }
    if (p.items.length > 1) {
        toastText = p.items.length + ' sets removed';
    } else if (!toastText) {
        // Name the set: "Hammer Curls set 2 removed", not just "Set removed".
        var nm = (entry.querySelector('.entry-name') || {}).textContent || '';
        var num = ((entry.querySelector('.set-badge') || {}).textContent || '').replace(/\D+/g, '');
        toastText = nm ? nm.trim() + (num ? ' set ' + num : '') + ' removed' : 'Set removed';
    }
    showUndoToast(toastText, undoPendingDelete);
    // The deleted row took focus with it; Undo is the natural next stop, and
    // focusing it pauses the countdown (pauseUndoTimer) so it can't expire
    // while a keyboard or screen-reader user is on it.
    var undoBtn = document.querySelector('#undoToast .undo-toast-btn');
    if (undoBtn && viaKeyboard) {
        undoBtn.focus();
        // focusin is not dispatched when the window itself lacks focus, so
        // pause directly rather than relying on the event.
        if (document.activeElement === undoBtn) pauseUndoTimer();
    } else if (!document.activeElement || document.activeElement === document.body) {
        // A tap: focus goes to the log's heading, not to the next row's ×,
        // which would light up red right under the finger.
        var head = document.getElementById('workoutLogTitle');
        if (head) { head.setAttribute('tabindex', '-1'); head.focus({ preventScroll: true }); }
    }
}

// The undo window pauses while the toast has hover or focus (WCAG 2.2.1) and
// resumes with whatever time was left.
function pauseUndoTimer() {
    var p = _pendingDelete;
    if (!p || !p.timer) return;
    clearTimeout(p.timer);
    p.timer = null;
    p.remaining = Math.max(1500, p.remaining - (Date.now() - p.started));
}
function resumeUndoTimer() {
    var p = _pendingDelete;
    if (!p || p.timer) return;
    var t = document.getElementById('undoToast');
    if (t && (t.matches(':hover') || t.contains(document.activeElement))) return;
    p.started = Date.now();
    p.timer = setTimeout(commitPendingDelete, p.remaining);
}

// focusAfterDelete moves focus off the closing toast to the deleted row's
// neighbour (or the log heading when the day is now empty), so focus never
// falls back to <body>.
function focusAfterDelete(p) {
    var t = document.getElementById('undoToast');
    if (!t || !t.contains(document.activeElement)) return;
    var n = p.neighbour && document.body.contains(p.neighbour) ? p.neighbour : null;
    var target = n && (n.querySelector('.entry-del-btn') || n.querySelector('.entry-reject-btn') ||
        n.querySelector('input[name="reps"]'));
    if (!target) target = document.getElementById('todayEx');
    if (target === document.getElementById('todayEx')) target.setAttribute('tabindex', '-1');
    target.focus();
}

function commitPendingDelete(keepalive) {
    var p = _pendingDelete;
    if (!p) return;
    _pendingDelete = null;
    clearTimeout(p.timer);
    focusAfterDelete(p);
    hideUndoToast();
    p.items.forEach(function(it) {
        if (!it.deferApi) return;
        // The trainer loaded on it is released too.
        if (typeof voltraUnloadRemoved === 'function') voltraUnloadRemoved(it.entry.dataset.setId);
        sendDelete(it, !!keepalive);
    });
}

// sendDelete removes a set on the server. If that fails the set is still
// there, so it comes back on the page, marked, with a Retry, rather than
// vanishing here and reappearing on the next reload.
// _failedDeletes is the one record of deletes that didn't reach the server,
// keyed by set id: {id, name, day, err}. Rows, the sticky bar, the banner and
// every Retry are drawn from it (syncFailedDeletes), so a failure survives
// day changes and redraws, two failures never overwrite each other, and a
// Retry always acts on whatever row is on screen for that set now.
var _failedDeletes = {};
var _syncingDeletes = false;
// Deletes / take-backs in flight, by set id: a Retry, an 'online' event and
// a reload retry can all fire for the same set, but it's sent once.
var _deletesInFlight = {};
// Kept in sessionStorage so a reload (or Mark complete, which reloads) can't
// forget a delete that never reached the server; the page retries them on load.
var FAILED_DELETES_KEY = 'pumpFailedDeletes';
function saveFailedDeletes() {
    try {
        var out = {};
        Object.keys(_failedDeletes).forEach(function(id) {
            var f = _failedDeletes[id];
            out[id] = { id: f.id, name: f.name, day: f.day, msg: f.err && f.err.message ? f.err.message : '', text: f.text || '', kind: f.kind || '', neutral: !!f.neutral, why: f.why || '', sugg: f.sugg || null };
        });
        if (Object.keys(out).length) sessionStorage.setItem(FAILED_DELETES_KEY, JSON.stringify(out));
        else sessionStorage.removeItem(FAILED_DELETES_KEY);
    } catch (_) {}
}
function loadFailedDeletes() {
    try {
        var raw = sessionStorage.getItem(FAILED_DELETES_KEY);
        var got = raw ? JSON.parse(raw) : {};
        Object.keys(got).forEach(function(id) {
            var f = got[id];
            _failedDeletes[id] = { id: f.id, name: f.name, day: f.day, err: f.msg ? new Error(f.msg) : null, text: f.text || '', kind: f.kind || '', neutral: !!f.neutral, why: f.why || '', sugg: f.sugg || null };
        });
    } catch (_) {}
}
// Back online: retry every pending delete and take-back (one handler for
// the page, so rows redrawn or reloaded since are covered too).
window.addEventListener('online', function() {
    // Failed edits on screen go again too.
    if (window._autoLog && document.querySelector('#todayEx .workout-entry.entry-save-failed[data-set-id]')) {
        var again = Array.prototype.filter.call(document.querySelectorAll('#todayEx .workout-entry.entry-save-failed[data-set-id]'),
            function(r) { return !r._saveInFlight; });
        again.forEach(function(r) { r.dataset.dirty = 'true'; });
        if (again.length) saveWorkoutPerSet();
    }
    Object.keys(_failedDeletes).forEach(function(id) {
        var f = _failedDeletes[id];
        var row = rowBySetId(id);
        if (f.kind === 'load' && row && typeof voltraRollback === 'function') {
            if (_deletesInFlight[id]) return;
            clearEntryFailed(row);
            if (typeof voltraClearFailed === 'function') voltraClearFailed(row);
            voltraRollback(row, f.why || 'Not loaded.', { neutral: f.neutral });
        } else {
            deleteSetById(id);
        }
    });
});

// On load: put back what the last page didn't finish, and try again.
function retryFailedDeletesOnLoad() {
    loadFailedDeletes();
    var ids = Object.keys(_failedDeletes);
    if (!ids.length) return;
    syncFailedDeletes();
    ids.forEach(function(id) { deleteSetById(id); });
}
function rowBySetId(id) {
    return document.querySelector('#todayEx .workout-entry[data-set-id="' + id + '"]');
}

function sendDelete(it, keepalive) {
    var sid = it.entry.dataset.setId;
    var here = (document.getElementById('formDate') || {}).value || '';
    if (keepalive) {
        // Sent as the page closes, with no one to see it fail: recorded
        // first, so the next load finishes it (a 404 there means it landed).
        _failedDeletes[String(sid)] = { id: String(sid), name: ((it.entry.querySelector('.entry-name') || {}).textContent || 'A set').trim(),
            day: it.date || here, err: null, text: '', kind: '', neutral: false, why: '', sugg: null };
        saveFailedDeletes();
        return fetch('/api/sets/' + sid, {method: 'DELETE', headers: writeHeaders(), keepalive: true});
    }
    return deleteSetById(sid, {
        name: ((it.entry.querySelector('.entry-name') || {}).textContent || 'A set').trim(),
        day: it.date || here,
        // Same render still on screen: put the original row back in place.
        restore: function() {
            whenLogIdle(function() {
                if (!rowBySetId(sid) && !document.body.contains(it.entry) &&
                    (it.date || here) === ((document.getElementById('formDate') || {}).value || '')) {
                    restoreDeletedEntry(it);
                    afterEntriesChanged();
                    syncFailedDeletes();
                }
            });
        },
    });
}

// deleteSetById sends DELETE for one set. Success removes it everywhere
// (memory, any on-screen row, the failure list); failure records it in
// _failedDeletes and redraws the failure state.
function deleteSetById(id, info) {
    id = String(id);
    // A set being deleted has no change left to save: its kept edit goes (and
    // its row stops being dirty), so it can't come back as "Change not saved"
    // over the delete's own state.
    var rowD = rowBySetId(id);
    if (rowD) { rowD.dataset.dirty = 'false'; if (rowD.classList.contains('entry-save-failed') && typeof clearEntryFailed === 'function') clearEntryFailed(rowD); }
    try {
        Object.keys(sessionStorage).filter(function(k) { return k.indexOf('pumpFailedEdits:') === 0; })
            .forEach(function(k) { dropFailedEdit(k.slice('pumpFailedEdits:'.length), id); });
    } catch (e) {}
    info = info || _failedDeletes[id] || {};
    if (_deletesInFlight[id]) return _deletesInFlight[id];
    var rowNow = rowBySetId(id);
    // Whether focus was in this set's row (e.g. on its Retry) when sent: the
    // row may be redrawn before the reply, and focus mustn't end on <body>.
    var focusWasIn = !!(rowNow && (rowNow.contains(document.activeElement) || document.activeElement === document.body));
    if (rowNow && info.kind === 'load') {
        rowNow.classList.add('voltra-taking-back');
        var eb = rowNow.querySelector('.entry-error-text');
        if (eb) eb.textContent = 'Taking it back…';
        if (typeof voltraPaint === 'function') voltraPaint(rowNow);
    }
    var p = fetch('/api/sets/' + id, {method: 'DELETE', headers: writeHeaders()})
        .then(function(r) { if (!r.ok && r.status !== 404) throw new Error('HTTP ' + r.status); })
        .then(function() {
            var was = _failedDeletes[id] || info;
            delete _failedDeletes[id];
            saveFailedDeletes();
            forgetSavedSet(id);
            // A Voltra set taken back goes back to being a suggestion, so the
            // plan doesn't lose a set: in place of its row when it's on
            // screen, or on its day (screen or store) when it isn't.
            var row = rowBySetId(id);
            var isLoad = was && was.kind === 'load' && was.sugg;
            if (isLoad && !row) restoreSuggestion(was.day, was.sugg);
            if (isLoad && row && window._autoLog && typeof addExercise === 'function') {
                var sg = was.sugg;
                var fresh = addExercise(sg.name, sg.weight, sg.reps, sg.color, true, undefined,
                    { target: sg.target || '', keepWeight: true, keepReps: true });
                if (fresh && row.parentNode) row.parentNode.insertBefore(fresh, row);
            }
            if (row) {
                // Focus moves to the neighbouring row before this one goes.
                var ae = document.activeElement;
                if (row.contains(ae) || (focusWasIn && (!ae || ae === document.body))) {
                    var all = Array.prototype.slice.call(document.querySelectorAll('#todayEx .workout-entry'));
                    var i = all.indexOf(row);
                    var nb = all[i + 1] || all[i - 1];
                    var to = nb && (nb.querySelector('.entry-del-btn') || nb.querySelector('input[name="reps"]'));
                    if (to) to.focus({ preventScroll: true });
                    var nbId = nb && nb.dataset.setId;
                }
                clearEntryFailed(row); row.remove(); afterEntriesChanged();
                // The rebuild may have replaced the neighbour's button: find it
                // again by set id, else the log heading, never <body>.
                if (document.activeElement === document.body && (focusWasIn || nbId)) {
                    var nb2 = nbId && rowBySetId(nbId);
                    var to2 = (nb2 && (nb2.querySelector('.entry-del-btn') || nb2.querySelector('input[name="reps"]'))) || document.getElementById('workoutLogTitle');
                    if (to2) { if (to2.id === 'workoutLogTitle') to2.setAttribute('tabindex', '-1'); to2.focus({ preventScroll: true }); }
                }
            }
            syncFailedDeletes();
        }, function(err) {
            // Keep what the record already knew (a cancelled take-back stays
            // neutral, with its reason) — a retry failing again mustn't turn
            // "Cancelled" into "Not loaded", or its success into a Load error.
            var prev = _failedDeletes[id] || {};
            _failedDeletes[id] = { id: id, name: info.name || prev.name || 'A set', day: info.day || prev.day || '', err: err,
                text: info.text || prev.text || '', kind: info.kind || prev.kind || '',
                neutral: info.neutral != null ? !!info.neutral : !!prev.neutral, why: info.why || prev.why || '',
                sugg: info.sugg || prev.sugg || null };
            saveFailedDeletes();
            if (info.restore) info.restore();
            syncFailedDeletes();
            // Checked after the row is back and the groups rebuilt: that
            // regroup can itself drop focus from a neighbouring row.
            var ae = document.activeElement;
            var row = rowBySetId(id);
            if (row && (!ae || ae === document.body || !document.contains(ae))) {
                var rb = row.querySelector('.entry-error-retry');
                if (rb) rb.focus({ preventScroll: true });
            }
        });
    _deletesInFlight[id] = p;
    var settle = function() {
        delete _deletesInFlight[id];
        var r = rowBySetId(id);
        if (r) {
            r.classList.remove('voltra-taking-back');
            if (typeof voltraPaint === 'function') voltraPaint(r);
            // Still failing: put the row's message back (it said "Taking it back…").
            var f = _failedDeletes[id];
            var eb = r.querySelector('.entry-error-text');
            if (f && eb && f.text) eb.textContent = f.text;
        }
    };
    p.then(settle, settle);
    return p;
}

// restoreSuggestion puts a suggested set back on `day`: on screen if that day
// is showing, and in the day's prefill store either way.
function restoreSuggestion(day, sg) {
    var here = (document.getElementById('formDate') || {}).value || '';
    // Suggestions only exist in per-set (autolog) mode; in bulk mode a new row
    // would be saved with the day, i.e. logged, so it's only stored.
    if (day === here && window._autoLog && typeof addExercise === 'function') {
        addExercise(sg.name, sg.weight, sg.reps, sg.color, true, undefined, { target: sg.target || '', keepWeight: true, keepReps: true });
        persistUncommittedPrefills();
        return;
    }
    var list = readStoredPrefills(day);
    list.push({ name: sg.name, weight: sg.weight, reps: sg.reps, color: sg.color || '', note: '', touched: false, target: sg.target || '', flushing: false });
    writeStoredPrefills(day, list);
}

// syncFailedDeletes draws _failedDeletes: rows of the day on screen are
// marked "Not deleted" with their own Retry; sets on other days are named in
// the page banner, whose Retry deletes them all.
function syncFailedDeletes() {
    if (_syncingDeletes) return;
    _syncingDeletes = true;
    try { syncFailedDeletesInner(); } finally { _syncingDeletes = false; }
}
function syncFailedDeletesInner() {
    var here = (document.getElementById('formDate') || {}).value || '';
    var away = [];
    Object.keys(_failedDeletes).forEach(function(id) {
        var f = _failedDeletes[id];
        var row = rowBySetId(id);
        if (row && (!f.day || f.day === here)) {
            if (!row.classList.contains('entry-delete-failed')) {
                // A Voltra set PUMP failed to take back: same Retry as before
                // the redraw (take it back, restoring the suggestion).
                var retry = (f.kind === 'load' && typeof voltraRollback === 'function')
                    ? function() {
                        // Already on its way (online / reload retry): keep the
                        // message, say so, and don't start a second one.
                        if (_deletesInFlight[id]) {
                            var t0 = row.querySelector('.entry-error-text');
                            if (t0) t0.textContent = 'Taking it back…';
                            return;
                        }
                        clearEntryFailed(row); voltraRollback(row, f.why || 'Not loaded.', { neutral: f.neutral });
                    }
                    : function() { return deleteSetById(id); };
                markEntryFailed(row, retry, f.err,
                    _deletesInFlight[id] && f.kind === 'load' ? 'Taking it back…'
                    : f.text || ('Not deleted. ' + saveFailureWhy(f.err).replace('saving it', 'deleting it').replace(/;? ?retry in a moment\.?$/, '.')));
                if (_deletesInFlight[id] && f.kind === 'load') row.classList.add('voltra-taking-back');
                // Repaint a Voltra row now that it's marked, so no "tap Load"
                // hint sits next to "Retry to take it back".
                row.classList.remove('entry-save-failed');
                row.classList.add('entry-delete-failed');
                if (typeof voltraPaint === 'function') voltraPaint(row);
                syncGroupFailures(row.closest('.workout-entry-group'));
            }
        } else if (!row && (f.day || '') !== ((document.getElementById('formDate') || {}).value || '')) {
            // Not on screen (another day): the other-day note carries it,
            // with Retry. (One for the day shown is being drawn back in.)
            away.push(f);
        }
    });
    var banner = document.getElementById('saveErrorBanner');
    // Failed deletes from other days are told in the one other-day note
    // (with their Retry), beside any unsaved sets there — not as this day's
    // failure in the header and a second banner.
    if (away.length) {
        var t = null;
        // Group repeats: "Reverse Flyes (2 sets) from Nov 28".
        var desc = function(list) {
            var groups = {}, order = [];
            list.forEach(function(f) {
                var k = f.name + '|' + (f.day || '');
                if (!groups[k]) { groups[k] = { name: f.name, day: f.day, n: 0 }; order.push(k); }
                groups[k].n++;
            });
            return order.map(function(k) {
                var g = groups[k];
                return g.name + (g.n > 1 ? ' (' + g.n + ' sets)' : '') + (g.day ? ' from ' + fmtDate(g.day) : '');
            }).join('; ');
        };
        var asked = away.filter(function(f) { return f.kind !== 'load'; });
        var loads = away.filter(function(f) { return f.kind === 'load'; });
        // Worded for what happened to Rob: a delete he asked for, or a set
        // PUMP tried to take back after a Load that never engaged.
        var msg = [];
        if (asked.length) msg.push('Couldn\'t delete ' + desc(asked) + '; ' + (asked.length === 1 ? 'it\'s' : 'they\'re') + ' still logged.');
        if (loads.length) msg.push('Couldn\'t take back the ' + desc(loads) + '; ' + (loads.length === 1 ? 'it\'s' : 'they\'re') + ' still logged.');
        _awayDeletes = { text: msg.join(' '), ids: away.map(function(f) { return f.id; }),
                         days: away.map(function(f) { return f.day; }).filter(function(d, i, a) { return d && a.indexOf(d) === i; }) };
    } else {
        _awayDeletes = null;
    }
    if (banner && !banner.hidden && /delet/i.test(_pageFailLabel)) showSaveError('');
    syncLeftUnsaved((document.getElementById('formDate') || {}).value || '');
    refreshIdleStatus();
}

// dropFailedDelete forgets a failed delete for a set that is being kept after
// all (e.g. a Voltra set that was then loaded successfully).
function dropFailedDelete(id) {
    if (!_failedDeletes[String(id)]) return;
    delete _failedDeletes[String(id)];
    saveFailedDeletes();
    var row = rowBySetId(id);
    if (row) clearEntryFailed(row);
    syncFailedDeletes();
}

function restoreDeletedEntry(it) {
    var container = document.getElementById('todayEx');
    if (!container) return;
    if (it.prev && container.contains(it.prev)) {
        it.prev.parentNode.insertBefore(it.entry, it.prev.nextSibling);
    } else {
        container.insertBefore(it.entry, container.firstChild);
    }
}

function undoPendingDelete() {
    var p = _pendingDelete;
    if (!p) return;
    _pendingDelete = null;
    clearTimeout(p.timer);
    hideUndoToast();
    // Newest first, so each set's "previous row" is back before it is used.
    for (var i = p.items.length - 1; i >= 0; i--) {
        var it = p.items[i];
        restoreDeletedEntry(it);
        if (it.entry.dataset.pid) { delete _removedCreates[it.entry.dataset.pid]; forgetRemovedCreate(it.entry.dataset.pid); }
        // The trainer reported this set while it was removed: its reps go
        // back onto it, and the stand-in row to ✓ goes.
        var sidU = it.entry.dataset.setId;
        var standIn = sidU && typeof _goneRows === 'object' && _goneRows[sidU];
        if (standIn && standIn.isConnected && !standIn.dataset.setId) {
            var rU = it.entry.querySelector('input[name="reps"]'), rS = standIn.querySelector('input[name="reps"]');
            if (rU && rS) { rU.value = rS.value; it.entry.dataset.source = 'voltra'; markDirty(it.entry); scheduleAutosave(); }
            standIn.remove();
            delete _goneRows[sidU];
            persistUncommittedPrefills();
        }
        if (!it.deferApi && !window._autoLog) markDirty(it.entry);
    }
    afterEntriesChanged();
    if (!window._autoLog) scheduleAutosave();
    var first = p.items[0].entry;
    var focusEl = first.querySelector('.entry-del-btn') ||
        first.querySelector('.entry-reject-btn') ||
        first.querySelector('input[name="reps"]');
    if (focusEl) focusEl.focus();
}

// A number typed into a logged set but not yet blurred is sent (and kept)
// when the page is hidden or left: the phone locking mid-edit loses nothing.
var _lastHideFlush = 0;
function flushTypedEdit(keepalive) {
    // pagehide and visibilitychange both fire on a reload: send once.
    if (Date.now() - _lastHideFlush < 1000) {
        // Still keep what's typed on a logged set, so a second hide can't lose it.
        var ae0 = document.activeElement, r0 = ae0 && ae0.closest && ae0.closest('#todayEx .workout-entry:not(.entry-uncommitted)');
        if (r0 && r0.dataset.setId && /^(weight|reps|added_weight)$/.test(ae0.name || '') && !(typeof _failedDeletes === 'object' && _failedDeletes[r0.dataset.setId])) {
            var sv = (window._allSets || []).find(function(x) { return String(x.ID) === String(r0.dataset.setId); });
            var key = ae0.name === 'added_weight' ? 'AddedWeight' : ae0.name === 'weight' ? 'Weight' : 'Reps';
            if (!sv || String(sv[key]) !== String(ae0.value)) keepFailedEdit((document.getElementById('formDate') || {}).value || '', r0.dataset.setId, r0, null);
        }
        return;
    }
    _lastHideFlush = Date.now();
    var ae = document.activeElement;
    var row = ae && ae.closest && ae.closest('#todayEx .workout-entry:not(.entry-uncommitted)');
    if (row && /^(weight|reps|added_weight)$/.test(ae.name || '') && row.dataset.setId) row.dataset.dirty = 'true';
    if (!window._autoLog) { flushPendingSave(keepalive); return; }
    clearTimeout(_saveTimer); _saveTimer = null;
    _flushKeepalive = !!keepalive;
    try { saveWorkoutPerSet({ skipFailed: true, skipInvalid: true }); } finally { _flushKeepalive = false; }
}
window.addEventListener('pagehide', function() { flushTypedEdit(true); commitPendingDelete(true); });
document.addEventListener('visibilitychange', function() { if (document.hidden) flushTypedEdit(true); });

function afterEntriesChanged() {
    updateEmptyState();
    refreshSetBadges();
    refreshWeekStreak();
    persistUncommittedPrefills();
    refreshIdleStatus();
}

function showUndoToast(text, onUndo) {
    var t = document.getElementById('undoToast');
    if (!t) return;
    t.querySelector('.undo-toast-text').textContent = text;
    var btn = t.querySelector('.undo-toast-btn');
    btn.onclick = onUndo;
    if (!t.dataset.bound) {
        t.dataset.bound = '1';
        t.addEventListener('mouseenter', pauseUndoTimer);
        t.addEventListener('focusin', pauseUndoTimer);
        t.addEventListener('mouseleave', resumeUndoTimer);
        t.addEventListener('focusout', function() { setTimeout(resumeUndoTimer, 0); });
        // Escape dismisses: the delete stands and focus moves to the neighbour.
        t.addEventListener('keydown', function(e) {
            if (e.key === 'Escape') { e.preventDefault(); commitPendingDelete(); }
        });
    }
    t.hidden = false;
}

function hideUndoToast() {
    var t = document.getElementById('undoToast');
    if (t) t.hidden = true;
}

// ── Drag-and-drop reorder of exercises (Feature 5) ───────────────────────────
// The drag unit is the whole exercise: each .workout-entry-group (one
// contiguous run of the same exercise) has one grip, and dragging it moves the
// whole block, so a day's exercises reorder without interleaving sets.
// Pointer-based, so mouse and touch (phone, gym kiosk) share one path.
//
// How it feels:
//  - Nothing happens until the pointer travels DRAG_START_PX, so a tap on the
//    grip is just a tap.
//  - On pickup the list collapses to one compact bar per exercise (#todayEx
//    gets .reordering), so moving past an exercise is a short, even distance
//    instead of a jump over a card of set rows. The page scrolls to keep the
//    grabbed bar under the finger.
//  - The grabbed bar follows the pointer (a transform; the DOM is untouched
//    during the drag) and the other bars slide aside to open the slot where it
//    will land. Edge auto-scroll still works; Escape cancels.
//  - On drop the group moves once, the list expands, the grabbed exercise is
//    kept at the same place on screen, and the order is saved and announced.
//
// Listeners sit on the document and the grip takes no pointer capture, as
// before: refreshSetBadges() rebuilds the grips, which would drop capture.
var _drag = null;
var DRAG_START_PX = 6;    // pointer travel before a press becomes a drag
var DRAG_EDGE_PX = 80;    // auto-scroll zone at the top/bottom of the viewport
var DRAG_MAX_STEP = 20;   // px per animation frame at the very edge

function bindGroupDragHandle(handle) {
    handle.addEventListener('pointerdown', onGroupDragPointerDown);
    handle.addEventListener('keydown', function(e) {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        moveGroupBy(handle.closest('.workout-entry-group'), e.key === 'ArrowUp' ? -1 : 1);
    });
}

function onGroupDragPointerDown(e) {
    if (_drag || e.button > 0) return;
    var group = e.currentTarget.closest('.workout-entry-group');
    if (!group) return;
    e.preventDefault();
    _drag = {
        group: group, pointerId: e.pointerId,
        x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY,
        started: false, raf: 0,
    };
    document.addEventListener('pointermove', onGroupDragPointerMove);
    document.addEventListener('pointerup', onGroupDragPointerUp);
    document.addEventListener('pointercancel', onGroupDragPointerCancel);
    document.addEventListener('keydown', onGroupDragKey);
}

function dragScrollTop(sc) {
    return sc === document.scrollingElement ? window.scrollY : sc.scrollTop;
}

// startGroupDrag collapses the list and records each bar's resting position
// (in scroll-content coordinates, so auto-scroll doesn't skew the maths).
function startGroupDrag() {
    var d = _drag;
    var container = document.getElementById('todayEx');
    var grabbedFrom = d.y0 - d.group.getBoundingClientRect().top; // finger's offset into the card
    container.classList.add('reordering');
    document.body.classList.add('drag-active');
    d.group.classList.add('dragging');
    d.scroller = dragScrollParent(container);
    // Keep the grabbed bar under the finger now that everything above it shrank.
    var bar = d.group.getBoundingClientRect();
    var want = d.y0 - Math.min(grabbedFrom, bar.height / 2);
    d.scroller.scrollBy({ top: bar.top - want, behavior: 'instant' });
    d.groups = Array.prototype.slice.call(container.querySelectorAll(':scope > .workout-entry-group'));
    d.from = d.groups.indexOf(d.group);
    d.to = d.from;
    var st = dragScrollTop(d.scroller);
    d.mids = d.groups.map(function(g) {
        var r = g.getBoundingClientRect();
        return r.top + st + r.height / 2;
    });
    var r0 = d.group.getBoundingClientRect();
    var next = d.groups[d.from + 1] || d.groups[d.from - 1];
    var gap = next ? Math.abs(next.getBoundingClientRect().top - r0.top) - r0.height : 10;
    d.slot = r0.height + Math.max(0, gap);
    d.startCY = d.y + st;
    d.started = true;
    if (navigator.vibrate) navigator.vibrate(8);
    d.raf = requestAnimationFrame(dragAutoScrollTick);
    updateGroupDrag();
}

function onGroupDragPointerMove(e) {
    if (!_drag || e.pointerId !== _drag.pointerId) return;
    e.preventDefault();
    _drag.x = e.clientX;
    _drag.y = e.clientY;
    if (!_drag.started) {
        if (Math.abs(_drag.y - _drag.y0) < DRAG_START_PX && Math.abs(_drag.x - _drag.x0) < DRAG_START_PX) return;
        startGroupDrag();
        return;
    }
    updateGroupDrag();
}

// updateGroupDrag moves the grabbed bar with the pointer and slides the bars
// between its start and its target slot out of the way.
function updateGroupDrag() {
    var d = _drag;
    var dy = d.y + dragScrollTop(d.scroller) - d.startCY;
    // Keep the bar within the list: it can reach the first and last slots but
    // not float off over the page.
    var last = d.mids.length - 1;
    dy = Math.max(d.mids[0] - d.mids[d.from], Math.min(d.mids[last] - d.mids[d.from], dy));
    var centre = d.mids[d.from] + dy;
    var to = 0;
    for (var i = 0; i < d.groups.length; i++) {
        // A bar is passed once the centre reaches its middle. Going down the
        // centre is clamped to exactly the last middle, so that one counts
        // on equality (or the last slot could never be reached).
        if (i !== d.from && (i > d.from ? d.mids[i] <= centre : d.mids[i] < centre)) to++;
    }
    d.group.style.transform = 'translateY(' + dy + 'px)';
    if (to === d.to) return;
    d.to = to;
    if (navigator.vibrate) navigator.vibrate(4);
    d.groups.forEach(function(g, i) {
        if (i === d.from) return;
        var shift = 0;
        if (i > d.from && i <= to) shift = -d.slot;
        else if (i < d.from && i >= to) shift = d.slot;
        g.style.transform = shift ? 'translateY(' + shift + 'px)' : '';
    });
}

// dragAutoScrollTick scrolls while the pointer sits in an edge zone, faster
// nearer the edge, and re-runs the placement since the content moved.
function dragAutoScrollTick() {
    if (!_drag || !_drag.started) return;
    var sc = _drag.scroller;
    var top = 0, bottom = window.innerHeight;
    if (sc !== document.scrollingElement) {
        var r = sc.getBoundingClientRect();
        top = Math.max(top, r.top);
        bottom = Math.min(bottom, r.bottom);
    }
    var dy = 0;
    if (_drag.y < top + DRAG_EDGE_PX) {
        dy = -Math.ceil(DRAG_MAX_STEP * Math.min(1, (top + DRAG_EDGE_PX - _drag.y) / DRAG_EDGE_PX));
    } else if (_drag.y > bottom - DRAG_EDGE_PX) {
        dy = Math.ceil(DRAG_MAX_STEP * Math.min(1, (_drag.y - (bottom - DRAG_EDGE_PX)) / DRAG_EDGE_PX));
    }
    if (dy) {
        // 'instant': Bootstrap puts scroll-behavior:smooth on :root, which
        // would turn each per-frame step into a restarted smooth animation.
        var before = dragScrollTop(sc);
        sc.scrollBy({ top: dy, behavior: 'instant' });
        if (dragScrollTop(sc) !== before) updateGroupDrag();
    }
    _drag.raf = requestAnimationFrame(dragAutoScrollTick);
}

// dragScrollParent returns the nearest vertically scrollable ancestor, falling
// back to the page itself.
function dragScrollParent(el) {
    for (var n = el.parentElement; n && n !== document.body; n = n.parentElement) {
        var oy = getComputedStyle(n).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight) return n;
    }
    return document.scrollingElement || document.documentElement;
}

function onGroupDragKey(e) {
    if (e.key === 'Escape' && _drag) { e.preventDefault(); endGroupDrag(false); }
}
function onGroupDragPointerUp(e) {
    if (!_drag || e.pointerId !== _drag.pointerId) return;
    endGroupDrag(true);
}
function onGroupDragPointerCancel(e) {
    if (!_drag || e.pointerId !== _drag.pointerId) return;
    endGroupDrag(false);
}

// endGroupDrag drops (commit) or cancels the drag, expands the list again and,
// on a real move, saves and announces the new order.
function groupExName(group) {
    var h = group && group.querySelector('input[data-exname]');
    return (h && h.getAttribute('data-exname')) || 'Exercise';
}

function endGroupDrag(commit) {
    var d = _drag;
    _drag = null;
    document.removeEventListener('pointermove', onGroupDragPointerMove);
    document.removeEventListener('pointerup', onGroupDragPointerUp);
    document.removeEventListener('pointercancel', onGroupDragPointerCancel);
    document.removeEventListener('keydown', onGroupDragKey);
    if (!d || !d.started) return; // a tap, not a drag
    cancelAnimationFrame(d.raf);
    var container = document.getElementById('todayEx');
    var moved = commit && d.to !== d.from;
    if (moved) {
        var others = d.groups.filter(function(g) { return g !== d.group; });
        var ref = others[d.to] || null;
        container.insertBefore(d.group, ref ? ref : others[others.length - 1].nextSibling);
    }
    d.groups.forEach(function(g) { g.style.transform = ''; });
    // Expand, keeping the grabbed exercise's title where the finger left it.
    var name = groupExName(d.group);
    var anchorTop = d.group.getBoundingClientRect().top;
    container.classList.add('reorder-settling');
    container.classList.remove('reordering');
    d.group.classList.remove('dragging');
    document.body.classList.remove('drag-active');
    if (moved) { refreshSetBadges(); refreshIdleStatus(); } // the filled "next" ✓ follows the new order
    var groups = Array.prototype.slice.call(container.querySelectorAll(':scope > .workout-entry-group'));
    var landed = moved ? groups[d.to] : d.group;
    if (landed) d.scroller.scrollBy({ top: landed.getBoundingClientRect().top - anchorTop, behavior: 'instant' });
    requestAnimationFrame(function() { container.classList.remove('reorder-settling'); });
    if (!moved) return;
    persistOrder();
    var live = document.getElementById('reorderStatus');
    if (live) live.textContent = name + ' moved to position ' + (d.to + 1) + ' of ' + groups.length + '.';
}

// persistOrder saves the current top-to-bottom entry order. In per-set mode it
// sends the explicit id order to the reorder endpoint; in bulk mode the DOM
// order is the save order, so a normal autosave (which rewrites the whole day)
// reassigns position from insertion index.
function persistOrder() {
    if (window._autoLog) {
        var ids = [];
        document.querySelectorAll('#todayEx .workout-entry').forEach(function(en) {
            if (en.dataset.setId) ids.push(parseInt(en.dataset.setId, 10));
        });
        if (!ids.length) return;
        var dateInput = document.getElementById('formDate');
        var date = dateInput ? dateInput.value : today;
        saveStatus('saving', 'Saving…');
        fetch('/api/sets/reorder', {
            method: 'POST',
            headers: writeHeaders(),
            body: JSON.stringify({ date: date, ids: ids }),
        }).then(function(r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            // This order supersedes any earlier one that failed to save.
            if (/order/i.test(_pageFailLabel)) showSaveError('');
            saveStatus('saved', 'Saved');
        }).catch(function(err) {
            saveStatus('error', 'New order not saved', err);
            setRetryAction(persistOrder);
        });
    } else {
        scheduleAutosave();
    }
}

// refreshWeekStreak recomputes the "Last 7 days" panel using a snapshot
// that overrides the currently-viewed date with the live #todayEx count.
// This keeps the today bubble in sync the moment a set is added or
// removed, without needing the autosave roundtrip to mutate _allSets.
function refreshWeekStreak() {
    var dom = document.getElementById('todayEx');
    // Only logged rows count: an un-confirmed prefill isn't a workout yet.
    // Only saved rows count: an un-confirmed suggestion, or a set whose save
    // failed, isn't on the server yet.
    var domCount = dom ? dom.querySelectorAll('.workout-entry:not(.entry-uncommitted):not(.entry-save-failed)').length : 0;
    var historical = (window._allSets || []).filter(function(s) {
        return s.Date !== today;
    });
    var stubs = [];
    for (var i = 0; i < domCount; i++) stubs.push({ Date: today });
    renderWeekStreak(historical.concat(stubs));
}

// confirmEntry collects current values and POSTs them to the confirm endpoint.
// Server clears `pending` and applies any edits in one shot.
function confirmEntry(entry) {
    var sid = entry.dataset.setId;
    if (!sid) {
        // A manual PREFILL row: nothing is on the server yet. ✓ writes it now.
        // The server assigns position = MAX(position)+1 for the day, so the set
        // lands in true confirm/lift order — not frozen in prescribed-plan
        // order the way a scaffold-time write was.
        return commitUncommittedEntry(entry);
    }
    var body = entryToSet(entry);
    var confirmBody = {
        Name: body.Name,
        Weight: body.Weight,
        Reps: body.Reps,
        Note: body.Note,
    };
    if (body.AddedWeight !== undefined) confirmBody.AddedWeight = body.AddedWeight;
    return fetch('/api/sets/' + sid + '/confirm', {
        method: 'POST',
        headers: writeHeaders(),
        body: JSON.stringify(confirmBody),
    }).then(function(r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        // Clear the pending state locally rather than waiting for SSE.
        //
        // This used to rely on receiving its own update event, but the
        // echo-suppression fix for the double-add bug means the server
        // deliberately skips the originating client. Nothing arrived, so the
        // banner and the ✓/✗ pair stayed on screen forever and the row never
        // gained a delete button — until a reload.
        clearPendingState(entry);
        clearEntryFailed(entry);
    }).catch(function(err) {
        saveStatus('error', 'Set not confirmed', err, true);
        markEntryFailed(entry, function() { return confirmEntry(entry); }, err);
    });
}

// markEntryFailed flags the row whose ✓ did not reach the server: a red edge
// and an inline "Not saved · Retry" on the row itself (the page-level status
// alone is easy to miss mid-set). clearEntryFailed removes it on success.
// text overrides the message (e.g. the Voltra "trainer isn't loaded" note,
// which must stay on the row until it saves, not flash and vanish).
function markEntryFailed(entry, retry, err, text) {
    entry.classList.add('entry-save-failed');
    var box = entry.querySelector('.entry-error');
    if (!box) {
        box = document.createElement('div');
        box.className = 'entry-error';
        box.setAttribute('role', 'alert');
        box.innerHTML = '<i class="bi bi-exclamation-triangle-fill" aria-hidden="true"></i>' +
            '<span class="entry-error-text"></span>' +
            '<button type="button" class="btn btn-sm btn-link entry-error-retry">Retry</button>';
        var body = entry.querySelector('.entry-body') || entry;
        body.appendChild(box);
    }
    box.querySelector('.entry-error-text').textContent = text || ('Not saved. ' + saveFailureWhy(err));
    var btn = box.querySelector('.entry-error-retry');
    btn.onclick = function() { retry(); };
    entry._retry = retry;
    entry._failErr = err;
    syncGroupFailures(entry.closest('.workout-entry-group'));
    refreshIdleStatus();
    if (entry.classList.contains('entry-uncommitted')) persistUncommittedPrefills();
}
// keepFocusOff moves focus off a message box that is about to be removed
// (its Retry was just pressed) onto the row's next sensible control, so
// focus doesn't fall back to <body>.
function keepFocusOff(box, scope) {
    if (!box || !box.contains(document.activeElement)) return;
    var to = scope && (scope.querySelector('.voltra-load-btn.is-next, .entry-confirm-btn') ||
                       scope.querySelector('input[name="weight"]') ||
                       scope.querySelector('button:not(.entry-error-retry)'));
    if (to) to.focus({ preventScroll: true });
}
function clearEntryFailed(entry) {
    entry.classList.remove('entry-save-failed', 'entry-delete-failed');
    var box = entry.querySelector('.entry-error:not(.voltra-error)');
    keepFocusOff(box, entry);
    if (box) box.remove();
    entry._retry = null;
    syncGroupFailures(entry.closest('.workout-entry-group'));
    refreshIdleStatus();
    if (entry.classList.contains('entry-uncommitted')) persistUncommittedPrefills();
}

// syncGroupFailures shows one "N sets not saved · Retry all" for an exercise
// when more than one of its sets failed (a failed "Log all" would otherwise
// stack the same message on every row); each row keeps its red edge.
// perSetCauses names each failed set with its own cause ("Set 1 change:
// PUMP had a problem · Set 2: couldn't reach PUMP"), since the rows' own
// messages are folded into the group box.
function perSetCauses(group, failed) {
    var all = Array.prototype.slice.call(group.querySelectorAll('.workout-entry'));
    return failed.map(function(r) {
        var n = all.indexOf(r) + 1;
        var e = r._failErr, m = e && /HTTP (\d+)/.exec(String(e.message || e));
        var why = navigator.onLine === false || !m ? 'couldn\'t reach PUMP'
            : +m[1] >= 500 ? 'PUMP had a problem' : (+m[1] === 400 || +m[1] === 422) ? 'numbers not accepted' : 'turned down (' + m[1] + ')';
        return 'Set ' + n + (r.classList.contains('entry-uncommitted') ? '' : ' change') + ': ' + why;
    }).join(' · ') + '.';
}

function syncGroupFailures(group) {
    if (!group) return;
    var failed = Array.prototype.slice.call(group.querySelectorAll('.workout-entry.entry-save-failed'));
    var box = group.querySelector('.group-error');
    if (failed.length < 2) {
        group.classList.remove('multi-fail');
        keepFocusOff(box, failed[0] || group);
        if (box) box.remove();
        var shown = group.querySelector('.group-log-all');
        if (shown) shown.hidden = false;
        return;
    }
    group.classList.add('multi-fail');
    var la = group.querySelector('.group-log-all');
    if (la) la.hidden = true; // "Retry all" is the action now
    if (!box) {
        box = document.createElement('div');
        box.className = 'group-error entry-error';
        box.setAttribute('role', 'alert');
        box.innerHTML = '<i class="bi bi-exclamation-triangle-fill" aria-hidden="true"></i>' +
            '<span class="entry-error-text"></span>' +
            '<button type="button" class="btn btn-sm btn-link entry-error-retry">Retry all</button>';
        var title = group.querySelector('.group-title');
        group.insertBefore(box, title ? title.nextSibling : group.firstChild);
    }
    // One cause when they share it; otherwise say they differ (each row
    // carries its own reason).
    var whys = failed.map(function(r) { return saveFailureWhy(r._failErr); })
        .filter(function(w, i, a) { return a.indexOf(w) === i; });
    var nCh = failed.filter(function(r) { return !r.classList.contains('entry-uncommitted'); }).length, nSet = failed.length - nCh;
    box.querySelector('.entry-error-text').textContent =
        [nSet ? nSet + (nSet === 1 ? ' set' : ' sets') + ' not saved' : '', nCh ? nCh + (nCh === 1 ? ' change' : ' changes') + ' not saved' : '']
            .filter(Boolean).join(' · ') + '. ' +
        (whys.length === 1 ? whys[0].replace(/\bsaving it\b/, 'saving them') : perSetCauses(group, failed) + ' Retry all tries each again.');
    box.querySelector('.entry-error-retry').onclick = function() {
        failed.reduce(function(p, row) {
            return p.then(function() { return row._retry ? row._retry() : null; });
        }, Promise.resolve());
    };
}

// clearPendingState turns a confirmed row into an ordinary one: drop the
// banner, swap the confirm/reject pair for a delete button. A pending row
// renders one or the other, never both, so the delete button has to be built
// rather than un-hidden.
function clearPendingState(entry) {
    entry.dataset.pending = 'false';

    var banner = entry.querySelector('.entry-pending-banner');
    if (banner) banner.remove();

    var confirmBtn = entry.querySelector('.entry-confirm-btn');
    var rejectBtn = entry.querySelector('.entry-reject-btn');
    var anchor = confirmBtn || rejectBtn;
    if (!anchor) return; // already an ordinary row

    var del = document.createElement('button');
    del.type = 'button';
    del.className = 'entry-del-btn';
    del.title = 'Remove set';
    del.setAttribute('aria-label', 'Remove set');
    del.innerHTML = '<i class="bi bi-x-lg"></i>';
    del.addEventListener('click', function() { removeEntryWithUndo(entry); });
    var slot = entry.querySelector('.entry-remove');
    if (slot) slot.appendChild(del);
    else anchor.parentNode.insertBefore(del, anchor);

    if (confirmBtn) confirmBtn.remove();
    if (rejectBtn) rejectBtn.remove();
}

// ── Prefill commit + safety nets ─────────────────────────────────────────────
// A manual prefill row is client-only until committed. commitUncommittedEntry
// writes it with POST /api/sets (server assigns position = MAX+1 for the day,
// i.e. true lift order), then turns it into an ordinary committed row.
function commitUncommittedEntry(entry) {
    if (!entry || entry.dataset.setId) return Promise.resolve();
    // ✓, Enter, Log all and Mark complete all come through here: a blank or
    // invalid number is asked for, never logged as 0.
    var bad = newSetProblem(entry);
    if (bad) {
        showEntryHint(entry, bad);
        focusMissingNumber(entry);
        return Promise.resolve();
    }
    // Numbers far beyond anything done before are checked once: the next ✓
    // (or Enter) with the same numbers logs them.
    var odd = plausibilityProblem(entry);
    if (odd && entry._bigOk !== rowNums(entry)) {
        entry._bigOk = rowNums(entry);
        entry._bigAsk = true;
        showEntryHint(entry, odd + ' Check it, then tap ✓ again to log it.');
        var wi = /reps/.test(odd) ? entry.querySelector('input[name="reps"]') : entry.querySelector('input[name="weight"]');
        if (wi) wi.focus();
        return Promise.resolve();
    }
    entry._bigAsk = false;
    // A tab left on today past midnight with nothing going on moves to the
    // new day first (it would otherwise log to yesterday); a workout that's
    // still going stays on its day.
    // A row no longer on the page (the day changed under a batch) isn't sent:
    // it would be saved to whatever day is shown now.
    if (!entry.isConnected) return Promise.resolve();
    var shownC = (document.getElementById('formDate') || {}).value || '';
    if (!window._completing && !_inLogAll && typeof followCalendar === 'function' && shownC && shownC !== localDateStr(new Date())) {
        followCalendar();
        if (((document.getElementById('formDate') || {}).value || '') !== shownC) return Promise.resolve();
    }
    // A create already in flight has no id yet; starting a second would POST the
    // same row twice. Leave it; the in-flight one wins.
    if (entry.dataset.saving === 'true') return Promise.resolve();
    entry.dataset.saving = 'true';
    entry.setAttribute('aria-busy', 'true');
    // A day change while this is out redraws the log: the row is stored as a
    // suggestion and drawn again as a new element. The token (kept in the
    // store) lets the reply land on whichever copy of the row is current, or
    // on the stored suggestion when its day isn't shown.
    delete entry.dataset.wasSaving;
    delete entry.dataset.leaveOff;
    if (!entry.dataset.pid) entry.dataset.pid = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    var pid = entry.dataset.pid, day = today;
    _createsInFlight[pid] = true;
    var onScreen = function() {
        if (entry.isConnected) return entry;
        return document.querySelector('#todayEx .workout-entry[data-pid="' + pid + '"]');
    };
    var body = entryToSet(entry);
    var sentNums = rowNums(entry);
    // The newest set id the page knows of now: after a reload with this save
    // still out, a set with its numbers and a newer id that no other ✓ is
    // known to have made is this one landing.
    entry.dataset.baseMax = String(maxKnownSetId());
    persistUncommittedPrefills();
    saveStatus('saving', 'Saving…');
    var req = fetch('/api/sets', {
        method: 'POST',
        headers: writeHeaders(),
        body: JSON.stringify(body),
    }).then(function(r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
    }).then(function(out) {
        // Hold the new set in the page's copy of the log too. A day change
        // re-renders from window._allSets; without this a set confirmed (or
        // flush-saved on the way out) earlier in the visit was missing from
        // its day on return, or came back looking unconfirmed.
        rememberSavedSet(Object.assign({}, body, { ID: out.id }));
        addKnownCreate(out.id);
        delete _createsInFlight[pid];
        forgetRemovedCreate(pid);
        var rm = _removedCreates[pid];
        if (rm) {
            // Removed (×) while it was saving. Still in its Undo window: it
            // becomes a logged set there, deleted when the window closes and
            // back as logged on Undo. Past it: deleted now.
            delete _removedCreates[pid];
            writeStoredPrefills(day, readStoredPrefills(day).filter(function(p) { return p.pid !== pid; }));
            if (_pendingDelete && _pendingDelete.items.indexOf(rm) !== -1) {
                // (The removed copy: after a redraw it isn't `entry`.)
                var re = rm.entry;
                re.dataset.setId = out.id;
                re.dataset.dirty = 'false';
                re.dataset.saving = 'false';
                re.dataset.prefill = 'false';
                re.dataset.touched = 'false';
                re.classList.remove('entry-uncommitted');
                updateLastTrend(re);
                ['.entry-prefill-banner', '.entry-confirm-btn'].forEach(function(q) { var x = re.querySelector(q); if (x) x.remove(); });
                rm.deferApi = true;
            } else {
                deleteSetByIdShown(out.id, body.Name, day);
            }
            settleSaveStatus();
            return;
        }
        var cur = onScreen();
        if (!cur) {
            // Its day isn't shown: it's logged now, so it leaves that day's
            // suggestions (the next visit draws it from the log). Numbers
            // corrected while it was out are kept as an edit to send.
            var stored = readStoredPrefills(day);
            var mine = stored.filter(function(p) { return p.pid === pid; })[0];
            // A Load that landed while its day wasn't shown: logged, trainer
            // not loaded; its row says so when the day is shown again.
            if (mine && mine.loadIntent && typeof voltraNoteNotLoaded === 'function') voltraNoteNotLoaded(out.id);
            if (mine && [mine.weight, mine.reps, mine.addedWeight || ''].join('|') !== sentNums) {
                sendOffscreenEdit(day, out.id, body, mine);
            }
            writeStoredPrefills(day, stored.filter(function(p) { return p.pid !== pid; }));
            // Its "Saving…" ends here too (the day shown may have nothing of
            // its own going out).
            settleSaveStatus();
            return;
        }
        cur.dataset.setId = out.id;
        cur.dataset.saving = 'false';
        // A trainer-recorded extra set keeps the trainer's count, so an
        // edit still shows "Edited (trainer: N)" after a reload.
        if (cur.dataset.voltraReps === '1' && cur.dataset.voltraRepsN && typeof voltraRememberCount === 'function')
            voltraRememberCount(out.id, Number(cur.dataset.voltraRepsN));
        markEntryCommitted(cur);
        clearEntryFailed(cur);
        if (typeof voltraMissedSettle === 'function') voltraMissedSettle();
        // A Load whose row was redrawn while it saved: logged, but the
        // trainer is left alone, and the row says so.
        if (cur !== entry && cur.dataset.loadIntent === '1' && typeof voltraNoteNotLoaded === 'function') voltraNoteNotLoaded(out.id);
        delete cur.dataset.loadIntent; delete entry.dataset.loadIntent;
        // Numbers corrected while it was saving go out as an edit, rather
        // than the row showing them over the saved ones.
        if (rowNums(cur) !== sentNums) {
            cur.dataset.dirty = 'true';
            saveWorkoutPerSet();
            return;
        }
        cur.dataset.dirty = 'false';
        saveStatus('saved', 'Saved');
    }).catch(function(err) {
        delete _createsInFlight[pid];
        forgetRemovedCreate(pid);
        // Removed while saving, and it didn't save. Still in its Undo window,
        // the removed copy is marked so Undo brings it back as "not saved"
        // with Retry; past it, there's nothing left to do.
        var rmF = _removedCreates[pid];
        if (rmF) {
            delete _removedCreates[pid];
            if (_pendingDelete && _pendingDelete.items.indexOf(rmF) !== -1) {
                rmF.entry.dataset.saving = 'false';
                rmF.entry.dataset.touched = 'true';
                markEntryFailed(rmF.entry, function() { return commitUncommittedEntry(rmF.entry); }, err);
            }
            settleSaveStatus();
            return;
        }
        var cur = onScreen();
        if (!cur) {
            // Kept "Not saved" for its day (with its Retry when it's shown
            // again), and the day shown says that one has an unsaved set.
            var list = readStoredPrefills(day);
            if (!list.some(function(p) { return p.pid === pid; })) { settleSaveStatus(); return; }
            list.forEach(function(p) { if (p.pid === pid) { p.failed = true; p.touched = true; p.failMsg = err && err.message ? err.message : ''; } });
            writeStoredPrefills(day, list);
            var lu = getLeftUnsaved(), same = lu && lu.day === day;
            var nSets = list.filter(function(p) { return p.failed; }).length;
            setLeftUnsaved({ day: day, sets: Math.max(1, nSets), changes: same ? (lu.changes || 0) : 0 });
            syncLeftUnsaved((document.getElementById('formDate') || {}).value || '');
            settleSaveStatus();
            return;
        }
        cur.dataset.saving = 'false';
        saveStatus('error', 'Not saved', err, true);
        markEntryFailed(cur, function() { return commitUncommittedEntry(cur); }, err);
    }).finally(function() {
        entry.dataset.saving = 'false';
        entry.removeAttribute('aria-busy');
        var curF = document.querySelector('#todayEx .workout-entry[data-pid="' + pid + '"]');
        if (curF) curF.removeAttribute('aria-busy');
    });
    _createsInFlight[pid] = req;
    return req;
}
// Log all is running: its rows are one decision about the day shown.
var _inLogAll = false;
// Creates (✓, Load) still waiting on the server, by row token (their
// promise: Mark complete waits for them).
var _createsInFlight = {};
// Days whose server copy has been fetched this page load.
var _syncedDays = {};
// Rows removed (×) while their create was out, by token: the reply deletes
// the set (or hands it to the open Undo) instead of logging it.
var _removedCreates = {};
// sendOffscreenEdit sends numbers corrected while a ✓ was saving, when the
// set landed with its day no longer shown. Kept for its day first (sent
// again on that day's next load if this fails or the page goes), and a
// failure is named on the day shown.
function sendOffscreenEdit(day, sid, sent, mine, opts) {
    sid = String(sid);
    opts = opts || {};
    var fe = readFailedEdits(day);
    // Blank or invalid (the same rules as an edit on screen): kept for the
    // day, unsent, and named on the day shown; its row asks for the number
    // when that day is shown again. A blank weight would save as 0 lb.
    // (A blank weight is allowed only for a set saved at 0, as on screen.)
    var wasZero = !(Number(sent.Weight) > 0);
    var r = mine.reps, w = mine.weight;
    var bad = (r === '' || r == null || isNaN(+r) || +r < 0) ? 'Enter the reps to save this change.'
        : (((w === '' || w == null) && !wasZero) || isNaN(+(w || 0)) || +(w || 0) < 0) ? 'Enter the weight to save this change.' : '';
    fe[sid] = { weight: w, reps: r, added: mine.addedWeight, msg: bad };
    writeFailedEdits(day, fe);
    if (bad) {
        var shownB = (document.getElementById('formDate') || {}).value || '';
        if (shownB !== day) {
            var luB = getLeftUnsaved(), sameB = luB && luB.day === day;
            setLeftUnsaved({ day: day, sets: sameB ? (luB.sets != null ? luB.sets : luB.n || 0) : 0, changes: Math.max(1, sameB ? (luB.changes || 0) : 0) });
            syncLeftUnsaved(shownB);
        }
        settleSaveStatus();
        return;
    }
    var body = { Name: sent.Name, Weight: mine.weight || '0', Reps: parseInt(mine.reps, 10) || 0, Note: sent.Note || '' };
    if (sent.AddedWeight !== undefined) body.AddedWeight = (mine.addedWeight === undefined || mine.addedWeight === '') ? '0' : mine.addedWeight;
    // The trainer's count: only the reps (and where they came from) change,
    // so a note or weight saved since is never overwritten from a stale copy.
    if (opts.repsOnly) body = { Reps: parseInt(mine.reps, 10) || 0, Source: 'voltra' };
    _patchInFlight[sid] = (_patchInFlight[sid] || 0) + 1;
    refreshIdleStatus();
    fetch('/api/sets/' + sid, { method: 'PATCH', headers: writeHeaders(), body: JSON.stringify(body) })
        .then(function(r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            dropFailedEdit(day, sid);
            var cached = (window._allSets || []).find(function(x) { return String(x.ID) === sid; });
            if (cached) {
                if (body.Weight !== undefined) cached.Weight = body.Weight;
                cached.Reps = body.Reps;
                if (body.AddedWeight !== undefined) cached.AddedWeight = body.AddedWeight;
                if (body.Source) cached.Source = body.Source;
            }
        })
        .catch(function(err) {
            var m = readFailedEdits(day);
            if (m[sid]) { m[sid].msg = err && err.message ? err.message : 'failed'; writeFailedEdits(day, m); }
            var shown = (document.getElementById('formDate') || {}).value || '';
            if (shown !== day) {
                var lu = getLeftUnsaved(), same = lu && lu.day === day;
                var nFailed = Object.keys(m).filter(function(k) { return m[k].msg; }).length;
                setLeftUnsaved({ day: day, sets: same ? (lu.sets != null ? lu.sets : lu.n || 0) : 0, changes: Math.max(1, nFailed) });
                syncLeftUnsaved(shown);
            }
        })
        .finally(function() { if (_patchInFlight[sid] && !--_patchInFlight[sid]) delete _patchInFlight[sid]; settleSaveStatus(); });
}
// rowNums is a row's typed numbers, for telling whether they changed.
function rowNums(entry) {
    var v = function(n) { var i = entry.querySelector('input[name="' + n + '"]'); return i ? i.value : ''; };
    return [v('weight'), v('reps'), v('added_weight')].join('|');
}
// Ids of sets this tab's ✓s are known to have made (kept across reloads),
// so a reload can tell a set that landed from one a sibling ✓ made.
var KNOWN_CREATES_KEY = 'pumpKnownCreates';
function knownCreates() {
    try { return JSON.parse(sessionStorage.getItem(KNOWN_CREATES_KEY) || '[]') || []; } catch (e) { return []; }
}
function addKnownCreate(id) {
    var a = knownCreates();
    if (a.indexOf(Number(id)) !== -1) return;
    a.push(Number(id));
    try { sessionStorage.setItem(KNOWN_CREATES_KEY, JSON.stringify(a.slice(-300))); } catch (e) {}
}
function maxKnownSetId() {
    var m = 0;
    (window._allSets || []).forEach(function(x) { if (x.ID > m) m = x.ID; });
    knownCreates().forEach(function(id) { if (id > m) m = id; });
    return m;
}
// landedSetFor finds the set a ✓ that was out at a reload made: on its day,
// with its numbers, newer than baseMax, not made by another known ✓.
function landedSetFor(day, name, weight, reps, baseMax, sets) {
    var known = knownCreates(), base = parseInt(baseMax, 10) || 0;
    var hit = (sets || window._allSets || []).find(function(x) {
        return x.Date === day && x.Name === name && x.ID > base && known.indexOf(x.ID) === -1 &&
            Number(x.Weight) === Number(weight || 0) && Number(x.Reps) === (parseInt(reps, 10) || 0);
    });
    return hit ? hit.ID : 0;
}
// Rows removed (×) while their ✓ was out are kept here across a reload, so
// a set that landed anyway is deleted once its day's server copy is in.
var REMOVED_CREATES_KEY = 'pumpRemovedCreates';
function readRemovedCreates() {
    try { return JSON.parse(sessionStorage.getItem(REMOVED_CREATES_KEY) || '{}') || {}; } catch (e) { return {}; }
}
function writeRemovedCreates(m) {
    try { if (Object.keys(m).length) sessionStorage.setItem(REMOVED_CREATES_KEY, JSON.stringify(m)); else sessionStorage.removeItem(REMOVED_CREATES_KEY); } catch (e) {}
}
function forgetRemovedCreate(pid) {
    var m = readRemovedCreates();
    if (m[pid]) { delete m[pid]; writeRemovedCreates(m); }
}
function resolveRemovedCreates(day, sets) {
    var m = readRemovedCreates(), changed = false;
    Object.keys(m).forEach(function(pid) {
        var r = m[pid];
        if (r.day !== day || _createsInFlight[pid]) return;
        var hit = landedSetFor(day, r.name, r.weight, r.reps, r.baseMax, sets);
        if (hit) { addKnownCreate(hit); deleteSetByIdShown(hit, r.name, day); }
        delete m[pid]; changed = true;
    });
    if (changed) writeRemovedCreates(m);
}
// Removals left by the page before a reload are settled as soon as the page
// is back (each day's server copy is fetched), not on some later visit to
// that day, when a set made elsewhere could match.
window.addEventListener('load', function() {
    var m = readRemovedCreates();
    var days = {};
    Object.keys(m).forEach(function(pid) { if (!_createsInFlight[pid] && m[pid].day) days[m[pid].day] = true; });
    Object.keys(days).forEach(function(day) {
        fetch('/api/sets?date=' + encodeURIComponent(day))
            .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
            .then(function(list) { resolveRemovedCreates(day, Array.isArray(list) ? list : []); })
            .catch(function() {});
    });
});

// whenLogIdle runs fn now, or (while a number in the log is being typed)
// once focus has left the log's fields: drawing rows back in re-wraps the
// groups, and moving a focused field would blur it and save a half-typed
// number.
function whenLogIdle(fn) {
    var log = document.getElementById('todayEx');
    var busy = function() { var a = document.activeElement; return log && a && log.contains(a) && /^(INPUT|TEXTAREA)$/.test(a.tagName); };
    if (!busy()) { fn(); return; }
    var later = function() {
        // After the tap that moved focus has finished (its click lands on
        // the control it was meant for), then focus is put back if the
        // redraw dropped it.
        setTimeout(function() {
            if (busy()) return;
            log.removeEventListener('focusout', later);
            var ae = document.activeElement;
            fn();
            if (ae && ae !== document.body && ae.isConnected && document.activeElement !== ae && (!document.activeElement || document.activeElement === document.body)) ae.focus({ preventScroll: true });
        }, 350);
    };
    log.addEventListener('focusout', later);
}

// deleteSetByIdShown deletes a set the page never drew (removed while it
// was saving). If that fails on the day shown, the day is redrawn so the
// set appears with its "not deleted" mark and Retry.
function deleteSetByIdShown(id, name, day) {
    var check = function() {
        var shown = (document.getElementById('formDate') || {}).value || '';
        if (!(_failedDeletes[String(id)] && shown === day && !rowBySetId(id))) return;
        // The set is drawn back in (no redraw, so nothing being typed is
        // lost), marked "not deleted" with its Retry.
        var st = (window._allSets || []).find(function(x) { return String(x.ID) === String(id); });
        if (!st) return;
        whenLogIdle(function() {
            var shownNow = (document.getElementById('formDate') || {}).value || '';
            if (shownNow !== day || rowBySetId(id) || !_failedDeletes[String(id)]) return;
            var row = addExercise(st.Name, st.Weight, st.Reps, st.WorkoutColor, false, st.Note,
                { id: st.ID, source: st.Source, pending: st.Pending, confidence: st.Confidence, addedWeight: st.AddedWeight });
            // Back among the logged sets, ahead of the group's suggestions.
            var grp = row && row.closest('.workout-entry-group');
            var firstSugg = grp && grp.querySelector('.workout-entry.entry-uncommitted');
            if (firstSugg && row.compareDocumentPosition(firstSugg) & Node.DOCUMENT_POSITION_PRECEDING) firstSugg.parentNode.insertBefore(row, firstSugg);
            afterEntriesChanged();
            syncFailedDeletes();
        });
    };
    return deleteSetById(id, { name: name, day: day }).then(check, check);
}

// rememberSavedSet adds or replaces a server-saved set in window._allSets.
// forgetSavedSet drops a deleted set from the page's in-memory copy of the
// log, which day changes redraw from; without it a deleted (or rolled-back)
// set came back as logged on the next visit to its day.
// Sets deleted this visit, by id: a trainer report for one (it was still
// loaded on it) becomes a new set of that exercise instead of vanishing.
var _forgottenSets = {};
function forgetSavedSet(id) {
    id = parseInt(id, 10);
    if (!id) return;
    var was = (window._allSets || []).find(function(x) { return x.ID === id; });
    if (was) _forgottenSets[id] = was;
    // A kept (unsaved) edit for a set that's gone has nothing to save to.
    try {
        Object.keys(sessionStorage).filter(function(k) { return k.indexOf('pumpFailedEdits:') === 0; })
            .forEach(function(k) { dropFailedEdit(k.slice('pumpFailedEdits:'.length), String(id)); });
    } catch (e) {}
    if (!window._allSets) return;
    window._allSets = window._allSets.filter(function(x) { return x.ID !== id; });
}

function rememberSavedSet(set) {
    var all = window._allSets || (window._allSets = []);
    for (var i = 0; i < all.length; i++) {
        if (all[i].ID === set.ID) { all[i] = set; return; }
    }
    all.push(set);
}

// markEntryCommitted turns a just-written prefill row into an ordinary one:
// drop the hint banner and the ✓, clear the prefill/touched flags. The ×
// delete button rendered alongside ✓ stays — now that the row has a server id
// it deletes via the API like any committed row.
// noteSetLogged records when a set was last kept (✓/Enter/Log all, or a
// Voltra set the trainer confirmed), for the midnight rule.
function noteSetLogged() {
    try {
        window.sessionStorage.setItem('pumpLastLogAt', String(Date.now()));
        // And on which day, so a workout running past midnight is told
        // apart from looking back at yesterday after today's workout.
        window.sessionStorage.setItem('pumpLastLogDay', (document.getElementById('formDate') || {}).value || '');
    } catch (_) {}
}

var _lastLoggedRow = null;
function markEntryCommitted(entry) {
    // The set just logged: it gets the dictate mic, and "next" follows on
    // from it (refreshIdleStatus).
    _lastLoggedRow = entry;
    // When the last set was logged: a workout running past midnight stays on
    // its day (followCalendar).
    if (!entry.classList.contains('voltra-set')) noteSetLogged();
    // Removing the ✓ would drop keyboard focus to <body>; note whether the
    // athlete was on this row so focus can move on to the next set.
    var hadFocus = entry.contains(document.activeElement);
    entry.dataset.prefill = 'false';
    entry.dataset.touched = 'false';
    entry.classList.remove('entry-uncommitted');
    updateLastTrend(entry);
    // A "check it, then ✓ again" ask is answered once it's logged.
    var oldHint = entry.querySelector('.entry-hint');
    if (oldHint) oldHint.remove();
    // So is "the trainer recorded another set… Tap ✓ to log it".
    if (entry.dataset.voltraReps === '1') { var vn0 = entry.querySelector('.voltra-note'); if (vn0) vn0.remove(); }
    entry._bigAsk = false;
    var banner = entry.querySelector('.entry-prefill-banner');
    if (banner) banner.remove();
    var confirmBtn = entry.querySelector('.entry-confirm-btn');
    if (confirmBtn) confirmBtn.remove();
    // The row is now server-backed, so it leaves the uncommitted-prefill mirror.
    persistUncommittedPrefills();
    updateLogAll(entry.closest('.workout-entry-group'));
    refreshIdleStatus();
    if (hadFocus && document.body.contains(entry)) {
        var rows = Array.prototype.slice.call(document.querySelectorAll('#todayEx .workout-entry'));
        var isPending = function(r) { return r.classList.contains('entry-uncommitted'); };
        // The next suggestion below; past the last one, the first still left
        // (never this row's ×, where Enter would remove the set just logged).
        var next = rows.slice(rows.indexOf(entry) + 1).find(isPending) || rows.find(isPending);
        // Nothing left to log: the card's "Add set" (never this row's ×,
        // where a second Enter would remove the set just logged).
        var grpL = entry.closest('.workout-entry-group');
        var to = (next && entry._viaEnter && next.querySelector('input[name="weight"]')) ||
            (next && next.querySelector('.entry-confirm-btn')) ||
            (grpL && grpL.querySelector('.group-add-set')) || null;
        if (!to) { var lt = document.getElementById('workoutLogTitle'); if (lt) { lt.setAttribute('tabindex', '-1'); to = lt; } }
        entry._viaEnter = false;
        if (to) to.focus({ preventScroll: true });
        // Bring the next suggested set on screen, so after ✓ the athlete is
        // looking at the set they're about to do.
        if (next) next.scrollIntoView({ block: 'nearest' });
    }
}

// ── Uncommitted prefill persistence (survive reloads) ────────────────────────
// Picker-added rows and scaffolded routine/plan rows live only in the DOM until
// the user taps ✓ — addExercise never writes them to the server (the #192 "no
// phantom placeholder sets" guarantee). But any reload re-runs setFormContent,
// which clears #todayEx and re-renders ONLY saved sets: a Mark-complete reload,
// a day change, or the phone merely reloading a backgrounded tab therefore
// silently dropped every un-confirmed row — including exercises the athlete had
// already added and meant to log. To stop that data loss we mirror the day's
// uncommitted prefill rows into sessionStorage keyed by date and restore them
// after each render. Nothing is ever written to the DB until ✓, so this adds no
// phantom-set risk. All reads/writes are wrapped so a private-mode or disabled
// sessionStorage degrades to the old behaviour instead of throwing.
var PREFILL_STORE_PREFIX = 'pumpPrefills:';
function prefillStoreKey(date) { return PREFILL_STORE_PREFIX + (date || ''); }

function readStoredPrefills(date) {
    try {
        var raw = window.sessionStorage.getItem(prefillStoreKey(date));
        var list = raw ? JSON.parse(raw) : [];
        return Array.isArray(list) ? list : [];
    } catch (_) { return []; }
}

function writeStoredPrefills(date, list) {
    try {
        if (!list || !list.length) window.sessionStorage.removeItem(prefillStoreKey(date));
        else window.sessionStorage.setItem(prefillStoreKey(date), JSON.stringify(list));
    } catch (_) {}
}

// persistUncommittedPrefills snapshots every still-uncommitted prefill row in
// #todayEx into the store for the viewed day, reading live field values so an
// edited-but-unconfirmed weight/reps/note is preserved. Called on add, edit
// (markTouched), commit (markEntryCommitted) and delete (removeEntryWithUndo) so the
// store always matches what is on screen. No-op outside autolog mode, where
// uncommitted prefill rows don't exist.
function persistUncommittedPrefills() {
    if (!window._autoLog || !today) return;
    var list = [];
    document.querySelectorAll('#todayEx .workout-entry[data-prefill="true"]').forEach(function(entry) {
        if (entry.dataset.setId) return; // already written to the server
        var nameInp   = entry.querySelector('input[name="name"]');
        var weightInp = entry.querySelector('input[name="weight"]');
        var repsInp   = entry.querySelector('input[name="reps"]');
        var addedInp  = entry.querySelector('input[name="added_weight"]');
        var noteInp   = entry.querySelector('.entry-note-input');
        if (!nameInp || !nameInp.value) return;
        list.push({
            name:        nameInp.value,
            weight:      weightInp ? weightInp.value : '',
            reps:        repsInp ? repsInp.value : '',
            addedWeight: (addedInp && addedInp.value !== '') ? addedInp.value : undefined,
            color:       entry.dataset.exerciseColor || '',
            note:        noteInp ? noteInp.value : '',
            touched:     entry.dataset.touched === 'true',
            target:      entry.dataset.target || '',
            flushing:    entry.dataset.flushing === 'true',
            pid:         entry.dataset.pid || undefined,
            // Its save was a Voltra Load (the trainer is loaded after it).
            loadIntent:  entry.dataset.loadIntent === '1' || undefined,
            // Left off by "Complete without the unsaved set".
            leaveOff:    entry.dataset.leaveOff === '1' || undefined,
            // Holds a set the trainer recorded (✓ logs it; no Load).
            voltraReps:  entry.dataset.voltraReps === '1' || undefined,
            voltraRepsN: entry.dataset.voltraRepsN || undefined,
            // Its save was out when this was written (see the reload check
            // in restoreUncommittedPrefills).
            saving:      entry.dataset.saving === 'true' || entry.dataset.wasSaving === '1' || undefined,
            baseMax:     entry.dataset.baseMax || undefined,
            // A ✓ that failed stays "Not saved" across a reload.
            failed:      entry.classList.contains('entry-save-failed'),
            failMsg:     entry._failErr && entry._failErr.message ? entry._failErr.message : '',
        });
    });
    writeStoredPrefills(today, list);
}

// restoreUncommittedPrefills re-adds the stored prefill rows for `date` after
// setFormContent has rendered that day's saved sets. fromPicker is false so the
// stored weight/reps are used verbatim (no auto-fill override) and the add does
// not re-persist. Only a row that was mid flush-commit when the page went away
// (stored with flushing:true) may be skipped, and only when a saved set with
// the same name+weight+reps is on screen — that is the flush landing, re-
// rendered from the server. Each saved set accounts for at most one such row.
//
// Matching on values alone used to drop real suggestions: a plan scaffolds
// identical sets (3 × 18 lb × 12), so confirming set 1 made sets 2 and 3 look
// "already saved" and both vanished on the next visit to the page.
function restoreUncommittedPrefills(date) {
    if (!window._autoLog) return;
    restoreFailedEdits(date);
    var list = readStoredPrefills(date);
    if (!list.length) return;
    var claimed = [];
    list.forEach(function(p) {
        if (!p || !p.name) return;
        if (p.flushing && committedRowMatches(p, claimed)) return;
        // Its save was out when the page went (a reload): a set on this day
        // with its numbers, newer than any the page knew of then and not
        // made by another ✓, is it landing, so it isn't offered again.
        if (p.saving && !p.failed && !(p.pid && _createsInFlight[p.pid])) {
            var hit = landedSetFor(date, p.name, p.weight, p.reps, p.baseMax);
            if (hit) { addKnownCreate(hit); return; }
            var recheck = !_syncedDays[date];
        }
        var el = addExercise(p.name, p.weight, p.reps, p.color, /*fromPicker*/ false, p.note,
            { addedWeight: p.addedWeight, target: p.target });
        if (p.touched && el) el.dataset.touched = 'true';
        // Not landed by this draw; until the day's server copy has been seen
        // (this draw may be the page's own), it's checked again then.
        if (recheck && el) { el.dataset.wasSaving = '1'; el.dataset.baseMax = p.baseMax || '0'; }
        recheck = false;
        if (p.loadIntent && el) el.dataset.loadIntent = '1';
        if (p.leaveOff && el) el.dataset.leaveOff = '1';
        if (p.voltraReps && el) {
            // A set the trainer recorded, waiting for ✓: no Load, and its note.
            el.dataset.voltraReps = '1';
            el.dataset.source = 'voltra';
            if (typeof voltraPaint === 'function') voltraPaint(el);
            if (p.voltraRepsN) el.dataset.voltraRepsN = p.voltraRepsN;
            // (Its note only while the reps are still the trainer's count.)
            if (typeof voltraStickyNote === 'function' && (!p.voltraRepsN || String(p.reps) === String(p.voltraRepsN)))
                voltraStickyNote(el, 'The trainer recorded another set: ' + p.reps + ' reps at ' + p.weight + ' lb. Tap ✓ to log it.', true);
        }
        if (p.pid && el) {
            el.dataset.pid = p.pid;
            // Its save is still out: a second ✓ would log it twice.
            if (_createsInFlight[p.pid]) { el.dataset.saving = 'true'; el.setAttribute('aria-busy', 'true'); }
        }
        if (p.failed && el) {
            markEntryFailed(el, function() { return commitUncommittedEntry(el); },
                p.failMsg ? new Error(p.failMsg) : null);
        }
    });
    persistUncommittedPrefills();
}

// committedRowMatches reports whether a saved (server-id) row identical to the
// stored prefill is already rendered and not yet claimed by another stored
// row — used to skip restoring a prefill that was flush-committed just before
// the reload. A match is added to `claimed`.
function committedRowMatches(p, claimed) {
    var rows = document.querySelectorAll('#todayEx .workout-entry[data-set-id]');
    for (var i = 0; i < rows.length; i++) {
        if (claimed.indexOf(rows[i]) !== -1) continue;
        var n = rows[i].querySelector('input[name="name"]');
        var w = rows[i].querySelector('input[name="weight"]');
        var r = rows[i].querySelector('input[name="reps"]');
        if (n && w && r &&
            n.value === p.name &&
            String(w.value) === String(p.weight || '') &&
            String(r.value) === String(p.reps || '')) {
            claimed.push(rows[i]);
            return true;
        }
    }
    return false;
}

// flushTouchedUncommitted commits every prefill row the user has TOUCHED but
// not yet confirmed. It is the shared body of both safety nets. It deliberately
// skips pristine, never-touched prefill rows: those are pure placeholders and
// must never become phantom logged sets. Returns a Promise.
function flushTouchedUncommitted() {
    var rows = document.querySelectorAll(
        '#todayEx .workout-entry[data-prefill="true"][data-touched="true"]');
    var ps = [];
    var toCommit = [];
    rows.forEach(function(entry) {
        if (entry.dataset.setId) return; // already committed
        // Left off by "Complete without the unsaved set": not sent again.
        if (entry.dataset.leaveOff === '1') return;
        // Recorded in the prefill store before the POST goes out: if the page
        // is left before the response, the restore knows this row may already
        // be on the server (see restoreUncommittedPrefills).
        entry.dataset.flushing = 'true';
        toCommit.push(entry);
    });
    if (toCommit.length) persistUncommittedPrefills();
    toCommit.forEach(function(entry) {
        ps.push(commitUncommittedEntry(entry).then(function() {
            // A failed flush leaves the row uncommitted: it is an ordinary
            // suggestion again, restored on reload like any other.
            if (!entry.dataset.setId) {
                entry.dataset.flushing = 'false';
                persistUncommittedPrefills();
            }
        }));
    });
    return ps.length ? Promise.all(ps) : Promise.resolve();
}

// Safety net B — 30-minute inactivity. An idle timer, reset on any user
// activity, makes sure touched-but-unconfirmed prefill rows are in the
// per-day prefill store, so numbers typed but not ✓'d survive the tab being
// discarded. They stay suggestions: logging them unasked would record sets
// that may not have been done. No-op outside autolog mode.
var _idleFlushTimer = null;
var IDLE_FLUSH_MS = 30 * 60 * 1000;
function resetIdleFlushTimer() {
    if (!window._autoLog) return;
    clearTimeout(_idleFlushTimer);
    _idleFlushTimer = setTimeout(function() {
        persistUncommittedPrefills();
    }, IDLE_FLUSH_MS);
}
(function wireIdleFlush() {
    ['pointerdown', 'keydown', 'touchstart', 'input'].forEach(function(evt) {
        document.addEventListener(evt, resetIdleFlushTimer, { passive: true });
    });
})();

// renderNote shows or hides the note row based on whether text is present.
function renderNote(entry, text) {
    var row = entry.querySelector('.entry-note-row');
    var span = entry.querySelector('.entry-note-text');
    if (text) {
        span.textContent = text;
        row.style.display = '';
    } else {
        span.textContent = '';
        row.style.display = 'none';
    }
}

// Dictation captures microphone audio, downsamples it to the 16 kHz mono PCM
// that whisper expects, and POSTs it to /api/stt — the transcript comes back
// from PUMP's self-hosted whisper, never a cloud service. Tap to start, tap
// again to stop and transcribe.
//
// Only one dictation runs at a time; _dictation holds the active session so a
// second tap (on the same button) knows to stop it.
var _dictation = null;
var STT_RATE = 16000;

function micStatus(entry, msg, isError) {
    var el = entry.querySelector('.entry-mic-status');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('is-error', !!isError);
}

function micStatusClearLater(entry, ms) {
    setTimeout(function() { micStatus(entry, ''); }, ms || 3500);
}

function toggleDictation(entry, button) {
    if (_dictation) {
        // A session is live. A tap on its own button stops it; taps elsewhere
        // are ignored rather than starting a competing capture.
        if (_dictation.button === button) stopDictation();
        return;
    }
    startDictation(entry, button);
}

function startDictation(entry, button) {
    var AudioCtx = window.AudioContext || window.webkitAudioContext;
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function(stream) {
        var ctx = new AudioCtx();
        var source = ctx.createMediaStreamSource(stream);
        var processor = ctx.createScriptProcessor(4096, 1, 1);
        // Route through a muted gain to destination: some browsers won't fire
        // onaudioprocess unless the node is connected downstream, but sending
        // the mic to the speakers would feed back. Zero gain keeps it silent.
        var mute = ctx.createGain();
        mute.gain.value = 0;

        var chunks = [];
        processor.onaudioprocess = function(ev) {
            chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
        };
        source.connect(processor);
        processor.connect(mute);
        mute.connect(ctx.destination);

        button.classList.add('recording');
        micStatus(entry, 'listening… tap to stop');
        _dictation = { entry: entry, button: button, ctx: ctx, stream: stream,
                       source: source, processor: processor, mute: mute,
                       chunks: chunks, sampleRate: ctx.sampleRate };
    }).catch(function() {
        micStatus(entry, 'mic blocked — allow access', true);
        micStatusClearLater(entry, 4000);
    });
}

function stopDictation() {
    var d = _dictation;
    _dictation = null;
    if (!d) return;

    d.button.classList.remove('recording');
    try { d.processor.disconnect(); d.mute.disconnect(); d.source.disconnect(); } catch (_) {}
    d.stream.getTracks().forEach(function(t) { t.stop(); });
    if (d.ctx.state !== 'closed') { try { d.ctx.close(); } catch (_) {} }

    var samples = mergeFloat32(d.chunks);
    if (!samples.length) { micStatus(d.entry, ''); return; }
    var pcm = floatToPCM16(downsampleTo(samples, d.sampleRate, STT_RATE));

    d.button.classList.add('transcribing');
    micStatus(d.entry, 'transcribing…');
    fetch('/api/stt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: pcm,
    }).then(function(r) {
        if (!r.ok) {
            return r.json().catch(function() { return {}; }).then(function(e) {
                throw new Error(e.error || 'transcription failed');
            });
        }
        return r.json();
    }).then(function(res) {
        d.button.classList.remove('transcribing');
        var text = (res.text || '').trim();
        if (!text) { micStatus(d.entry, 'no speech detected', true); micStatusClearLater(d.entry); return; }
        var noteInput = d.entry.querySelector('.entry-note-input');
        var existing = noteInput.value.trim();
        noteInput.value = existing ? existing + ' ' + text : text;
        renderNote(d.entry, noteInput.value);
        markDirty(d.entry);
        scheduleAutosave();
        micStatus(d.entry, '');
    }).catch(function(e) {
        d.button.classList.remove('transcribing');
        micStatus(d.entry, e.message || 'transcription failed', true);
        micStatusClearLater(d.entry, 4000);
    });
}

// mergeFloat32 flattens the captured per-callback buffers into one array.
function mergeFloat32(chunks) {
    var len = 0;
    chunks.forEach(function(c) { len += c.length; });
    var out = new Float32Array(len);
    var off = 0;
    chunks.forEach(function(c) { out.set(c, off); off += c.length; });
    return out;
}

// downsampleTo resamples from the capture rate (typically 44.1/48 kHz) to the
// target by averaging each source window — cheap, and adequate for speech.
function downsampleTo(buf, from, to) {
    if (to >= from) return buf;
    var ratio = from / to;
    var outLen = Math.round(buf.length / ratio);
    var out = new Float32Array(outLen);
    var pos = 0;
    for (var i = 0; i < outLen; i++) {
        var next = Math.round((i + 1) * ratio);
        var sum = 0, n = 0;
        for (var j = pos; j < next && j < buf.length; j++) { sum += buf[j]; n++; }
        out[i] = n ? sum / n : 0;
        pos = next;
    }
    return out;
}

// floatToPCM16 packs [-1,1] floats into little-endian signed 16-bit samples,
// the format the /api/stt handler and whisper expect.
function floatToPCM16(buf) {
    var view = new DataView(new ArrayBuffer(buf.length * 2));
    for (var i = 0; i < buf.length; i++) {
        var s = Math.max(-1, Math.min(1, buf[i]));
        view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    }
    return view.buffer;
}

// Renumber set badges after any structural change (delete, load).
// A badge is only visible when there is more than one set for that exercise name.
function refreshSetBadges() {
    var container = document.getElementById('todayEx');
    if (!container) return;

    // One DOM pass: collect each entry's name and badge, numbering as we go.
    var entries = container.querySelectorAll('.workout-entry');
    var counters = {}; // name → running count (1-indexed); ends as the total
    var rows = [];     // [{entry, name, badge, ordinal}]

    entries.forEach(function(entry) {
        var hidden = entry.querySelector('input[data-exname]');
        if (!hidden) return;
        var name = hidden.getAttribute('data-exname');
        counters[name] = (counters[name] || 0) + 1;
        rows.push({
            entry: entry,
            name: name,
            badge: entry.querySelector('.set-badge'),
            ordinal: counters[name],
        });
    });

    // Second pass over the collected rows (no DOM queries): every row shows
    // "Set N" — the exercise name lives once, in the group's title — and the
    // inputs' accessible names follow the renumbering.
    rows.forEach(function(r) {
        if (r.badge) r.badge.innerHTML = '<span class="set-badge-word">Set </span>' + r.ordinal;
        renderLastSet(r.entry, r.name, r.ordinal);
        r.entry.querySelectorAll('.entry-num').forEach(function(inp) {
            var lbl = inp.getAttribute('aria-label');
            if (lbl) inp.setAttribute('aria-label', lbl.replace(/ set \d+ /, ' set ' + r.ordinal + ' '));
        });
        // Every row's buttons say which set they act on, so a screen reader
        // list of buttons isn't a column of identical "Confirm set".
        var nameEl = r.entry.querySelector('input[data-exname]');
        var which = 'set ' + r.ordinal + ' of ' + (nameEl ? nameEl.getAttribute('data-exname') : 'this exercise');
        var named = {
            '.entry-confirm-btn': 'Log ' + which,
            '.entry-del-btn': 'Remove ' + which,
            '.entry-reject-btn': 'Reject ' + which + ' (camera or trainer detection)',
            '.entry-mic-btn': 'Dictate a note for ' + which,
        };
        Object.keys(named).forEach(function(sel) {
            var b = r.entry.querySelector(sel);
            if (b) b.setAttribute('aria-label', named[sel]);
        });
    });

    // Wrap consecutive same-name entries in a .workout-entry-group so the
    // group owns the per-exercise color stripe (a single ::before painted
    // along its full height) instead of each entry painting its own.
    // Entries keep their identity — we only re-parent them, never recreate
    // them, so attached event listeners survive.
    var flat = [];
    entries.forEach(function(e) { flat.push(e); });
    // Hoist all entries flat under the container so we can re-wrap cleanly.
    flat.forEach(function(e) { container.appendChild(e); });
    // Drop any now-empty wrappers left over from the previous pass.
    container.querySelectorAll('.workout-entry-group').forEach(function(w) {
        if (!w.querySelector('.workout-entry')) w.remove();
    });
    // Walk in order; wrap each contiguous same-name run in one group.
    var i = 0;
    while (i < flat.length) {
        var first = flat[i];
        var hidden = first.querySelector('input[data-exname]');
        if (!hidden) { i++; continue; }
        var name = hidden.getAttribute('data-exname');
        var j = i + 1;
        while (j < flat.length) {
            var nextHidden = flat[j].querySelector('input[data-exname]');
            if (!nextHidden || nextHidden.getAttribute('data-exname') !== name) break;
            j++;
        }
        var group = document.createElement('div');
        group.className = 'workout-entry-group';
        group.style.setProperty('--exercise-color',
            first.dataset.exerciseColor || '#6c757d');
        // One drag grip per exercise, in the group's left gutter. Dragging it
        // reorders the whole exercise block (all its sets); with the keyboard,
        // ↑/↓ on the focused grip moves it one place. Rebuilt each pass.
        var grip = document.createElement('button');
        grip.type = 'button';
        grip.className = 'group-drag-handle';
        grip.title = 'Drag, or use ↑ ↓, to reorder';
        grip.setAttribute('aria-label', 'Reorder ' + name + ' (up and down arrow keys)');
        grip.innerHTML = '<i class="bi bi-grip-vertical" aria-hidden="true"></i>';
        bindGroupDragHandle(grip);
        group.appendChild(grip);
        // The exercise's name, once, as the card's title.
        var title = document.createElement('h3');
        title.className = 'group-title';
        title.textContent = name;
        // Shown only while reordering, when the sets are collapsed away.
        var count = document.createElement('span');
        count.className = 'group-count';
        count.textContent = (j - i) + (j - i === 1 ? ' set' : ' sets');
        title.appendChild(count);
        // When every set of the exercise has the same coach target, say it
        // once under the title instead of on each row.
        var targets = [];
        for (var tq = i; tq < j; tq++) targets.push(flat[tq].dataset.target || '');
        // Rows drawn from the server carry no target: they don't break it.
        var tset = targets.filter(Boolean);
        var shared = tset.length && tset.every(function(t) { return t === tset[0]; }) ? tset[0] : '';
        group.classList.toggle('shared-target', !!shared);
        group.appendChild(title);
        if (shared) {
            var cap = document.createElement('p');
            cap.className = 'group-target entry-target';
            cap.innerHTML = escapeHtml(shared).replace(/\bRIR\b/, '<abbr title="reps in reserve">RIR</abbr>');
            group.appendChild(cap);
        }
        // "Log all N": when a planned exercise has several suggested sets, the
        // common case (done as shown) is one tap instead of one ✓ per set.
        var pendingRows = [];
        for (var q = i; q < j; q++) {
            if (flat[q].classList.contains('entry-uncommitted')) pendingRows.push(flat[q]);
        }
        if (pendingRows.length > 1) {
            var all = document.createElement('button');
            all.type = 'button';
            all.className = 'group-log-all';
            all.innerHTML = '<i class="bi bi-check2-all" aria-hidden="true"></i>Log all ' + pendingRows.length;
            all.setAttribute('aria-label', 'Log all ' + pendingRows.length + ' sets of ' + name + ' as shown');
            all.addEventListener('click', armLogAll.bind(null, group, all));
            group.classList.add('has-log-all');
            group.appendChild(all);
        }
        container.insertBefore(group, first);
        for (var k = i; k < j; k++) group.appendChild(flat[k]);
        // "+ Add set" at the foot of the card: the next set of this exercise
        // without a trip back to the picker, pre-filled from the last row.
        var add = document.createElement('button');
        add.type = 'button';
        add.className = 'group-add-set';
        add.innerHTML = '<i class="bi bi-plus-lg" aria-hidden="true"></i>Add set';
        add.setAttribute('aria-label', 'Add a set of ' + name);
        add.addEventListener('click', addSetToGroup.bind(null, flat[j - 1]));
        group.appendChild(add);
        syncGroupFailures(group); // the rebuilt card keeps a grouped failure
        i = j;
    }
}

// updateLogAll re-counts a group's "Log all N" in place (no rebuild, so focus
// in another row is never disturbed) and drops it below two suggestions.
function updateLogAll(group) {
    if (!group) return;
    var btn = group.querySelector('.group-log-all');
    if (!btn) return;
    var n = group.querySelectorAll('.workout-entry.entry-uncommitted').length;
    if (n < 2) {
        btn.remove();
        group.classList.remove('has-log-all');
        return;
    }
    var name = groupExName(group);
    btn.innerHTML = '<i class="bi bi-check2-all" aria-hidden="true"></i>Log all ' + n;
    btn.setAttribute('aria-label', 'Log all ' + n + ' sets of ' + name + ' as shown');
}

// armLogAll makes "Log all" a two-tap action: the first tap names exactly
// what will be logged ("Log 3 × 18 lb?"), the second within a few seconds does
// it. One stray tap can't log the plan's numbers in place of what was lifted.
function armLogAll(group, btn) {
    if (btn.dataset.armed === '1') {
        clearTimeout(btn._disarm);
        btn.dataset.armed = '';
        logAllInGroup(group);
        return;
    }
    // Only the sets that can be logged as shown are counted; any with a
    // missing number are named separately (they'll be asked for).
    var all = Array.prototype.slice.call(group.querySelectorAll('.workout-entry.entry-uncommitted'));
    var rows = all.filter(function(r) { return !newSetProblem(r); });
    var missing = all.length - rows.length;
    // Nothing loggable as shown: ask for the numbers instead of arming "Log 0".
    if (!rows.length && all.length) {
        all.forEach(function(r) { showEntryHint(r, newSetProblem(r)); });
        // One summary for the group, as the partial Log all says it.
        var liveA = document.getElementById('reorderStatus');
        if (liveA) { liveA.textContent = ''; requestAnimationFrame(function() {
            liveA.textContent = 'Nothing logged; ' + (all.length === 1 ? '1 set needs a number.' : all.length + ' sets need a number.'); }); }
        focusMissingNumber(all[0]);
        return;
    }
    // Name what will be logged: "Log 3 @ 18 lb?" when every set shows the
    // same weight, else just the count.
    var weights = Array.prototype.map.call(rows, function(r) {
        var w = r.querySelector('input[name="weight"]');
        return w ? w.value : '';
    });
    var same = weights.every(function(w) { return w === weights[0]; }) && weights[0] !== '';
    var label = 'Log ' + rows.length + (same ? ' @ ' + weights[0] + ' lb' : ' sets') + '?' +
        (missing ? ' (' + missing + ' need' + (missing === 1 ? 's' : '') + ' a number)' : '') + ' Tap again';
    btn.dataset.armed = '1';
    btn.classList.add('is-armed');
    var narrow = window.matchMedia && window.matchMedia('(max-width: 575.98px)').matches;
    // Phones get the same facts in fewer words ("Log 3 × 15?"), in the same
    // slot, so the second tap lands where the first did.
    // Elsewhere "3 × 12" means sets × reps; this names the weight with its unit.
    var shortLabel = 'Log ' + rows.length + (same ? ' @ ' + weights[0] + ' lb' : ' sets') + '?' + (missing ? ' +' + missing + ' blank' : '');
    btn.innerHTML = (narrow ? '' : '<i class="bi bi-check2-all" aria-hidden="true"></i>') + (narrow ? shortLabel : label);
    btn.setAttribute('aria-label', label + ' to log ' + groupExName(group) + ' as shown');
    var live = document.getElementById('reorderStatus');
    if (live) live.textContent = label + ' to confirm.';
    var disarm = function() {
        clearTimeout(btn._disarm);
        document.removeEventListener('keydown', onEsc);
        btn.removeEventListener('blur', disarm);
        if (btn.dataset.armed !== '1') return;
        btn.dataset.armed = '';
        btn.classList.remove('is-armed');
        updateLogAll(group);
        if (live) live.textContent = 'Log all cancelled; nothing was logged.';
    };
    var onEsc = function(e) { if (e.key === 'Escape') disarm(); };
    // Escape, moving focus away, or 4 s of no second tap all stand it down.
    document.addEventListener('keydown', onEsc);
    btn.addEventListener('blur', disarm);
    btn._disarm = setTimeout(disarm, 4000);
}

// logAllInGroup commits every still-suggested set of one exercise, one after
// another so they land in set order, with each row's values as shown.
function logAllInGroup(group) {
    var rows = Array.prototype.slice.call(group.querySelectorAll('.workout-entry.entry-uncommitted'));
    var btn = group.querySelector('.group-log-all');
    var hadFocus = btn && btn === document.activeElement;
    // The button goes away (all logged) or hides (Retry all takes over);
    // either way focus must land somewhere useful, not on <body>.
    var settle = function() {
        if (!hadFocus) return;
        var a = document.activeElement;
        if (a && a !== document.body && document.contains(a) && a.offsetParent !== null) return;
        // refreshSetBadges may have rebuilt the groups, so look up afresh,
        // anchored on this exercise's last row: the next set to do is the
        // first one after it (further down the page), not one above.
        var anchor = rows[rows.length - 1];
        var nextRow = Array.prototype.find.call(
            document.querySelectorAll('#todayEx .workout-entry.entry-uncommitted'),
            function(r) { return anchor && (anchor.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING); });
        var nextBtn = nextRow && ((nextRow.classList.contains('voltra-set') && nextRow.querySelector('.voltra-load-btn')) ||
                                  nextRow.querySelector('.entry-confirm-btn'));
        // A set left unlogged for a missing number comes first: its field.
        // Only this exercise's sets: a set elsewhere waiting for a number
        // doesn't change this count or pull focus away from here.
        var needs = rows.filter(function(r) { return r.isConnected && r.classList.contains('entry-uncommitted') && r.querySelector('.entry-hint'); });
        if (needs.length) {
            var live = document.getElementById('reorderStatus');
            var nLogged = rows.filter(function(r) { return !!r.dataset.setId; }).length;
            var nCheck = needs.filter(function(r) { return r._bigAsk; }).length, nNum = needs.length - nCheck;
            var parts = [];
            if (nNum) parts.push(nNum + (nNum === 1 ? ' set needs a number' : ' sets need a number'));
            if (nCheck) parts.push(nCheck + (nCheck === 1 ? ' set needs a check' : ' sets need a check'));
            if (live) { live.textContent = ''; var msg = nLogged + ' logged; ' + parts.join(' and ') + '.';
                        requestAnimationFrame(function() { live.textContent = msg; }); }
            if (needs[0]._bigAsk) {
                var hintT = (needs[0].querySelector('.entry-hint') || {}).textContent || '';
                var wf = needs[0].querySelector(/ reps /.test(hintT) ? 'input[name="reps"]' : /added/.test(hintT) ? 'input[name="added_weight"]' : 'input[name="weight"]');
                if (wf) wf.focus();
            }
            else focusMissingNumber(needs[0]);
            return;
        }
        var to = document.querySelector('#todayEx .group-error .entry-error-retry, #todayEx .entry-save-failed .entry-error-retry') ||
                 nextBtn ||
                 document.querySelector('#todayEx .is-next') ||
                 document.querySelector('#todayEx .group-add-set');
        if (to) { to.focus({ preventScroll: true }); var tr = to.getBoundingClientRect(); if (tr.top < 80 || tr.bottom > window.innerHeight - 120) to.scrollIntoView({ block: 'center' }); }
    };
    // An idle tab past midnight moves to the new day first, and the batch
    // stops there (the rows it was asked about aren't on screen any more).
    var shownL = (document.getElementById('formDate') || {}).value || '';
    if (typeof followCalendar === 'function' && shownL && shownL !== localDateStr(new Date())) {
        followCalendar();
        if (((document.getElementById('formDate') || {}).value || '') !== shownL) {
            var liveL = document.getElementById('reorderStatus');
            if (liveL) { liveL.textContent = ''; requestAnimationFrame(function() { liveL.textContent = 'It\'s a new day: showing today. Nothing was logged.'; }); }
            var hL = document.getElementById('workoutLogTitle');
            if (hL) { hL.setAttribute('tabindex', '-1'); hL.focus({ preventScroll: true }); }
            return;
        }
    }
    _inLogAll = true;
    rows.reduce(function(p, row) {
        return p.then(function() { return commitUncommittedEntry(row); });
    }, Promise.resolve()).then(function() { _inLogAll = false; }, function() { _inLogAll = false; }).then(function() {
        // All of them in: say so (replacing the "tap again" prompt).
        if (rows.length && rows.every(function(r) { return !!r.dataset.setId; })) {
            var liveA = document.getElementById('reorderStatus');
            var msgA = rows.length === 1 ? '1 set logged.' : rows.length + ' sets logged.';
            if (liveA) { liveA.textContent = ''; requestAnimationFrame(function() { liveA.textContent = msgA; }); }
        }
    }).then(function() {
        refreshSetBadges();
        refreshWeekStreak();
        settle();
    }, settle);
}

// addSetToGroup appends another set of the same exercise after `last`,
// carrying its weight and reps forward (autofill may refine them from the
// matching set last time), and focuses the new row's reps field.
function addSetToGroup(last) {
    var nameEl = last.querySelector('input[data-exname]');
    if (!nameEl) return;
    var w = (last.querySelector('input[name="weight"]') || {}).value || '';
    var r = (last.querySelector('input[name="reps"]') || {}).value || '';
    // The set above's numbers (what's being done today), not last
    // session's auto-fill.
    // (The target without its " · last …" part: addExercise adds that.)
    var entry = addExercise(nameEl.value, w, r, last.dataset.exerciseColor, true, undefined,
        { target: String(last.dataset.target || '').replace(/ · last [^·]*$/, ''), keepWeight: w !== '', keepReps: r !== '' });
    var reps = entry && entry.querySelector('input[name="reps"]');
    if (reps) reps.focus({preventScroll: false});
}

// moveGroupBy moves an exercise block one place up (-1) or down (+1) for the
// keyboard path of reordering, then saves the order like a drop does and
// announces the new position.
function moveGroupBy(group, dir) {
    var groups = Array.prototype.slice.call(document.querySelectorAll('#todayEx > .workout-entry-group'));
    var idx = groups.indexOf(group);
    var to = idx + dir;
    if (idx < 0 || to < 0 || to >= groups.length) return;
    var name = groupExName(group);
    if (dir < 0) group.parentNode.insertBefore(group, groups[to]);
    else group.parentNode.insertBefore(group, groups[to].nextSibling);
    refreshSetBadges();
    refreshIdleStatus();
    persistOrder();
    var live = document.getElementById('reorderStatus');
    if (live) live.textContent = name + ' moved to position ' + (to + 1) + ' of ' + groups.length + '.';
    // refreshSetBadges rebuilt the grips; put focus back on this one.
    var again = Array.prototype.slice.call(document.querySelectorAll('#todayEx > .workout-entry-group'))[to];
    var grip = again && again.querySelector('.group-drag-handle');
    if (grip) grip.focus();
}

function updateEmptyState() {
    var hasEntries = document.getElementById('todayEx').children.length > 0;
    document.getElementById('emptyState').style.display = hasEntries ? 'none' : '';
    refreshIdleStatus();
}

// setDateButton labels the date chip: a short form on a phone so the date
// never truncates mid-word, the full friendly form from sm up.
function setDateButton(date) {
    // The log's heading and the Today button follow the viewed day: "Today's
    // workout" only when it is today, and Today reads as "you are here".
    var isToday = date === localDateStr(new Date());
    var head = document.getElementById('workoutLogTitle');
    if (head) head.textContent = isToday ? "Today's workout" : fmtDate(date) + ' workout';
    var tb = document.getElementById('todayBtn');
    if (tb) {
        tb.classList.toggle('is-on-today', isToday);
        if (isToday) tb.setAttribute('aria-current', 'date'); else tb.removeAttribute('aria-current');
    }
    var btn = document.getElementById('dateDisplayBtn');
    if (!btn) return;
    var sd = parseDateStr(date);
    var short = DAY_SHORT[sd.getDay()] + ', ' + MONTH_SHORT[sd.getMonth()] + ' ' + sd.getDate();
    btn.innerHTML = '<span class="d-sm-none">' + escapeHtml(short) + '</span>' +
        '<span class="d-none d-sm-inline">' + escapeHtml(formatFriendlyDate(date)) + '</span>';
    btn.setAttribute('aria-label', 'Viewing ' + formatFriendlyDate(date) + '. Pick a date');
}

// Format a YYYY-MM-DD string as e.g. "Friday, May 1st 2026".
function formatFriendlyDate(dateStr) {
    // Parse as local date by splitting manually (avoids UTC shift).
    var parts = dateStr.split('-');
    var d = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
    // "Tuesday, November 24", with ", 2025" only for another year.
    var weekday = DAY_LONG[d.getDay()];
    var month   = MONTH_LONG[d.getMonth()];
    var year    = d.getFullYear();
    return weekday + ', ' + month + ' ' + d.getDate() +
        (year !== new Date().getFullYear() ? ', ' + year : '');
}

function setFormContent(sets, date) {
    // A pending undoable delete belongs to the day being left; commit it
    // before the log is rebuilt for another day.
    commitPendingDelete();
    window.sessionStorage.setItem("today", date);
    // Remember whether this was the real today when chosen, so a tab left
    // open overnight follows the calendar instead of logging to yesterday.
    // (A day the tab is only staying on past midnight keeps following.)
    window.sessionStorage.setItem("todayWasLive", (date === localDateStr(new Date()) || date === _stayingOnDay) ? '1' : '');
    if (date !== _stayingOnDay) _stayingOnDay = '';
    today = date;
    // The log on screen is now this day's (the completed summary counts it,
    // even when it's empty, rather than the sets loaded with the page).
    var logEl0 = document.getElementById('todayEx');
    if (logEl0) logEl0.dataset.drawnFor = date;
    syncLeftUnsaved(date);
    // A message about the day being left mustn't linger for the next one.
    var liveMsg = document.getElementById('reorderStatus');
    if (liveMsg) liveMsg.textContent = '';
    document.getElementById('todayEx').innerHTML = "";
    updateEmptyState();
    document.getElementById("formDate").value = date;
    document.getElementById("realDate").value = date;
    setDateButton(date);

    // Mark the matching "Last 7 days" dot as selected (if the date is in range).
    document.querySelectorAll('.week-dot-item').forEach(function(it) {
        var on = it.getAttribute('data-date') === date;
        it.classList.toggle('is-selected', on);
        if (on) it.setAttribute('aria-current', 'date'); else it.removeAttribute('aria-current');
    });

    // Re-resolve the plan header for this date: a completed day freezes on the
    // session that was marked done; an uncompleted day shows the cursor's
    // next-up session. Defined in the page's inline queue script; guarded so a
    // freestyle page (no plan header) is a no-op.
    if (typeof renderPlanForDate === 'function') renderPlanForDate(date);

    if (sets) {
        var daySets = [];
        for (var i = 0; i < sets.length; i++) {
            if (sets[i].Date == date) daySets.push(sets[i]);
        }
        // Render grouped by exercise, in set order — never in raw
        // position/insertion order. The stored order is whatever order rows
        // happened to be written (append-to-bottom adds, the whole-day
        // rewrite save, or live sidecar detections), which interleaves a day's
        // exercises (Bench 1, Incline 1, Bench 2, …). groupSetsByExercise
        // makes the render deterministic and independent of that.
        daySets = groupSetsByExercise(daySets);
        for (var j = 0; j < daySets.length; j++) {
            var s = daySets[j];
            // fromPicker=false: loading saved data, no auto-fill override
            addExercise(s.Name, s.Weight, s.Reps, s.WorkoutColor, false, s.Note, {
                id:          s.ID,
                source:      s.Source,
                pending:     s.Pending,
                confidence:  s.Confidence,
                addedWeight: s.AddedWeight,
            });
        }
    }

    // Re-add any uncommitted prefill rows (picker/scaffold adds, and edited-but-
    // unconfirmed rows) mirrored for this day, so a reload — Mark-complete, day
    // change, or a backgrounded phone tab reloading — no longer silently drops
    // exercises the athlete added but hadn't yet confirmed.
    restoreUncommittedPrefills(date);
    // Re-mark any set on this day whose delete failed (the redraw made a
    // fresh row for it), and banner the ones on other days.
    syncFailedDeletes();
    // A "Saving…" left from the day before is re-derived for this one (it
    // stays while writes are still out).
    settleSaveStatus();
    if (typeof voltraApplyNotLoaded === 'function') voltraApplyNotLoaded(true);
}

// groupSetsByExercise returns the day's sets reordered so every set of one
// exercise is contiguous, preserving (a) the order exercises first appear and
// (b) each exercise's own set order. This is a stable group-by-name: a day
// whose rows are already grouped is returned unchanged, and a day that was
// deliberately reordered keeps its per-exercise sequence. Keyed through a Map
// so a free-text exercise name (including "__proto__") can't collide with
// Object.prototype. Pure — returns a new array, leaves window._allSets (and so
// the auto-fill "k-th set" lookup, which reads stored order) untouched.
function groupSetsByExercise(sets) {
    var buckets = new Map(); // name -> [sets]; Map iterates in first-seen order
    (sets || []).forEach(function(s) {
        var key = s.Name;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(s);
    });
    var out = [];
    buckets.forEach(function(arr) {
        arr.forEach(function(s) { out.push(s); });
    });
    return out;
}

// findEntryByServerId returns the DOM entry for a given server-side set id.
function findEntryByServerId(sid) {
    return document.querySelector('.workout-entry[data-set-id="' + sid + '"]');
}

// Whether any input inside the entry currently has focus. SSE updates are
// skipped on focused entries so the user's typing isn't clobbered.
function entryHasFocus(entry) {
    return entry.contains(document.activeElement);
}

// openSetsStream subscribes to SSE for set lifecycle events. Only called when
// CVAutoLog is on. Events for other dates are ignored. Events that match a
// row already in the DOM (own writes echoed back) are deduplicated by id.
function openSetsStream() {
    subscribeSetEvents({
    // Back after the stream was down (a PUMP restart): read the day again.
    reopen: function() { if (window._autoLog && today) syncDayFromServer(today); },
    add: function(e) {
        if (!e.set || e.date !== today) return;
        if (findEntryByServerId(e.id)) return; // already present (our own write echoed back)
        addExercise(
            e.set.Name, e.set.Weight, e.set.Reps, e.set.WorkoutColor,
            false, e.set.Note,
            {id: e.id, source: e.set.Source, pending: e.set.Pending, confidence: e.set.Confidence, addedWeight: e.set.AddedWeight}
        );
    },

    update: function(e) {
        if (!e.set || e.date !== today) return;
        var entry = findEntryByServerId(e.id);
        if (!entry) return;
        if (entryHasFocus(entry)) return; // user is editing — don't clobber
        // Refresh the visible fields and pending state. Easier than diffing:
        // mutate inputs and toggle the pending banner / buttons.
        var w = entry.querySelector('input[name="weight"]');
        var r = entry.querySelector('input[name="reps"]');
        var n = entry.querySelector('.entry-note-input');
        if (w) w.value = e.set.Weight;
        if (r) r.value = e.set.Reps;
        if (n) { n.value = e.set.Note || ''; renderNote(entry, n.value); }
        var wasPending = entry.dataset.pending === 'true';
        var isPending  = !!e.set.Pending;
        if (wasPending !== isPending) {
            // Re-render the entry by replacing it. Easier than surgically
            // swapping confirm/reject buttons for a delete button.
            // Re-adds via addExercise's append-to-bottom; order may shift
            // to bottom. Single-user gym: ordering is forgivable here.
            entry.remove();
            addExercise(
                e.set.Name, e.set.Weight, e.set.Reps, e.set.WorkoutColor,
                false, e.set.Note,
                {id: e.id, source: e.set.Source, pending: isPending, confidence: e.set.Confidence, addedWeight: e.set.AddedWeight}
            );
        }
    },

    "delete": function(e) {
        forgetSavedSet(e.id);
        var entry = findEntryByServerId(e.id);
        if (entry) {
            entry.remove();
            updateEmptyState();
            refreshSetBadges();
        }
    },

    bulk: function(e) {
        if (e.date !== today) return;
        // Re-fetch all sets and re-render the day.
        fetch('/api/sets').then(function(r) { return r.json(); }).then(function(sets) {
            window._allSets = sets || [];
            setFormContent(window._allSets, today);
        });
    },
    });
}

// syncDayFromServer fetches `date`'s sets and, if they differ from what the
// page holds, replaces the page's copy of that day and re-renders it (still
// on that day). Uncommitted suggestions survive the re-render through the
// prefill store. Failure is silent: the memory copy is already on screen.
function syncDayFromServer(date, tries) {
    tries = tries || 0;
    var seq0 = _writeSeq;
    // Something on the page is still to be sent (a change waiting on the
    // autosave timer, a dirty row, an open Undo): a redraw now would throw
    // it away. Send what's waiting and ask again once it has gone out.
    var shownS = (document.getElementById('formDate') || {}).value || '';
    if (shownS === date && (_saveTimer || _pendingDelete || document.querySelector('#todayEx .workout-entry[data-dirty="true"]:not(.entry-save-failed)'))) {
        if (_saveTimer && typeof flushPendingSave === 'function') flushPendingSave();
        if (tries < 75) setTimeout(function() { syncDayFromServer(date, tries + 1); }, 800);
        return;
    }
    if (_writesInFlight > 0) {
        if (tries < 75) setTimeout(function() { syncDayFromServer(date, tries + 1); }, 800);
        return;
    }
    fetch('/api/sets?date=' + encodeURIComponent(date))
        .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function(daySets) {
            daySets = daySets || [];
            // A write went out while this was in flight: stale, ask again.
            if (_writeSeq !== seq0 || _writesInFlight > 0) {
                if (tries < 75) setTimeout(function() { syncDayFromServer(date, tries + 1); }, 800);
                return;
            }
            // Kept (unsaved) edits go back on top of the redraw
            // (restoreFailedEdits runs from setFormContent), so the server's
            // copy is merged under them rather than skipped.
            var sig = function(list) {
                return list.filter(function(x) { return x.Date === date; })
                    // (Pending as a boolean: a set this page made has none.)
                    .map(function(x) { return [x.ID, x.Name, x.Weight, x.Reps, x.AddedWeight, x.Note, !!x.Pending].join('|'); })
                    .sort().join('\n');
            };
            _syncedDays[date] = true;
            if (sig(daySets) === sig(window._allSets || [])) {
                resolveRemovedCreates(date);
                // The server agrees with what's drawn: a suggestion kept from a
                // save that was out at a reload has been checked against it.
                var shown = (document.getElementById('formDate') || {}).value || '';
                if (shown === date && document.querySelector('#todayEx [data-was-saving]')) {
                    document.querySelectorAll('#todayEx [data-was-saving]').forEach(function(r) { delete r.dataset.wasSaving; });
                    persistUncommittedPrefills();
                }
                return;
            }
            var rest = (window._allSets || []).filter(function(x) { return x.Date !== date; });
            window._allSets = rest.concat(daySets);
            resolveRemovedCreates(date);
            if (today !== date) return; // the athlete has moved on already
            var ae = document.activeElement;
            if (ae && ae.closest && ae.closest('#todayEx')) return; // don't redraw under someone mid-edit
            setFormContent(window._allSets, date);
            refreshWeekStreak();
        })
        .catch(function() {});
}

// showDayLoading reflects the target date immediately and shows a transient
// note, so navigating to an older day doesn't flash as an empty "rest day"
// while that day's sets are being fetched.
function showDayLoading(date) {
    document.getElementById("formDate").value = date;
    document.getElementById("realDate").value = date;
    setDateButton(date);
    var container = document.getElementById('todayEx');
    if (container) container.innerHTML =
        '<div class="day-load-msg text-body-secondary p-3">Loading…</div>';
    var empty = document.getElementById('emptyState');
    if (empty) empty.style.display = 'none';
}

// navigateToDate renders the workout view for `date`. The initial page load
// only ships sets within the display window (window._displayCutoff..today), so
// a day older than the cutoff is otherwise blank even though its sets exist
// server-side. Those days are fetched on demand and merged into _allSets;
// in-window days render instantly from memory.
// unsavedOnPage counts what a day change would drop: rows whose save failed,
// plus a whole-page failure (banner up) as one change.
function unsavedOnPage() {
    // Failed sets and edits are kept for their day (prefill store, failed
    // edits store), so leaving loses nothing for them; only a page-level
    // failure (a new order) would be lost.
    var n = 0;
    var banner = document.getElementById('saveErrorBanner');
    // A failed delete loses nothing by leaving (the set is still logged and
    // the failure follows to the next day), so only real unsaved work counts.
    // Likewise a plan that didn't advance: the sets are saved and Mark
    // complete can simply be done again.
    if (!n && banner && !banner.hidden && !/delet|advance/i.test(_pageFailLabel)) n = 1;
    return n;
}

// unsavedLeaveText says what leaving would lose: failed sets by count, or a
// page-level failure (e.g. the new exercise order) in its own words.
function unsavedLeaveText(n) {
    var rows = document.querySelectorAll('#todayEx .entry-save-failed').length;
    var banner = document.getElementById('saveErrorBanner');
    // Failed deletes and a plan that didn't advance lose nothing by leaving.
    var page = banner && !banner.hidden && !/delet|advance/i.test(_pageFailLabel) ? (_pageFailLabel || 'A change on this day isn\'t saved') : '';
    var parts = [];
    if (rows) parts.push(rows === 1 ? '1 set on this day isn\'t saved' : rows + ' sets on this day aren\'t saved');
    if (page) parts.push(rows ? page.charAt(0).toLowerCase() + page.slice(1) : page);
    return (parts.join(', and ') || 'Something on this day isn\'t saved') + '.' +
        ' If you leave, it\'s lost' + (rows ? ' (the unsaved sets are kept with Retry)' : '') + '. Stay to retry.';
}

function navigateToDate(date, flushed) {
    if (!date) date = todayStr();
    // An edit still waiting to save goes first; then the day change (which,
    // if it failed, sees the failed row like any other).
    var ae0 = document.activeElement, log0 = document.getElementById('todayEx');
    if (ae0 && log0 && log0.contains(ae0) && typeof ae0.blur === 'function') ae0.blur();
    // Sent (and kept for its day) before the redraw; no wait for the reply.
    if (!flushed) flushPendingSave();
    // Finish any edit in the log first: its blur saves the suggestion under
    // the day it belongs to, not the one about to be shown.
    var ae = document.activeElement, logEl = document.getElementById('todayEx');
    if (ae && logEl && logEl.contains(ae) && typeof ae.blur === 'function') ae.blur();
    var unsaved = unsavedOnPage();
    var here = (document.getElementById('formDate') || {}).value;
    // Re-selecting the day already shown would re-draw it from memory and
    // drop the failed rows with their Retry; there's nothing to navigate to.
    if (unsaved && date === here) { showSaveFailure(); return; }
    // Failed sets and edits aren't lost by leaving: they're kept for this day
    // and come back with their Retry. So no "lose your changes" warning for
    // them; the day shown next says this one still has unsaved sets.
    var failedRowsHere = document.querySelectorAll('#todayEx .entry-save-failed').length;
    var bannerEl = document.getElementById('saveErrorBanner');
    var pageFail = bannerEl && !bannerEl.hidden && _pageFailLabel && !/delet|advance/i.test(_pageFailLabel);
    if (date !== here && failedRowsHere) {
        var editsHere = document.querySelectorAll('#todayEx .entry-save-failed:not(.entry-uncommitted):not(.entry-delete-failed)').length;
        setLeftUnsaved({ day: here, sets: failedRowsHere - editsHere, changes: editsHere });
    }
    if (!unsaved && date !== here) { goToDate(date); return; }
    if (unsaved && date !== here && typeof pumpConfirm === 'function') {
        // Leaving re-draws the log from the server, so a failed save on this
        // day would quietly disappear (and its Retry would point at nothing).
        pumpConfirm({
            title: 'Leave with unsaved changes?',
            body: unsavedLeaveText(unsaved),
            ok: 'Leave anyway',
            cancel: 'Stay',
            danger: true,
        }).then(function(ok) {
            if (!ok) {
                var rd = document.getElementById('realDate');
                if (rd && here) rd.value = here;
                showSaveFailure();
                return;
            }
            // Drop the failure state with the rows it described.
            showSaveError('');
            setRetryAction(null);
            var bar = document.getElementById('barSaveError');
            if (bar) bar.hidden = true;
            var s = document.getElementById('saveStatus');
            if (s) { s.className = 'save-status'; s.textContent = ''; }
            goToDate(date);
        });
        return;
    }
    goToDate(date);
}

function goToDate(date) {
    // Suggested sets edited but not ✓'d stay suggestions: they're kept in the
    // per-day prefill store and come back (with their typed numbers) when this
    // day is shown again (setFormContent → restoreUncommittedPrefills). A day
    // change used to log them silently, which recorded sets not yet done.
    if (window._autoLog) persistUncommittedPrefills();
    var cutoff = window._displayCutoff;
    // String compare on YYYY-MM-DD — same reason as elsewhere, avoids the
    // UTC-parse day shift. No cutoff (shouldn't happen) → treat as in-window.
    if (!cutoff || date >= cutoff) {
        setFormContent(window._allSets, date);
        // In autolog mode sets are written one at a time (✓, edits, sidecars),
        // so the page's copy of a day can trail the server. Draw from memory
        // at once, then reconcile against the server's copy of the day.
        if (window._autoLog) syncDayFromServer(date);
        return;
    }
    showDayLoading(date);
    fetch('/api/sets?date=' + encodeURIComponent(date))
        .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function(daySets) {
            daySets = daySets || [];
            // Drop any rows already held for this date, then add the fetched
            // ones, so a re-visit stays consistent with the server.
            var merged = (window._allSets || []).filter(function(s) { return s.Date !== date; });
            window._allSets = merged.concat(daySets);
            setFormContent(window._allSets, date);
        })
        .catch(function() {
            // Don't wipe to a misleading empty "rest day" on a load failure —
            // say so, and let the user retry by re-navigating.
            var container = document.getElementById('todayEx');
            if (container) container.innerHTML =
                '<div class="day-load-msg text-danger p-3">Could not load this day — check your connection and try again.</div>';
        });
}

// sessionInProgress: a set was logged in the last 3 hours, i.e. a workout
// that may have run past midnight. Such a workout stays on its day.
function sessionInProgress() {
    var lastLog = 0;
    try { lastLog = parseInt(window.sessionStorage.getItem('pumpLastLogAt') || '0', 10); } catch (_) {}
    return !!lastLog && Date.now() - lastLog < 3 * 3600 * 1000;
}
// _stayingOnDay names the day a tab that was on "today" is staying on past
// midnight (session in progress, or unsaved work); while set, it keeps
// following the calendar once that stops being true.
var _stayingOnDay = '';

function setFormDate(sets) {
    var date = window.sessionStorage.getItem("today");
    var now = localDateStr(new Date());
    // Viewing "today" yesterday means viewing today now (a stored day is only
    // kept if it was chosen as a specific other day), unless the workout on
    // it is still going on (same rule as followCalendar).
    if (!date) date = now;
    else if (window.sessionStorage.getItem("todayWasLive") === '1' && date !== now) {
        if (sessionInProgress()) _stayingOnDay = date; else date = now;
    }
    // Route through navigateToDate so reloading while viewing an out-of-window
    // day fetches it rather than showing it empty.
    navigateToDate(date);
}

// followCalendar: when the tab comes back into view (a phone unlocked in the
// gym the next morning), a page that was on today moves to the new today;
// any other day just has its "Today" labels re-evaluated.
var _lastLogInputAt = 0;
// A follow skipped under an open dialog happens once it closes.
document.addEventListener('hidden.bs.modal', function() { setTimeout(followCalendar, 0); });
document.addEventListener('input', function(e) {
    if (e.target && e.target.closest && e.target.closest('#todayEx')) _lastLogInputAt = Date.now();
});
document.addEventListener('focusout', function(e) {
    if (!e.target || !e.target.closest || !e.target.closest('#todayEx')) return;
    // Focus moving to another control (Mark complete, a date) is a tap on
    // it: don't move the page under that tap.
    if (e.relatedTarget) return;
    // After the blur's own save has queued, and only once focus has left the log.
    setTimeout(function() {
        var ae = document.activeElement, logEl = document.getElementById('todayEx');
        if (ae && logEl && logEl.contains(ae)) return;
        followCalendar();
    }, 0);
});

function followCalendar() {
    // Never under an open dialog: it describes the day on screen.
    if (document.querySelector('.modal.show')) return;
    var shown = (document.getElementById('formDate') || {}).value;
    var now = localDateStr(new Date());
    if (!shown || shown === now) return;
    // The week strip's "today" moved too.
    if (typeof refreshWeekStreak === 'function') refreshWeekStreak();
    if (window.sessionStorage.getItem("todayWasLive") !== '1') { setDateButton(shown); return; }
    // Stay on the old day while there's unsaved work on it or the workout on
    // it is still going (a set logged in the last 3 hours); the labels update
    // so the page says which day it is. Once neither holds (the next
    // morning), it follows the calendar again.
    // An edit in progress (a focused field in the log, typed in within the
    // last 30 minutes) holds the day too; a field left focused overnight
    // doesn't. When the edit ends the calendar is checked again (focusout).
    var editing = document.activeElement && document.activeElement.closest &&
        document.activeElement.closest('#todayEx .workout-entry') && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName) &&
        Date.now() - _lastLogInputAt < 30 * 60 * 1000;
    if (unsavedOnPage() || document.querySelector('#todayEx .entry-save-failed') || sessionInProgress() || editing) {
        _stayingOnDay = shown;
        setDateButton(shown);
        return;
    }
    _stayingOnDay = '';
    navigateToDate(now);
}
document.addEventListener('visibilitychange', function() { if (!document.hidden) followCalendar(); });
// A page left on screen over midnight moves on too (the rules above still
// hold it on a workout that's going), and Voltra rows repaint for the day.
setInterval(function() {
    if (document.hidden) return;
    followCalendar();
    if (typeof voltraPaintAll === 'function') voltraPaintAll();
}, 60000);
window.addEventListener('focus', followCalendar);
window.addEventListener('pageshow', followCalendar);

function goToToday() {
    // Compute the live local date rather than window._serverDate: that value is
    // rendered server-side at page load, so a phone left open across midnight
    // would otherwise send "Today" to yesterday. en-CA gives YYYY-MM-DD.
    var date = localDateStr(new Date());
    navigateToDate(date);
}


function moveDayLeftRight(where, sets) {
    var dateStr = document.getElementById("realDate").value;
    var year  = dateStr.substring(0, 4);
    var month = dateStr.substring(5, 7);
    var day   = dateStr.substring(8, 10);
    var date  = new Date(year, month - 1, day);
    date.setDate(date.getDate() + parseInt(where));
    var newDate = localDateStr(date);
    // navigateToDate fetches the day if it predates the loaded window; `sets`
    // is kept for the call-site signature but navigateToDate reads _allSets.
    navigateToDate(newDate);
}

// chipClick: a group chip is a toggle; tapping the open group again closes
// it (this replaced a separate "back to groups" arrow beside the filter).
function chipClick(gr) {
    window._userPickedGroup = true;
    if (window._selectedGroup === gr) clearGroup(); else selectGroup(gr);
}

function selectGroup(gr) {
    window._selectedGroup = gr;

    document.querySelectorAll('.group-chip').forEach(function(chip) {
        var on = chip.getAttribute('data-group') === gr;
        chip.classList.toggle('active', on);
        chip.setAttribute('aria-pressed', on ? 'true' : 'false');
    });

    var header = document.getElementById('groupHeader');
    var noGroup = document.getElementById('noGroupState');
    var searchInput = document.getElementById('exSearch');
    if (header) {
        header.style.display = 'flex';
        document.getElementById('groupHeaderName').textContent = gr;
    }
    if (noGroup) noGroup.style.display = 'none';
    if (searchInput) searchInput.value = '';

    document.querySelectorAll('.exercise-item').forEach(function(item) {
        item.style.display = item.getAttribute('data-group') === gr ? '' : 'none';
    });
}

function clearGroup() {
    // Back hides the header that holds the focused button; send focus to the
    // chip of the group being closed so it never falls to <body>.
    var was = window._selectedGroup;
    var backHadFocus = document.activeElement && document.activeElement.closest &&
        document.activeElement.closest('#groupHeader');
    window._selectedGroup = null;

    document.querySelectorAll('.group-chip').forEach(function(chip) {
        chip.classList.remove('active');
        chip.setAttribute('aria-pressed', 'false');
    });

    var header = document.getElementById('groupHeader');
    var noGroup = document.getElementById('noGroupState');
    if (header) header.style.display = 'none';
    if (noGroup) noGroup.style.display = '';
    document.querySelectorAll('.exercise-item').forEach(function(item) {
        item.style.display = 'none';
    });
    if (backHadFocus) {
        var chip = (was && document.querySelector('.group-chip[data-group="' + CSS.escape(was) + '"]')) ||
            document.querySelector('.group-chip');
        if (chip) chip.focus();
    }
}

function renderWeekStreak(sets) {
    var el = document.getElementById('weekStreak');
    if (!el) return;
    var today = new Date();
    var dayLetters = ['S','M','T','W','T','F','S'];
    var activeCount = 0;
    var items = [];
    for (var i = 6; i >= 0; i--) {
        var d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
        var dateStr = localDateStr(d);
        var isToday = i === 0;
        var hasWorkout = sets && sets.some(function(s) { return s.Date === dateStr; });
        if (hasWorkout) activeCount++;
        items.push({ label: dayLetters[d.getDay()], active: hasWorkout, today: isToday, date: dateStr });
    }
    var dayNames = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    var dotsHtml = items.map(function(item) {
        var dotCls = 'week-dot' + (item.active ? ' has-workout' : '') + (item.today ? ' is-today' : '');
        var lblCls = 'week-dot-label' + (item.today ? ' is-today' : '');
        var d = parseDateStr(item.date);
        // Spoken + hover text carries the state, so it never rides on colour
        // alone; trained days also show a check inside the dot.
        var desc = dayNames[d.getDay()] + ' ' + (MONTH_SHORT[d.getMonth()] + ' ' + d.getDate()) +
            (item.today ? ' (today)' : '') + ' — ' + (item.active ? 'trained' : 'rest day');
        // Click a day to jump the workout view to it (same path as prev/next).
        // Re-renders (every add/remove) keep the viewed day marked; the
        // module-level `today` (viewed date) is shadowed by the Date above.
        var sel = item.date === window.today ? ' is-selected' : '';
        var cur = item.date === window.today ? ' aria-current="date"' : '';
        // A real button: Enter and Space come for free, no hand-rolled keys.
        return '<button type="button" class="week-dot-item' + sel + '"' + cur + ' title="' + desc + '" aria-label="' + desc + '. Go to this day."' +
            ' data-date="' + item.date + '"' +
            ' onclick="navigateToDate(\'' + item.date + '\')">' +
            '<span class="' + dotCls + '">' + (item.active ? '<i class="bi bi-check-lg" aria-hidden="true"></i>' : '') + '</span>' +
            '<span class="' + lblCls + '" aria-hidden="true">' + item.label + '</span></button>';
    }).join('');
    el.innerHTML = '<div class="panel week-streak-panel"><div class="week-streak-inner">' +
        '<h2 class="week-streak-title">Last 7 days</h2>' +
        '<div class="week-dots">' + dotsHtml + '</div>' +
        '<span class="week-streak-count"><strong>' + activeCount + '</strong><span class="week-streak-of"> / 7</span></span>' +
        '</div></div>';
}

// normalizeExName folds the spellings and punctuation the catalog mixes, so a
// search finds an exercise however it was typed: "dumbbell" and "dumbell" are
// the same word, and "ez curl" matches "EZ-Curl".
function normalizeExName(s) {
    return String(s || '').toLowerCase()
        .replace(/dumbbell/g, 'dumbell')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

// filterExercises narrows the picker as the athlete types. A query searches
// EVERY group, not just the open one, so an exercise is never out of reach
// because it sits under a different chip; each word must appear in the name.
// An empty query returns to the selected group's list.
function filterExercises() {
    var query = normalizeExName(document.getElementById('exSearch').value);
    var gr = window._selectedGroup;
    var words = query ? query.split(' ') : [];

    document.querySelectorAll('.exercise-item').forEach(function(item) {
        var show;
        if (words.length) {
            var name = normalizeExName(item.getAttribute('data-name'));
            show = words.every(function(w) { return name.indexOf(w) !== -1; });
        } else {
            show = item.getAttribute('data-group') === gr;
        }
        item.style.display = show ? '' : 'none';
    });
}

