// Settings page behaviour:
//  - live On/Off text beside each switch (the label names the setting, the
//    switch and its text carry the state);
//  - autosave (autosave.js): each preference saves when changed, number
//    fields after a short pause, reported on a line under the setting with
//    the overall state in the Preferences header;
//  - a confirm before turning camera auto-logging off;
//  - the Pushover "Send test" button.
// The muscle catalog editor moved to Library › Manage groups (muscles.js).

(function () {
    function syncSwitchState(input) {
        var el = document.querySelector('[data-state-for="' + input.id + '"]');
        if (!el) return;
        el.textContent = input.checked ? 'On' : 'Off';
        el.className = 'settings-state ' + (input.checked ? 'is-on' : 'is-off');
    }

    function initPrefs() {
        document.querySelectorAll('#configForm input[role="switch"]').forEach(function (sw) {
            syncSwitchState(sw);
            sw.addEventListener('change', function () { syncSwitchState(sw); });
        });

        var form = document.getElementById('configForm');
        var ps = document.getElementById('cfgPageStep');
        var cv = document.getElementById('cvAutoLogSwitch');
        if (form) pumpAutosave({
            form: form,
            status: document.getElementById('configSaved'),
            debounce: 'input[type="number"]',
            // A page size below 1 is a field error, not a save failure.
            validate: function (api) {
                if (!ps) return true;
                if (parseInt(ps.value, 10) >= 1) { api.clearFieldError(ps); return true; }
                api.fieldError(ps, 'Items per page must be 1 or more.');
                return false;
            },
            // Turning camera logging off stops the gym cameras logging sets:
            // confirm first, and put the switch back on cancel.
            intercept: function (t, api) {
                if (t !== cv || cv.dataset.initial !== 'on' || cv.checked) return null;
                return pumpConfirm({
                    title: 'Turn off camera auto-logging?',
                    body: 'The gym cameras will stop logging sets; they must be entered by hand.',
                    confirmLabel: 'Turn off', danger: true,
                }).then(function (yes) {
                    if (yes) return true;
                    cv.checked = true;
                    syncSwitchState(cv);
                    api.untouch(cv);
                    cv.focus();
                    return false;
                });
            },
            // Show what was stored (the server clamps out-of-range values), and
            // only now repaint the theme: it follows what the server actually
            // serves, never an unsaved choice.
            onSaved: function (cfg) {
                if (ps && cfg.pagestep && String(cfg.pagestep) !== ps.value && document.activeElement !== ps) ps.value = cfg.pagestep;
                if (cfg.color) document.documentElement.setAttribute('data-bs-theme', cfg.color);
                if (cv) cv.dataset.initial = cfg.cvautolog ? 'on' : 'off';
            },
        });

        var testBtn = document.getElementById('pushoverTestBtn');
        if (testBtn) testBtn.addEventListener('click', async function () {
            var st = document.getElementById('pushoverTestStatus');
            testBtn.disabled = true;
            st.textContent = 'Sending…';
            st.className = 'small mt-1 text-body-secondary';
            try {
                var r = await fetch('/api/notify/test', { method: 'POST' });
                if (r.ok) {
                    st.textContent = 'Sent. Check your phone for the test notification.';
                    st.className = 'small mt-1 text-success';
                } else {
                    var detail = '';
                    try { var j = JSON.parse(await r.text()); detail = j.error || ''; } catch (_) {}
                    st.textContent = 'Not sent' + (detail ? ': ' + detail : '') +
                        '. Check the Pushover keys in the container environment and the server log.';
                    st.className = 'small mt-1 text-danger';
                }
            } catch (e) {
                st.textContent = 'Could not reach PUMP. Check your connection and try again.';
                st.className = 'small mt-1 text-danger';
            }
            testBtn.disabled = false;
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initPrefs);
    } else {
        initPrefs();
    }
})();
