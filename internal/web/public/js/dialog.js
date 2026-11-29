// dialog.js: in-app replacements for window.confirm / prompt / alert on the
// secondary pages (Library, Settings, Exercise, CV Admin, wall calibration).
// Native dialogs ignore the app theme, can't be styled for a destructive
// action, and are suppressed by some installed-PWA shells. These render one
// shared Bootstrap modal and resolve a Promise instead of blocking.
//
//   pumpConfirm({ title, body, confirmLabel, cancel, danger }) → Promise<boolean>
//   pumpPrompt({ title, label, value, confirmLabel })  → Promise<string|null>
//   pumpAlert({ title, body })                 → Promise<void>
//
// `ok` is accepted as an alias of confirmLabel. body may contain "\n" for
// paragraph breaks; all text is set via
// textContent, never innerHTML. If Bootstrap's JS hasn't loaded, each falls
// back to the native dialog so the action still works.
(function () {
    'use strict';

    var el, modal, state;

    function build() {
        if (el) return;
        el = document.createElement('div');
        el.className = 'modal fade pump-dialog';
        el.tabIndex = -1;
        el.setAttribute('aria-hidden', 'true');
        el.setAttribute('aria-labelledby', 'pumpDialogTitle');
        el.innerHTML =
            '<div class="modal-dialog modal-dialog-centered">' +
              '<form class="modal-content page-scope" novalidate>' +
                '<div class="modal-header">' +
                  '<h2 class="modal-title fs-5" id="pumpDialogTitle"></h2>' +
                  '<button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button>' +
                '</div>' +
                '<div class="modal-body">' +
                  '<div class="pump-dialog-body" id="pumpDialogBody"></div>' +
                  '<div class="pump-dialog-field" hidden>' +
                    '<label class="form-label" for="pumpDialogInput"></label>' +
                    '<input class="form-control" id="pumpDialogInput" autocomplete="off">' +
                  '</div>' +
                '</div>' +
                '<div class="modal-footer">' +
                  '<button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">Cancel</button>' +
                  '<button type="submit" class="btn btn-primary pump-dialog-ok">OK</button>' +
                '</div>' +
              '</form>' +
            '</div>';
        document.body.appendChild(el);
        modal = new window.bootstrap.Modal(el);
        el.querySelector('form').addEventListener('submit', function (e) {
            e.preventDefault();
            if (!state) return;
            state.result = state.kind === 'prompt' ? el.querySelector('#pumpDialogInput').value : true;
            modal.hide();
        });
        el.addEventListener('shown.bs.modal', function () {
            // Destructive confirms open on Cancel, so a reflexive Enter or
            // Space backs out instead of deleting; others open on OK.
            var f = !state ? null
                : state.kind === 'prompt' ? el.querySelector('#pumpDialogInput')
                : (state.danger && state.kind === 'confirm') ? el.querySelector('.modal-footer [data-bs-dismiss="modal"]')
                : el.querySelector('.pump-dialog-ok');
            if (f) { f.focus(); if (f.select) f.select(); }
        });
        el.addEventListener('hidden.bs.modal', function () {
            var s = state; state = null;
            if (s) s.resolve(s.result);
            // Back to where the dialog was opened from (a select's change has
            // no trigger for Bootstrap to return to), unless the caller has
            // already moved focus on.
            setTimeout(function () {
                var ae = document.activeElement;
                if (s && s.opener && document.contains(s.opener) && (!ae || ae === document.body)) s.opener.focus();
            }, 0);
        });
    }

    function open(kind, o) {
        build();
        el.querySelector('#pumpDialogTitle').textContent = o.title || '';
        var body = el.querySelector('.pump-dialog-body');
        body.textContent = '';
        String(o.body || '').split('\n').filter(Boolean).forEach(function (line, i, all) {
            var p = document.createElement('p');
            p.textContent = line;
            if (i === all.length - 1) p.className = 'mb-0';
            body.appendChild(p);
        });
        // The body is the dialog's description, so a screen reader reads it
        // along with the title even when focus opens on Cancel (danger
        // confirms). Dropped when a dialog has no body text.
        if (body.childNodes.length) el.setAttribute('aria-describedby', 'pumpDialogBody');
        else el.removeAttribute('aria-describedby');
        var field = el.querySelector('.pump-dialog-field');
        field.hidden = kind !== 'prompt';
        if (kind === 'prompt') {
            field.querySelector('label').textContent = o.label || '';
            field.querySelector('input').value = o.value || '';
        }
        var ok = el.querySelector('.pump-dialog-ok');
        ok.textContent = o.confirmLabel || o.ok || 'OK';
        ok.className = 'btn pump-dialog-ok ' + (o.danger ? 'btn-danger' : 'btn-primary');
        var cancel = el.querySelector('[data-bs-dismiss="modal"].btn');
        cancel.hidden = kind === 'alert';
        cancel.textContent = o.cancel || 'Cancel';
        return new Promise(function (resolve) {
            state = { kind: kind, danger: !!o.danger, resolve: resolve, opener: document.activeElement, result: kind === 'prompt' ? null : (kind === 'alert' ? undefined : false) };
            modal.show();
        });
    }

    function hasBootstrap() { return !!(window.bootstrap && window.bootstrap.Modal); }
    function plain(o) { return (o.title ? o.title + '\n' : '') + (o.body || ''); }

    window.pumpConfirm = function (o) {
        if (!hasBootstrap()) return Promise.resolve(window.confirm(plain(o)));
        return open('confirm', o);
    };
    window.pumpPrompt = function (o) {
        if (!hasBootstrap()) return Promise.resolve(window.prompt(plain(o) || o.label || '', o.value || ''));
        return open('prompt', o);
    };
    window.pumpAlert = function (o) {
        if (!hasBootstrap()) { window.alert(plain(o)); return Promise.resolve(); }
        return open('alert', o);
    };
})();
