// muscles.js: the focus-muscle catalog editor, in Library › Manage groups
// (next to the groups the muscles belong to). Groups the flat window._muscles
// list by group and renders each group's muscles with a remove control; new
// muscles are added through the form under it. All CRUD goes through
// /api/muscles. Failures are reported beside the item (autosave.js helpers).
(function () {
    function status(msg, kind) {
        var el = document.getElementById('muscleStatus');
        if (!el) return;
        el.textContent = msg || '';
        el.className = 'small mt-2 ' +
            (kind === 'err' ? 'text-danger' : kind === 'ok' ? 'text-success' : 'text-body-secondary');
    }

    function render(muscles) {
        var wrap = document.getElementById('muscleGroups');
        if (!wrap) return;
        wrap.innerHTML = '';

        var byGroup = {};
        (muscles || []).forEach(function (m) {
            (byGroup[m.Group] = byGroup[m.Group] || []).push(m);
        });
        var groups = Object.keys(byGroup).sort();

        if (groups.length === 0) {
            wrap.innerHTML = '<p class="small text-body-secondary">No muscles defined yet. Add the first one below.</p>';
            return;
        }

        groups.forEach(function (g) {
            var section = document.createElement('div');
            section.className = 'mb-3';

            var title = document.createElement('div');
            title.className = 'fw-semibold small mb-1';
            title.setAttribute('role', 'heading');
            title.setAttribute('aria-level', '3');
            title.textContent = g;
            section.appendChild(title);

            byGroup[g].forEach(function (m) {
                var chip = document.createElement('span');
                chip.className = 'muscle-chip';
                var label = document.createElement('span');
                label.textContent = m.Name;
                chip.appendChild(label);

                var x = document.createElement('button');
                x.type = 'button';
                x.setAttribute('aria-label', 'Remove ' + m.Name + ' from ' + g);
                x.title = 'Remove';
                x.innerHTML = '<i class="bi bi-x-lg" aria-hidden="true"></i>';
                x.addEventListener('click', function () {
                    pumpConfirm({ title: 'Remove "' + m.Name + '" from ' + g + '?', body: 'Exercises that use it as a focus muscle lose that focus.', confirmLabel: 'Remove', danger: true })
                        .then(function (yes) { if (yes) del(m.ID, m.Name, chip, note); });
                });

                chip.appendChild(x);
                section.appendChild(chip);
            });
            // One status line per group, under its chips: a failed remove
            // reports here, beside the chip it concerns.
            var note = pumpNewNote();
            section.appendChild(note);
            wrap.appendChild(section);
        });
    }

    function reload() {
        return fetch('/api/muscles')
            .then(function (r) { return r.json(); })
            .then(function (m) { window._muscles = m || []; render(window._muscles); })
            .catch(function () { status('Could not load the muscle list. Reload the page to try again.', 'err'); });
    }

    function add() {
        var groupInp = document.getElementById('newMuscleGroup');
        var nameInp  = document.getElementById('newMuscleName');
        var g = groupInp.value.trim();
        var n = nameInp.value.trim();
        nameInp.classList.remove('is-invalid');
        nameInp.removeAttribute('aria-invalid');
        if (!g || !n) {
            nameInp.classList.add('is-invalid'); nameInp.setAttribute('aria-invalid', 'true');
            status('Pick a group and type a muscle name.', 'err');
            nameInp.focus();
            return;
        }
        status('Adding…');
        fetch('/api/muscles', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ Group: g, Name: n }),
        }).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            nameInp.value = '';
            nameInp.focus();
            status('Added ' + n, 'ok');
            reload();
        }).catch(function (e) {
            // The typed values stay in place, the field is marked, and the
            // message (right under the Add row) says why.
            nameInp.classList.add('is-invalid'); nameInp.setAttribute('aria-invalid', 'true');
            status(n + ' not added. ' + pumpWhyFailed(e) +
                (/HTTP (409|500)/.test(String(e.message)) ? ' It may already exist in ' + g + '.' : ''), 'err');
        });
    }

    function del(id, name, chip, note, retryBtn) {
        if (chip) chip.classList.remove('is-error');
        var retryFn = function (btn) { del(id, name, chip, note, btn); };
        pumpInlineNote(note, '', 'Removing ' + name + '…', retryBtn ? retryFn : null, true);
        fetch('/api/muscles/' + id, { method: 'DELETE' })
            .then(function (r) {
                if (!r.ok && r.status !== 204) throw new Error('HTTP ' + r.status);
                status('Removed ' + name, 'ok');
                var hadFocus = !!(note && note.contains(document.activeElement)) || document.activeElement === document.body;
                reload().then(function () {
                    // The chip (and its Retry) are gone: land on the list.
                    if (!hadFocus) return;
                    var wrap = document.getElementById('muscleGroups');
                    var next = wrap && wrap.querySelector('.muscle-chip button');
                    if (next) next.focus(); else if (wrap) { wrap.tabIndex = -1; wrap.focus(); }
                });
            })
            .catch(function (e) {
                if (chip) chip.classList.add('is-error');
                pumpInlineNote(note, 'err', name + ' not removed. ' + pumpWhyFailed(e), retryFn);
                var rb = note && note.querySelector('.inline-save-retry');
                if (rb) rb.focus();
            });
    }

    function init() {
        if (!document.getElementById('muscleGroups')) return;
        render(window._muscles || []);
        var btn = document.getElementById('addMuscleBtn');
        if (btn) btn.addEventListener('click', add);
        var nameInp = document.getElementById('newMuscleName');
        if (nameInp) {
            nameInp.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') { e.preventDefault(); add(); }
            });
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
