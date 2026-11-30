// autosave.js: the one save model for edit forms (Settings preferences, the
// exercise edit page). Each change posts the whole form with fetch and
// Accept: application/json; the outcome is reported on a small line under the
// changed field, with the overall state in an optional header.
//
//   pumpAutosave({
//     form,                 // the <form>; posts to form.action
//     status, retry,        // optional header status <span> and Retry button
//     rowSelector,          // a field's row (default '.settings-row')
//     debounce,             // selector of fields saved after a typing pause
//     validate(api),        // optional; return false to block the save (use
//                           // api.fieldError / api.clearFieldError)
//     intercept(target),    // optional; return a Promise<boolean> to gate a
//                           // change (e.g. a confirm), or null to save at once
//     onSaved(json),        // optional; the server's JSON on success
//   }) → api
//
// Also exported for other editors on these pages: pumpWhyFailed(err),
// pumpInlineNote(el, kind, text, onRetry, busy), pumpNewNote().
(function () {
    'use strict';

    // pumpWhyFailed explains a failed save in the workout page's words
    // (index.js saveFailureWhy), worded for settings and edit forms. The
    // server's own reason, when it sent one, wins.
    function whyFailed(err) {
        if (navigator.onLine === false) return "You're offline; retry once you're back online.";
        var m = err && /HTTP (\d+)/.exec(String(err.message || err));
        // The server's own words only for a 4xx (a validation reason); a 5xx
        // body can be a raw internal error, so it gets the mapped wording.
        if (err && err.serverMsg && !(m && +m[1] >= 500)) return err.serverMsg;
        if (m) {
            var code = +m[1];
            if (code === 400 || code === 422) return "PUMP couldn't accept that value; check it, then retry.";
            if (code === 404) return 'That item no longer exists; reload the page to see the current list.';
            if (code === 409) return 'That already exists or changed on another device; reload the page, then retry.';
            if (code === 401 || code === 403) return "You're signed out or not allowed to do that; reload the page to sign in again.";
            if (code >= 500) return 'PUMP had a problem saving it; retry in a moment.';
            return 'PUMP turned it down (error ' + code + ').';
        }
        return "Couldn't reach PUMP; check the connection and retry.";
    }
    // A 4xx (other than 408/429) is about the value itself: resending the same
    // thing can't help, so those failures get no Retry.
    function retryable(err) {
        var m = err && /HTTP (\d+)/.exec(String(err.message || err));
        if (!m) return true;
        var code = +m[1];
        return !(code >= 400 && code < 500 && code !== 408 && code !== 429);
    }

    // pumpInlineNote fills a status line under the control it reports on:
    // text, plus an optional Retry button. kind is 'ok' | 'err' | ''. The line
    // is a polite live region. Its span and Retry are reused across updates, so
    // a Retry that was just pressed keeps its element (and focus) through
    // "Saving…", marked aria-disabled while busy instead of hidden.
    function inlineNote(el, kind, text, onRetry, busy) {
        if (!el) return;
        el.className = 'inline-save small' + (kind ? ' is-' + kind : '');
        el.hidden = !text;
        var span = el.querySelector('.inline-save-msg');
        if (!span) { span = document.createElement('span'); span.className = 'inline-save-msg'; el.prepend(span); }
        span.textContent = text || '';
        var b = el.querySelector('.inline-save-retry');
        if (onRetry && text) {
            if (!b) {
                b = document.createElement('button');
                b.type = 'button';
                b.className = 'btn btn-sm btn-outline-secondary inline-save-retry';
                b.textContent = 'Retry';
                b.addEventListener('click', function () {
                    if (b.getAttribute('aria-disabled') === 'true') return;
                    if (el._retry) el._retry(b);
                });
                el.appendChild(b);
            }
            el._retry = onRetry;
            if (busy) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled');
        } else if (b) {
            b.remove();
            el._retry = null;
        }
    }
    function newNote() {
        var el = document.createElement('div');
        el.setAttribute('role', 'status');
        el.className = 'inline-save small';
        el.hidden = true;
        return el;
    }

    function pumpAutosave(o) {
        var form = o.form, status = o.status, retry = o.retry;
        var rowSel = o.rowSelector || '.settings-row';
        var debounceSel = o.debounce || 'input[type="text"], input[type="number"], input[type="url"], textarea';
        var inFlight = false, again = false, debounce = null;
        // lastSent: the body of the last save that was sent (or succeeded).
        // An identical body is skipped (typing then Tab fires the debounce and
        // then `change`), unless the last one failed or it's a Retry.
        var lastSent = new URLSearchParams(new FormData(form)).toString();
        // Rows changed since the last successful save.
        var touched = [];

        function rowOf(ctrl) { return ctrl && ctrl.closest(rowSel); }
        function rowControl(row) { return row.querySelector('input:not([type=hidden]), select, textarea'); }
        function rowNote(row) {
            var n = row.querySelector(':scope > .inline-save');
            if (!n) {
                n = newNote();
                n.id = 'note-' + ((rowControl(row) || {}).id || Math.random().toString(36).slice(2));
                row.appendChild(n);
            }
            return n;
        }
        function rowName(row) {
            var l = row.querySelector('.settings-label');
            return l ? l.firstChild && l.firstChild.nodeType === 3 ? l.firstChild.textContent.trim() : l.textContent.trim() : 'Field';
        }
        // markRow flags a row whose value isn't stored: danger edge, and
        // aria-invalid + aria-describedby pointing at its message line.
        function markRow(row, failed) {
            row.classList.toggle('is-unsaved', !!failed);
            var c = rowControl(row), note = rowNote(row);
            if (!c) return;
            var ids = (c.getAttribute('aria-describedby') || '').split(/\s+/).filter(function (x) { return x && x !== note.id; });
            if (failed) { c.setAttribute('aria-invalid', 'true'); ids.push(note.id); }
            else c.removeAttribute('aria-invalid');
            if (ids.length) c.setAttribute('aria-describedby', ids.join(' ')); else c.removeAttribute('aria-describedby');
        }
        function touch(ctrl) {
            var row = rowOf(ctrl);
            if (row && touched.indexOf(row) < 0) touched.push(row);
        }
        // Header: the overall state at a glance (not a live region; the line
        // under the change is what screen readers hear). Its Retry stays put
        // while a retry is saving, marked aria-disabled.
        function setStatus(text, cls, showRetry, busy) {
            if (!status) return;
            status.textContent = text;
            status.className = 'small save-state' + (cls ? ' ' + cls : '');
            if (!retry) return;
            retry.hidden = !showRetry;
            if (busy) retry.setAttribute('aria-disabled', 'true'); else retry.removeAttribute('aria-disabled');
        }
        function isRetry(el) { return !!el && (el === retry || el.classList.contains('inline-save-retry')); }

        // Field-level validation errors: marked like a failed save but with no
        // Retry, since the value has to change first.
        var api = {
            fieldError: function (ctrl, msg) {
                var row = rowOf(ctrl);
                row.classList.add('is-invalid-value');
                markRow(row, true);
                inlineNote(rowNote(row), 'err', msg);
                setStatus('Not saved', 'is-error', false);
            },
            clearFieldError: function (ctrl) {
                var row = rowOf(ctrl);
                if (!row || !row.classList.contains('is-invalid-value')) return;
                row.classList.remove('is-invalid-value');
                markRow(row, false);
                inlineNote(rowNote(row), '', '');
            },
            save: save,
            touch: touch,
            untouch: function (ctrl) { var r = rowOf(ctrl); touched = touched.filter(function (x) { return x !== r; }); },
            pending: function () { return inFlight || !!debounce; },
        };

        function save(opts) {
            clearTimeout(debounce); debounce = null;
            if (o.validate && o.validate(api) === false) return;
            if (inFlight) { again = true; return; }
            var body = new URLSearchParams(new FormData(form)).toString();
            if (body === lastSent && !(opts && opts.force)) return;
            // Where focus goes afterwards: back to the Retry that was pressed
            // (if it fails again) or to the changed control (if it saves).
            var origin = isRetry(document.activeElement) ? document.activeElement : null;
            inFlight = true; again = false; lastSent = body;
            var rows = touched.slice();
            Array.prototype.forEach.call(form.querySelectorAll(rowSel + '.is-unsaved:not(.is-invalid-value)'), function (r) {
                if (rows.indexOf(r) < 0) rows.push(r);
            });
            setStatus('Saving…', '', !!(retry && !retry.hidden), true);
            rows.forEach(function (r) {
                var n = rowNote(r), hadRetry = !!n.querySelector('.inline-save-retry');
                inlineNote(n, '', 'Saving…', hadRetry ? retrySave : null, true);
            });
            fetch(form.action, {
                method: 'POST',
                headers: { 'Accept': 'application/json' },
                body: new URLSearchParams(body),
            }).then(function (r) {
                if (r.ok) return r.json();
                return r.json().catch(function () { return {}; }).then(function (j) {
                    var e = new Error('HTTP ' + r.status);
                    if (j && j.error) e.serverMsg = j.error;
                    throw e;
                });
            }).then(function (json) {
                if (o.onSaved) o.onSaved(json);
                touched = touched.filter(function (r) { return rows.indexOf(r) < 0; });
                // Move focus off a Retry before it disappears.
                if (origin) {
                    var back = rowOf(origin) || rows[0];
                    var ctl = back && rowControl(back);
                    if (ctl) ctl.focus();
                }
                // Each "saved ✓" line clears itself after 3 s on its own timer,
                // so a second save can't cancel the first one's cleanup.
                rows.forEach(function (r) {
                    markRow(r, false);
                    var n = rowNote(r);
                    inlineNote(n, 'ok', rowName(r) + ' saved ✓');
                    clearTimeout(n._clear);
                    n._clear = setTimeout(function () { if (/is-ok/.test(n.className)) inlineNote(n, '', ''); }, 3000);
                });
                setStatus('Saved ✓', 'is-saved', false);
            }).catch(function (e) {
                lastSent = null; // a failed save must be resendable as-is
                var why = whyFailed(e), canRetry = retryable(e);
                rows.forEach(function (r) {
                    markRow(r, true);
                    inlineNote(rowNote(r), 'err', rowName(r) + ' not saved. ' + why, canRetry ? retrySave : null);
                });
                setStatus('Not saved', 'is-error', canRetry);
                if (origin && origin.isConnected) origin.focus();
            }).then(function () {
                inFlight = false;
                if (again) save();
            });
        }
        function retrySave() { save({ force: true }); }

        form.addEventListener('submit', function (e) { e.preventDefault(); save(); });
        form.addEventListener('input', function (e) {
            if (!e.target.matches(debounceSel)) return;
            touch(e.target);
            clearTimeout(debounce);
            debounce = setTimeout(save, 700);
        });
        form.addEventListener('change', function (e) {
            // A change that brings nothing new (the input event already sent
            // it) doesn't mark the field as part of a later failing save.
            if (new URLSearchParams(new FormData(form)).toString() !== lastSent || debounce) touch(e.target);
            var gate = o.intercept ? o.intercept(e.target, api) : null;
            if (gate && gate.then) { gate.then(function (go) { if (go) save(); }); return; }
            save();
        });
        if (retry) retry.addEventListener('click', function () {
            if (retry.getAttribute('aria-disabled') === 'true') return;
            retrySave();
        });
        // Only an in-flight (or still-debounced) save is worth a warning.
        window.addEventListener('beforeunload', function (e) {
            if (inFlight || debounce) { e.preventDefault(); e.returnValue = ''; }
        });
        return api;
    }

    window.pumpWhyFailed = whyFailed;
    window.pumpInlineNote = inlineNote;
    window.pumpNewNote = newNote;
    window.pumpAutosave = pumpAutosave;
})();
