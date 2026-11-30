// Shared helpers loaded on every page (see layout.html) before the
// page-specific scripts. Everything here is a plain function definition,
// except the shell wiring at the bottom, which waits for DOMContentLoaded.

// escapeHtml escapes &<>"' so a string is safe to interpolate into HTML
// text or attribute context.
function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function(c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
}

// todayStr returns today as YYYY-MM-DD, preferring the server's idea of
// "today" (injected as window._serverDate) over the browser clock.
function todayStr() {
    return window._serverDate || localDateStr(new Date());
}

// localDateStr formats a Date as local YYYY-MM-DD.
// Built by hand: toLocaleDateString builds a fresh Intl formatter on every
// call, and the workout page formats hundreds of dates while it loads.
function localDateStr(d) {
    var m = d.getMonth() + 1, day = d.getDate();
    return d.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (day < 10 ? '0' : '') + day;
}

// parseDateStr parses YYYY-MM-DD as local midnight (new Date(str) would
// parse it as UTC and shift the day in western timezones).
function parseDateStr(str) {
    var parts = str.split('-').map(Number);
    return new Date(parts[0], parts[1] - 1, parts[2]);
}

// clientId identifies this page so the server can avoid echoing the page's
// own writes back to it over SSE.
//
// The server publishes an event BEFORE writing the HTTP response, so an echo
// reliably arrives before the client learns the new row's id — at which point
// it can't tell the row is its own and renders it a second time. Suppressing
// the echo at source is the only fix here that isn't a race.
//
// Kept in sessionStorage so a reload keeps the same identity, and scoped per
// tab so two tabs still see each other's writes.
function clientId() {
    var id = window.sessionStorage.getItem('pumpClientId');
    if (!id) {
        id = 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
        window.sessionStorage.setItem('pumpClientId', id);
    }
    return id;
}

// writeHeaders returns the headers every mutating /api/sets call must send so
// the write is attributable to this page and its echo can be suppressed.
function writeHeaders() {
    return {'Content-Type': 'application/json', 'X-Client-Id': clientId()};
}

// subscribeSetEvents opens the set-lifecycle SSE stream and dispatches
// parsed payloads to the given handlers ({add, update, delete, bulk} —
// all optional — plus open/error passthroughs). Returns the EventSource.
function subscribeSetEvents(handlers) {
    return keepOpen('/api/sets/stream?client=' + encodeURIComponent(clientId()), function(es) {
        ['add', 'update', 'delete', 'bulk'].forEach(function(type) {
            if (!handlers[type]) return;
            es.addEventListener(type, function(ev) {
                handlers[type](JSON.parse(ev.data));
            });
        });
        if (handlers.open) es.onopen = handlers.open;
        es.onerror = handlers.error || function() {};
    }, handlers.reopen);
}

// keepOpen opens an EventSource that stays open. The browser retries a
// dropped connection by itself, but gives up for good on a non-200 answer —
// which is what a restarting PUMP (every deploy) gives through the gateway —
// so a closed stream is reopened here, with backoff, and at once when the
// network or the page comes back. attach(es) adds the listeners to each new
// stream; reopened() runs after a reconnect so the page can catch up on what
// it missed while the stream was down.
function keepOpen(url, attach, reopened) {
    var es = null, timer = null, delay = 2000, opened = false;
    function connect() {
        timer = null;
        es = new EventSource(url);
        attach(es);
        es.addEventListener('open', function() {
            delay = 2000;
            if (opened && reopened) { try { reopened(); } catch (_) {} }
            opened = true;
        });
        es.addEventListener('error', function() {
            if (es.readyState === 2 /* CLOSED */) schedule();
        });
    }
    function schedule() {
        if (timer) return;
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30000);
    }
    function kick() {
        if (es && es.readyState === 2) { clearTimeout(timer); timer = null; connect(); }
    }
    window.addEventListener('online', kick);
    (window._keepOpenKicks = window._keepOpenKicks || []).push(kick);
    document.addEventListener('visibilitychange', function() { if (!document.hidden) kick(); });
    connect();
    return { stream: function() { return es; } };
}

// cssVar reads a CSS custom property off :root, falling back when the
// theme doesn't define it. Used to feed theme colors into Chart.js.
function cssVar(name, fallback) {
    var v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
}

// fmtDate formats YYYY-MM-DD for display in the one date style the UI uses:
// "Nov 24" within the current year, "Nov 24, 2025" otherwise. Anything that
// doesn't parse comes back unchanged.
function fmtDate(str) {
    if (!/^\d{4}-\d{2}-\d{2}/.test(str || '')) return str;
    var d = parseDateStr(String(str).slice(0, 10));
    return MONTH_SHORT[d.getMonth()] + ' ' + d.getDate() +
        (d.getFullYear() !== new Date().getFullYear() ? ', ' + d.getFullYear() : '');
}
// groupThousands formats 8695 as "8,695" without Intl (see the tables below).
function groupThousands(n) {
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// English month and weekday names for the app's date strings. Built from
// tables rather than Intl/toLocaleDateString: the first Intl use on a page
// costs ~90 ms on a throttled phone, for strings this simple.
var MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
var MONTH_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
    'August', 'September', 'October', 'November', 'December'];
var DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var DAY_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// pumpThemeCharts points Chart.js's global defaults at the page theme (text
// colour, grid colour, font) and switches chart animation off for users who
// ask for reduced motion. Called right here at load: common.js follows
// Chart.js in the head, so this precedes every page's chart code.
// pumpChartInk returns an exercise colour safe to draw as a chart line or
// point on the current theme. Exercise colours are picked for the dark canvas;
// on the light theme the palest (lavender, pale yellow) fall under 3:1 against
// white, so they are darkened just enough to reach it. Dark theme: unchanged.
function pumpChartInk(hex) {
    if (document.documentElement.getAttribute('data-bs-theme') === 'dark') return hex;
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return hex;
    var n = parseInt(m[1], 16);
    var rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    var lum = function(c) {
        var l = c.map(function(v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
        return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2];
    };
    for (var k = 1; k >= 0.3 && 1.05 / (lum(rgb.map(function(v) { return v * k; })) + 0.05) < 3; k -= 0.05) {}
    var out = rgb.map(function(v) { return Math.round(v * Math.max(k, 0.3)); });
    return '#' + out.map(function(v) { return ('0' + v.toString(16)).slice(-2); }).join('');
}

function pumpThemeCharts() {
    if (!window.Chart) return;
    var d = Chart.defaults;
    d.color = cssVar('--bs-secondary-color', '#adb5bd');
    d.borderColor = cssVar('--bs-border-color', '#495057');
    d.font.family = cssVar('--bs-body-font-family', d.font.family);
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        d.animation = false;
    }
}

// ── Shell wiring ────────────────────────────────────────────────────────────
// Marks the current page in the navbar (aria-current + .active), names the
// browser tab after it, and makes the `.tip-button` help tips work without a
// mouse: each gets its tip text as an accessible name, and a tap toggles it
// open (iOS never focuses a tapped button, so :focus alone isn't enough).
pumpThemeCharts();

document.addEventListener('DOMContentLoaded', function() {
    var path = location.pathname.replace(/\/?$/, '/');
    var label = '';
    document.querySelectorAll('.navbar-nav .nav-link').forEach(function(a) {
        var href = a.getAttribute('href');
        if (href === path) {
            a.classList.add('active');
            a.setAttribute('aria-current', 'page');
            label = a.textContent.trim();
        }
    });
    if (label && document.title === 'PUMP') document.title = label + ' · PUMP';

    document.querySelectorAll('.tip-button[mytitle]').forEach(function(b) {
        if (!b.getAttribute('aria-label')) b.setAttribute('aria-label', b.getAttribute('mytitle'));
        if (!b.getAttribute('type')) b.setAttribute('type', 'button');
    });
    document.addEventListener('click', function(e) {
        var tip = e.target.closest ? e.target.closest('.tip-button') : null;
        document.querySelectorAll('.tip-button.tip-open').forEach(function(b) {
            if (b !== tip) b.classList.remove('tip-open');
        });
        if (tip) tip.classList.toggle('tip-open');
    });
});

// Modal focus return (WCAG 2.4.3). Bootstrap hands focus back to the element
// that opened a modal, but only when that element can still take it: a modal
// opened from code has no trigger, and one opened from a dropdown item finds
// the item hidden by the time the modal closes, so focus fell to <body>. Note
// what had focus when the modal opened and, on close, return to it, or to its
// dropdown's toggle when it sits in a closed menu.
(function() {
    var opener = new WeakMap();
    var visible = function(el) {
        return el && document.body.contains(el) && el.getClientRects().length > 0;
    };
    document.addEventListener('show.bs.modal', function(e) {
        var from = e.relatedTarget || document.activeElement;
        if (from && from !== document.body) opener.set(e.target, from);
    });
    document.addEventListener('hidden.bs.modal', function(e) {
        var from = opener.get(e.target);
        opener.delete(e.target);
        if (!from) return;
        if (document.activeElement && document.activeElement !== document.body &&
            !e.target.contains(document.activeElement)) return; // Bootstrap already restored it
        var menu = from.closest && from.closest('.dropdown-menu');
        var target = visible(from) ? from
            : (menu && menu.parentNode.querySelector('[data-bs-toggle="dropdown"]'));
        if (visible(target)) target.focus();
    });
})();

// Sticky page bars (the Stats tab bar) stop sticking once they are taller than
// a quarter of the screen (large text, a short landscape phone): pinned, they
// would leave too little room to read. The workout date bar does the same in
// index.html, where it also publishes its height for scroll padding.
document.addEventListener('DOMContentLoaded', function() {
    var bars = document.querySelectorAll('.stats-tabs-bar');
    if (!bars.length) return;
    var check = function() {
        bars.forEach(function(bar) {
            bar.classList.remove('is-unstuck');
            bar.classList.toggle('is-unstuck', bar.offsetHeight > window.innerHeight * 0.25);
        });
    };
    check();
    window.addEventListener('resize', check);
    if (window.ResizeObserver) bars.forEach(function(bar) { new ResizeObserver(check).observe(bar); });
});
