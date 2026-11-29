var offset = 0;

function setToday() {
    // Local wall-clock date: toJSON() is UTC, which defaulted the form to
    // tomorrow every evening in a western timezone.
    document.getElementById("todayDate").value = localDateStr(new Date());
}

function fmtWeightDate(ymd) {
    return (typeof fmtDate === 'function') ? fmtDate(ymd) : ymd;
}

function addWeight(i, date, weight, id) {
    // Delete is deferred behind an undo toast (removeWeightWithUndo); the
    // POST to /wdel/ is only sent once the undo window closes.
    var label = 'Delete weigh-in of ' + fmtWeightDate(date);
    var del = '<button type="button" class="btn btn-sm del-set-button" title="' + label + '" aria-label="' + label + '"'
        + ' onclick="removeWeightWithUndo(' + JSON.stringify(String(id)).replace(/"/g, '&quot;') + ')">'
        + '<i class="bi bi-x-square" aria-hidden="true"></i></button>';

    var row = '<tr>'
        + '<td class="ps-3 text-body-secondary">' + i + '.</td>'
        + '<td>' + fmtWeightDate(date) + '</td>'
        + '<td>' + parseFloat(weight).toFixed(1) + '</td>'
        + '<td>' + del + '</td>'
        + '</tr>';

    document.getElementById('weightList').insertAdjacentHTML('beforeend', row);
}

function setWeights(weights, off, step) {
    offset = Math.max(0, offset + off);

    var len  = weights.length;
    var end  = Math.max(0, len - offset * step);
    var start = Math.max(0, end - step);

    // Clamp offset if we've gone past the beginning
    if (end === 0 && offset > 0) {
        offset = Math.ceil(len / step) - 1;
        end   = Math.max(0, len - offset * step);
        start = Math.max(0, end - step);
    }

    document.getElementById('weightList').innerHTML = '';

    for (var i = start; i < end; i++) {
        addWeight(i + 1, weights[i].Date, weights[i].Weight, weights[i].ID);
    }

    // Grey out a paging button only when there's no further page that way:
    // "Older" needs entries before the current window (start > 0); "Newer"
    // needs a more-recent page (offset > 0).
    var olderBtn = document.getElementById('weight-older-btn');
    var newerBtn = document.getElementById('weight-newer-btn');
    if (olderBtn) olderBtn.disabled = start <= 0;
    if (newerBtn) newerBtn.disabled = offset <= 0;
}

// Render the log table for an already period-filtered weight set, resetting
// paging to the newest page. Used by Stats so the log honors the selected
// time period (the Older/Newer buttons then page within that filtered set).
function renderWeightTable(weights, step) {
    offset = 0;
    setWeights(weights, 0, step || 10);
}

// ─── Delete with undo ────────────────────────────────────────────────────────
// Same pattern as the workout page's set removal: the row disappears at once,
// a toast offers Undo for 6 s, and the server delete is sent only when that
// window closes (or on pagehide, with keepalive so it survives navigation).
var _pendingWeightDelete = null;
var WEIGHT_UNDO_MS = 6000;

function rerenderWeights() {
    if (window.renderBodyWeightTab) renderBodyWeightTab(window.currentPeriod || 'weekly', true);
    else setWeights(window._allWeight || [], 0, window._pageStep || 10);
}

function removeWeightWithUndo(id) {
    commitWeightDelete();
    var all = window._allWeight || [];
    var idx = -1;
    for (var i = 0; i < all.length; i++) { if (String(all[i].ID) === String(id)) { idx = i; break; } }
    if (idx < 0) return;
    var entry = all[idx];
    // A new array (not splice) so per-array caches keyed on identity refresh.
    window._allWeight = all.slice(0, idx).concat(all.slice(idx + 1));
    _pendingWeightDelete = { entry: entry, idx: idx, timer: setTimeout(commitWeightDelete, WEIGHT_UNDO_MS) };
    rerenderWeights();
    showWeightUndo('Weigh-in of ' + fmtWeightDate(entry.Date) + ' removed', undoWeightDelete);
}

function commitWeightDelete(keepalive) {
    var p = _pendingWeightDelete;
    if (!p) return;
    _pendingWeightDelete = null;
    clearTimeout(p.timer);
    hideWeightUndo();
    var body = new URLSearchParams();
    body.set('id', String(p.entry.ID));
    fetch('/wdel/', { method: 'POST', body: body, credentials: 'same-origin', redirect: 'manual', keepalive: !!keepalive })
        .catch(function() {});
}

function undoWeightDelete() {
    var p = _pendingWeightDelete;
    if (!p) return;
    _pendingWeightDelete = null;
    clearTimeout(p.timer);
    hideWeightUndo();
    var all = (window._allWeight || []).slice();
    all.splice(Math.min(p.idx, all.length), 0, p.entry);
    window._allWeight = all;
    rerenderWeights();
    var first = document.querySelector('#weightList .del-set-button');
    if (first) first.focus();
}

function showWeightUndo(text, onUndo) {
    var t = document.getElementById('undoToast');
    if (!t) return;
    t.querySelector('.undo-toast-text').textContent = text;
    var btn = t.querySelector('.undo-toast-btn');
    btn.onclick = onUndo;
    t.hidden = false;
    // The removed row took focus with it; park it on Undo so keyboard and
    // screen-reader users land on the one useful next action.
    btn.focus();
}

function hideWeightUndo() {
    var t = document.getElementById('undoToast');
    if (!t) return;
    var hadFocus = t.contains(document.activeElement);
    t.hidden = true;
    if (hadFocus) {
        var next = document.querySelector('#weightList .del-set-button') || document.getElementById('weightInput');
        if (next) next.focus();
    }
}

window.addEventListener('pagehide', function() { commitWeightDelete(true); });
