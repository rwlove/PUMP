// Kiosk display events from /api/wall/stream, shared by the wall view
// (/wall/) and the gym touchscreen page (/gym/).
//
//   wake / sleep   — pushed by POST /api/wall/wake|sleep (pump-cv presence,
//                    or anything else that knows the room is empty).
//   build_changed  — the running build's version, sent once at server start
//                    and to every new subscriber. A kiosk loaded from an older
//                    build reloads itself, so a deploy reaches the wall
//                    without anyone touching it.
//
// attachWallEvents wires one EventSource (from keepOpen in common.js, which
// reopens it across PUMP restarts). opts:
//   buildSHA  the build this page was rendered from ({{ .Version }})
//   onWake    called on "wake"
//   onSleep   called on "sleep"
//   tag       log prefix
//   canReload optional; while it returns false a reload for a new build waits
//             (checked every 5 s), so a deploy never lands mid-task
function attachWallEvents(es, opts) {
  opts = opts || {};
  var reloading = false;
  var reload = function () {
    if (opts.canReload && !opts.canReload()) { setTimeout(reload, 5000); return; }
    location.reload();
  };
  if (opts.onWake) es.addEventListener('wake', function () { opts.onWake(); });
  if (opts.onSleep) es.addEventListener('sleep', function () { opts.onSleep(); });
  es.addEventListener('build_changed', function (ev) {
    var e;
    try { e = JSON.parse(ev.data); } catch (_) { return; }
    if (e.data && opts.buildSHA && e.data !== opts.buildSHA && !reloading) {
      reloading = true;
      console.info((opts.tag || 'kiosk') + ': build changed (' + opts.buildSHA + ' → ' + e.data + '), reloading');
      // Small jitter so several kiosks don't all reload in the same instant.
      setTimeout(reload, 500 + Math.random() * 1500);
    }
  });
}
