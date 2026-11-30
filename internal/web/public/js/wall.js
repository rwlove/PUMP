// PUMP wall view — kiosk dashboard JS.
//
// Subscribes to two SSE streams:
//   /api/sets/stream  — set lifecycle (add/update/delete/bulk)
//   /api/wall/stream  — wake / sleep / build_changed
//
// Renders today's sets in a big-typography list, current set on top.
// Pending sets get tap-to-confirm and tap-to-reject buttons.
// On build_changed mismatch, self-reload to pick up the new code.

(function() {
  'use strict';

  // Today, in the page's local timezone. Deliberately not toISOString(),
  // which is UTC: in Eastern that rolls over at 20:00 and the kiosk spends
  // every evening session filtering on tomorrow's date, showing "No sets yet
  // today". todayStr() also prefers the server's date over the browser clock.
  //
  // Called at render time rather than captured at load, so a kiosk left up
  // overnight rolls over instead of sticking on yesterday's date forever.

  const els = {
    date:     document.getElementById('wallDate'),
    clock:    document.getElementById('wallClock'),
    sets:     document.getElementById('wallSets'),
    cams:     document.getElementById('wallCams'),
    status:   document.getElementById('wallStatus'),
    statusLabel: document.getElementById('wallStatusLabel'),
    sleep:    document.querySelector('.wall-sleep'),
    clipModal: document.getElementById('wallClipModal'),
    clipBody:  document.getElementById('wallClipBody'),
    clipClose: document.getElementById('wallClipClose'),
  };

  // ─── Navbar height → CSS var ────────────────────────────────────────
  // The shared navbar (header.html) sits above the wall grid. Its real
  // height depends on the logo size and font metrics, so measure it and
  // publish it as --wall-navbar-h. Both the grid's height calc and the
  // calibration overlay's top offset read this var; without it they fall
  // back to a 56px guess that's ~25px short of the actual navbar.
  // The kiosk hides the navbar in wall.css, so this normally measures 0 and
  // the grid takes the full viewport; it still tracks the bar if a future
  // layout shows it again.
  function measureNavbar() {
    const nav = document.querySelector('.navbar');
    const h = nav ? Math.round(nav.getBoundingClientRect().height) : 0;
    document.documentElement.style.setProperty('--wall-navbar-h', Math.max(0, h) + 'px');
  }
  measureNavbar();
  window.addEventListener('resize', measureNavbar, { passive: true });

  // ─── Header date + clock ────────────────────────────────────────────
  function renderHeader() {
    const now = new Date();
    els.date.textContent = now.toLocaleDateString(undefined, {
      weekday: 'long', month: 'long', day: 'numeric',
    });
    els.clock.textContent = now.toLocaleTimeString(undefined, {
      hour: 'numeric', minute: '2-digit',
    });
  }
  renderHeader();
  setInterval(renderHeader, 30 * 1000);

  // ─── Sets state + render ────────────────────────────────────────────
  // Keep a local Map<id, Set> so SSE updates can patch in place.
  const sets = new Map();
  // Ids rejected on the wall but still inside their undo window: hidden from
  // the list (and the plan's progress) while the DELETE is held back.
  const rejecting = new Set();

  function renderSets() {
    const todays = Array.from(sets.values())
      .filter(s => s.Date === todayStr() && !rejecting.has(s.ID))
      .sort((a, b) => b.ID - a.ID); // newest first
    renderPlan(todays);
    // The list is rebuilt from scratch on every SSE event, so note what had
    // focus inside it and put focus back afterwards (see restoreListFocus).
    const focusMark = listFocusMark();

    if (todays.length === 0) {
      els.sets.innerHTML = '<div class="wall-empty">No sets yet today.</div>';
      restoreListFocus(focusMark);
      return;
    }

    // Wrap contiguous same-exercise runs in a .wall-set-group container
    // so the group owns the per-exercise color stripe (one continuous
    // ::before painted along its full height) instead of each row
    // painting its own. Single-row groups still get wrapped — keeps
    // visuals uniform.
    let html = '';
    let i = 0;
    while (i < todays.length) {
      const groupName = todays[i].Name;
      const groupColor = todays[i].WorkoutColor || todays[i].Color || '#6c757d';
      let j = i + 1;
      while (j < todays.length && todays[j].Name === groupName) j++;
      const rows = todays.slice(i, j)
        .map((s, k) => renderSetCard(s, i + k === 0))
        .join('');
      html += `<div class="wall-set-group" style="--group-color: ${groupColor}">${rows}</div>`;
      i = j;
    }
    els.sets.innerHTML = html;
    restoreListFocus(focusMark);

    // Wire row taps → open clip modal. Pending-set confirm/reject
    // buttons stop propagation below so they don't double-trigger.
    els.sets.querySelectorAll('.wall-set').forEach(node => {
      node.addEventListener('click', (ev) => {
        // Skip if the user tapped one of the action buttons.
        if (ev.target.closest('.wall-set-btn')) return;
        const id = parseInt(node.dataset.setId, 10);
        const s = sets.get(id);
        if (s) openClipModal(s);
      });
    });
    // Keyboard: the row's body is the focusable "show recording" control
    // (the ✓/✗ buttons stay separate, never nested inside it).
    els.sets.querySelectorAll('.wall-set-body[role="button"]').forEach(body => {
      body.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        ev.preventDefault();
        const s = sets.get(parseInt(body.closest('.wall-set').dataset.setId, 10));
        if (s) openClipModal(s);
      });
    });

    // Wire confirm/reject buttons.
    els.sets.querySelectorAll('.wall-set').forEach(node => {
      const id = parseInt(node.dataset.setId, 10);
      const confirmBtn = node.querySelector('.wall-set-btn.confirm');
      const rejectBtn  = node.querySelector('.wall-set-btn.reject');
      if (confirmBtn) confirmBtn.addEventListener('click', () => confirmSet(id));
      if (rejectBtn)  rejectBtn.addEventListener('click',  () => rejectSet(id));
    });
  }

  // listFocusMark / restoreListFocus keep keyboard focus stable across a
  // re-render: the same control on the same set if it still exists, else the
  // row now at the same position, else the list itself; never <body>.
  function listFocusMark() {
    const a = document.activeElement;
    if (!a || !els.sets.contains(a)) return null;
    const row = a.closest('.wall-set');
    const rows = Array.from(els.sets.querySelectorAll('.wall-set'));
    return {
      id: row ? row.dataset.setId : null,
      cls: a.classList.contains('confirm') ? '.wall-set-btn.confirm'
         : a.classList.contains('reject') ? '.wall-set-btn.reject' : '.wall-set-body',
      index: row ? rows.indexOf(row) : 0,
    };
  }
  function restoreListFocus(m) {
    if (!m) return;
    let el = m.id ? els.sets.querySelector(`.wall-set[data-set-id="${m.id}"] ${m.cls}`) : null;
    if (!el) {
      const bodies = Array.from(els.sets.querySelectorAll('.wall-set-body'));
      el = bodies[Math.min(m.index, bodies.length - 1)] || null;
    }
    if (!el) { els.sets.tabIndex = -1; el = els.sets; }
    el.focus();
  }

  // ─── Next up (today's planned session) ──────────────────────────────
  // The queue's current session, ticked off against today's logged sets by
  // exercise name: an item is done once its confirmed sets reach the target,
  // and the first unfinished item is marked as the one to do now. Hidden with
  // no plan, or when today is already bound to a completed session (the
  // workout page has frozen it, so the cursor's session belongs to a later
  // day). Re-rendered with the set list so progress tracks live.
  const plan = {
    root: document.getElementById('wallPlan'),
    title: document.getElementById('wallPlanTitle'),
    list: document.getElementById('wallPlanList'),
    hero: document.getElementById('wallPlanHero'),
  };
  const PLAN_MAX_ITEMS = 6;

  // planTarget: "3 × 12–14 @ 17.5 lb". The load is left off when the plan
  // has none (TargetWeight null, or 0 for a bodyweight movement).
  function planTarget(it) {
    const lo = it.TargetRepsLow || 0, hi = it.TargetRepsHigh || 0;
    const reps = lo > 0 ? (hi > lo ? lo + '–' + hi : String(lo)) : '';
    const sets = it.TargetSets > 0 ? String(it.TargetSets) : '';
    let out = sets && reps ? sets + ' × ' + reps
      : sets ? sets + (it.TargetSets === 1 ? ' set' : ' sets')
      : reps ? reps + ' reps' : '';
    const w = it.TargetWeight == null ? NaN : parseFloat(it.TargetWeight);
    if (w > 0) out += (out ? ' @ ' : '') + formatWeight(w) + ' lb';
    return out;
  }

  function renderPlan(todays) {
    if (!plan.root) return;
    const q = window._wallQueue;
    const cur = q && q.Current;
    const today = todayStr();
    const doneToday = (window._wallCompletions || []).some(c => c.Date === today);
    const items = (cur && cur.Items) || [];
    if (!items.length || doneToday) { plan.root.hidden = true; document.body.classList.remove('has-plan'); return; }

    const logged = {};
    todays.forEach(s => {
      if (!s.Pending && s.Reps > 0) logged[s.Name] = (logged[s.Name] || 0) + 1;
    });
    const rows = items.slice().sort((a, b) => a.Position - b.Position).map(it => {
      const n = logged[it.ExerciseName] || 0;
      return { it, n, done: it.TargetSets > 0 ? n >= it.TargetSets : n > 0 };
    });
    const remaining = rows.filter(r => !r.done);
    plan.title.textContent = remaining.length
      ? 'Next up' + (cur.Label ? ' · ' + cur.Label : '')
      : 'Plan done' + (cur.Label ? ' · ' + cur.Label : '');

    // Hero: the exercise to do now, readable from across the gym.
    const now = remaining[0];
    if (now) {
      const setNo = now.it.TargetSets > 0 ? `Set ${Math.min(now.n + 1, now.it.TargetSets)} of ${now.it.TargetSets}` : '';
      plan.hero.innerHTML =
        `<div class="wall-hero" style="--group-color: ${escapeHtml(now.it.Color || '')}">` +
          `<div class="wall-hero-name">${escapeHtml(now.it.ExerciseName)}</div>` +
          `<div class="wall-hero-target">${escapeHtml(planTarget(now.it))}</div>` +
          (setNo ? `<div class="wall-hero-set">${setNo}</div>` : '') +
        `</div>`;
    } else {
      plan.hero.innerHTML = '<div class="wall-hero is-done"><div class="wall-hero-name">All planned sets are in.</div></div>';
    }

    // Then: the rest of the session, smaller.
    const rest = remaining.slice(1);
    const shown = rest.slice(0, PLAN_MAX_ITEMS);
    let html = shown.map(r => {
      const prog = r.it.TargetSets > 0 && r.n > 0 ? `<span class="wall-plan-prog">${r.n}/${r.it.TargetSets}</span>` : '';
      return `<li class="wall-plan-item" style="--group-color: ${escapeHtml(r.it.Color || '')}">
          <span class="wall-plan-name">${escapeHtml(r.it.ExerciseName)}</span>
          ${prog}
          <span class="wall-plan-target">${escapeHtml(planTarget(r.it))}</span>
        </li>`;
    }).join('');
    const more = rest.length - shown.length;
    if (more > 0) html += `<li class="wall-plan-more">+${more} more</li>`;
    plan.list.innerHTML = html;
    plan.list.hidden = !html;
    plan.root.hidden = false;
    document.body.classList.add('has-plan');
  }
  // Paint the plan straight away; the set fetch below re-renders it with
  // today's progress.
  renderPlan([]);

  // ─── Live camera previews ───────────────────────────────────────────
  // Fetches the camera list from pump-cv (via pump's /api/cv/* proxy)
  // and renders one tile per camera with a per-camera on/off toggle.
  // When on, the tile polls the snapshot endpoint every CAM_POLL_MS
  // and swaps the <img> src. Toggle state persists in localStorage so
  // the kiosk remembers across reloads. The capture loop in pump-cv
  // runs regardless of toggle state — this is purely a viewer toggle.
  const CAM_POLL_MS = 1000;
  const CAM_LS_KEY  = 'pump.wall.cams.enabled';
  const camTimers   = new Map();   // name → setInterval handle
  let camsLoaded    = false;

  function loadCamPrefs() {
    try {
      return new Set(JSON.parse(localStorage.getItem(CAM_LS_KEY) || '[]'));
    } catch (_) { return new Set(); }
  }
  function saveCamPrefs(set) {
    try { localStorage.setItem(CAM_LS_KEY, JSON.stringify(Array.from(set))); }
    catch (_) { /* private mode etc — ignore */ }
  }

  const CAM_RETRY_MS = 30 * 1000;
  async function loadCameras() {
    if (camsLoaded) return;
    try {
      const r = await fetch('/api/cv/api/v1/cameras');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const cams = await r.json();
      renderCams(cams || []);
      camsLoaded = true;
    } catch (e) {
      console.warn('wall: camera list unavailable', e);
      // Say what's wrong and what to do; the kiosk keeps retrying on its own
      // so a pump-cv restart recovers without touching the screen.
      // Plain language only: this is read mid-workout, in the gym. The
      // setup detail (PUMP_CV_URL etc.) lives on /admin/.
      els.cams.innerHTML =
        '<div class="wall-video-placeholder">' +
        '<div class="wall-video-msg" role="status"><strong>Cameras offline</strong>' +
        '<span class="wall-video-sub">The camera service isn’t connected. Sets still log by hand, and this screen keeps retrying on its own.</span></div>' +
        '</div>';
      setTimeout(loadCameras, CAM_RETRY_MS);
    }
  }

  function renderCams(cams) {
    if (!cams.length) {
      els.cams.innerHTML =
        '<div class="wall-video-placeholder">' +
        '<div class="wall-video-msg">No cameras configured</div>' +
        '</div>';
      return;
    }
    const enabled = loadCamPrefs();
    els.cams.innerHTML = cams.map(c => `
      <div class="wall-cam" data-cam="${escapeHtml(c.name)}">
        <div class="wall-cam-header">
          <span class="wall-cam-name">${escapeHtml(c.name)}</span>
          <label class="wall-cam-toggle">
            <input type="checkbox" aria-label="Show ${escapeHtml(c.name)} camera" ${enabled.has(c.name) ? 'checked' : ''}>
            <span class="wall-cam-toggle-slider"></span>
          </label>
        </div>
        <div class="wall-cam-frame">
          <img class="wall-cam-img" alt="${escapeHtml(c.name)} preview" hidden>
          <div class="wall-cam-wait" hidden>waiting for camera…</div>
          <div class="wall-cam-off">off</div>
        </div>
      </div>
    `).join('');

    cams.forEach(c => {
      const tile  = els.cams.querySelector(`.wall-cam[data-cam="${cssEscape(c.name)}"]`);
      const cbox  = tile.querySelector('input[type=checkbox]');
      cbox.addEventListener('change', () => {
        if (cbox.checked) startCam(c.name); else stopCam(c.name);
        const cur = loadCamPrefs();
        if (cbox.checked) cur.add(c.name); else cur.delete(c.name);
        saveCamPrefs(cur);
      });
      if (enabled.has(c.name)) startCam(c.name);
    });
  }

  function startCam(name) {
    if (camTimers.has(name)) return;
    const tile = els.cams.querySelector(`.wall-cam[data-cam="${cssEscape(name)}"]`);
    if (!tile) return;
    const img = tile.querySelector('.wall-cam-img');
    const off = tile.querySelector('.wall-cam-off');
    const wait = tile.querySelector('.wall-cam-wait');
    off.hidden = true;
    // Until the first frame decodes, show a "waiting" tile rather than a
    // broken-image icon. pump-cv 404s the snapshot endpoint while a camera
    // has no decoded frame yet (cold start / RTSP disconnected), so the
    // <img> error fires every poll until the stream comes up.
    img.hidden = true;
    if (wait) wait.hidden = false;
    img.onload = () => { img.hidden = false; if (wait) wait.hidden = true; };
    img.onerror = () => { img.hidden = true; if (wait) wait.hidden = false; };
    const tick = () => {
      // Nobody can see the frame while the tab is hidden; skip the fetch
      // and resume on the next interval after the tab is visible again.
      if (document.hidden) return;
      // Cache-buster — the snapshot endpoint sends Cache-Control: no-store
      // anyway, but `?t=` defends against any intermediate caching layer.
      img.src = `/api/cv/api/v1/cameras/${encodeURIComponent(name)}/snapshot?t=${Date.now()}`;
    };
    tick();
    camTimers.set(name, setInterval(tick, CAM_POLL_MS));
  }

  function stopCam(name) {
    const handle = camTimers.get(name);
    if (handle) { clearInterval(handle); camTimers.delete(name); }
    const tile = els.cams.querySelector(`.wall-cam[data-cam="${cssEscape(name)}"]`);
    if (!tile) return;
    const img = tile.querySelector('.wall-cam-img');
    const off = tile.querySelector('.wall-cam-off');
    const wait = tile.querySelector('.wall-cam-wait');
    img.onload = img.onerror = null;
    img.hidden = true;
    img.removeAttribute('src');
    if (wait) wait.hidden = true;
    off.hidden = false;
  }

  // CSS.escape isn't on every kiosk browser; trivial escape covers
  // our camera-name charset (alphanumeric + dash + underscore).
  function cssEscape(s) {
    return String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function renderSetCard(s, isCurrent) {
    const cv      = s.Source === 'cv';
    const pending = !!s.Pending;

    const cvBadge = cv ? '<span class="wall-set-cvbadge" title="Detected by camera">CV</span>' : '';
    const note    = s.Note ? `<div class="wall-set-meta">${escapeHtml(s.Note)}</div>` : '';
    const actions = pending
      ? `<div class="wall-set-actions">
           <button type="button" class="wall-set-btn confirm" title="Confirm" aria-label="Confirm set">✓</button>
           <button type="button" class="wall-set-btn reject"  title="Reject" aria-label="Reject set">✗</button>
         </div>`
      : '';
    const cls = ['wall-set'];
    if (isCurrent) cls.push('is-current');

    return `
      <article class="${cls.join(' ')}"
               data-set-id="${s.ID}" data-pending="${pending}">
        <div class="wall-set-body" role="button" tabindex="0"
             aria-label="Show recording: ${escapeHtml(s.Name)}, ${formatWeight(s.Weight)} lb × ${s.Reps} reps">
          <div class="wall-set-name">${escapeHtml(s.Name)} ${cvBadge}</div>
          <div class="wall-set-numbers">
            ${formatWeight(s.Weight)}<span class="unit">lb</span>
            &nbsp;×&nbsp;
            ${s.Reps}<span class="unit">reps</span>
          </div>
          ${note}
        </div>
        ${actions}
      </article>
    `;
  }

  function formatWeight(w) {
    const n = parseFloat(w);
    if (isNaN(n)) return w;
    return Number.isInteger(n) ? n.toString() : n.toFixed(1);
  }

  // ─── Set-recording modal ────────────────────────────────────────────
  // Focus moves into the modal on open and back to the row that opened it on
  // close. The row is found again by set id, because an SSE update may have
  // re-rendered the list (and replaced the original node) meanwhile.
  let clipReturn = null;
  function openClipModal(s) {
    clipReturn = { id: s.ID, el: document.activeElement };
    if (s && s.ClipPath) {
      els.clipBody.innerHTML =
        `<video class="wall-clip-video" src="/clips/${escapeHtml(s.ClipPath)}" ` +
        `autoplay loop muted playsinline controls></video>` +
        `<div class="wall-clip-caption">${escapeHtml(s.Name)} · ` +
        `${formatWeight(s.Weight)} lb × ${s.Reps} reps</div>`;
    } else {
      els.clipBody.innerHTML =
        `<div class="wall-clip-empty">` +
          `<div class="wall-clip-empty-icon">⊘</div>` +
          `<div class="wall-clip-empty-msg">No recording captured for this set.</div>` +
        `</div>` +
        `<div class="wall-clip-caption">${escapeHtml(s.Name)} · ` +
        `${formatWeight(s.Weight)} lb × ${s.Reps} reps</div>`;
    }
    els.clipModal.hidden = false;
    els.clipClose.focus();
  }
  function closeClipModal() {
    els.clipModal.hidden = true;
    // Stop the video so it doesn't keep playing audio/network in the
    // background; clearing innerHTML detaches the <video>.
    els.clipBody.innerHTML = '';
    const r = clipReturn; clipReturn = null;
    if (!r) return;
    const target = (r.el && r.el.isConnected) ? r.el
      : els.sets.querySelector(`.wall-set[data-set-id="${r.id}"] .wall-set-body`);
    if (target && target.focus) target.focus();
  }
  // Keep Tab inside the open modal (close button + video controls).
  els.clipModal.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Tab') return;
    const f = Array.from(els.clipModal.querySelectorAll('button, video[controls], [tabindex]:not([tabindex="-1"])'));
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
    else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
  });
  // Click outside the box closes; click on the close button closes.
  els.clipModal.addEventListener('click', (ev) => {
    if (ev.target === els.clipModal) closeClipModal();
  });
  els.clipClose.addEventListener('click', closeClipModal);
  // Escape is handled in one place (see escapeTopLayer below) so a single
  // press only ever acts on the topmost layer.
  // ─── Tap-to-confirm / tap-to-reject ─────────────────────────────────
  async function confirmSet(id) {
    try {
      const r = await fetch(`/api/sets/${id}/confirm`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: '{}',
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
    } catch (e) {
      console.error('confirm failed', e);
    }
  }

  // ─── Reject with undo ───────────────────────────────────────────────
  // Rejecting a detection is a delete, so it is deferred: the row leaves the
  // list at once, an undo toast holds the DELETE for REJECT_UNDO_MS, and only
  // when that window runs out (or Escape / page hide) is it sent. The window
  // pauses while the toast is hovered or the user moves focus into it (the
  // automatic hand-off of focus to Undo doesn't count). One pending reject at a
  // time: a second reject commits the first.
  const REJECT_UNDO_MS = 6000;
  const toast = {
    el: document.getElementById('wallToast'),
    undo: document.getElementById('wallToastUndo'),
    live: document.getElementById('wallLive'),
  };
  let pending = null; // { id, name, index, remaining, startedAt, timer }
  let autoFocusing = false;

  function announce(msg) {
    if (!toast.live) return;
    toast.live.textContent = '';
    // A fresh text node after a tick so repeat messages are re-announced.
    setTimeout(() => { toast.live.textContent = msg; }, 50);
  }
  function rowBody(id) {
    return els.sets.querySelector(`.wall-set[data-set-id="${id}"] .wall-set-body`);
  }
  function startRejectTimer() {
    if (!pending || pending.timer) return;
    pending.startedAt = Date.now();
    pending.timer = setTimeout(() => commitReject(), pending.remaining);
    toast.el.classList.remove('is-paused');
  }
  function pauseRejectTimer() {
    if (!pending || !pending.timer) return;
    clearTimeout(pending.timer);
    pending.timer = null;
    pending.remaining = Math.max(500, pending.remaining - (Date.now() - pending.startedAt));
    toast.el.classList.add('is-paused');
  }

  function rejectSet(id) {
    if (pending) commitReject();
    const s = sets.get(id);
    // Remember where the row sat so focus can land on its neighbour later.
    const rows = Array.from(els.sets.querySelectorAll('.wall-set'));
    const index = rows.findIndex(r => parseInt(r.dataset.setId, 10) === id);
    pending = { id, name: s ? s.Name : 'set', index, remaining: REJECT_UNDO_MS, startedAt: 0, timer: null };
    rejecting.add(id);
    renderSets();

    toast.el.style.setProperty('--undo-ms', REJECT_UNDO_MS + 'ms');
    toast.el.hidden = false;
    // Restart the countdown bar animation.
    toast.el.classList.remove('is-running'); void toast.el.offsetWidth; toast.el.classList.add('is-running');
    // Focus Undo without pausing: the window pauses only when the user
    // brings focus (or the pointer) to the toast, not for this hand-off.
    autoFocusing = true; toast.undo.focus(); autoFocusing = false;
    announce(`${pending.name} detection rejected. Undo is available for ${REJECT_UNDO_MS / 1000} seconds.`);
    startRejectTimer();
  }

  function closeToast() {
    toast.el.hidden = true;
    toast.el.classList.remove('is-running', 'is-paused');
  }

  function undoReject() {
    if (!pending) return;
    const p = pending; pending = null;
    clearTimeout(p.timer);
    closeToast();
    rejecting.delete(p.id);
    renderSets();
    const btn = els.sets.querySelector(`.wall-set[data-set-id="${p.id}"] .wall-set-btn.reject`) || rowBody(p.id);
    if (btn) btn.focus();
    announce(`${p.name} restored.`);
  }

  // commitReject sends the held DELETE. keepalive lets it finish even when
  // called from pagehide (reload, navigation, kiosk restart).
  function commitReject(fromPageHide) {
    if (!pending) return;
    const p = pending; pending = null;
    clearTimeout(p.timer);
    const hadFocus = toast.el.contains(document.activeElement) || document.activeElement === document.body;
    closeToast();
    if (!fromPageHide && hadFocus) {
      // Focus the row that slid into the rejected row's place, else the one
      // above, else the list itself; never leave it on <body>.
      const rows = Array.from(els.sets.querySelectorAll('.wall-set .wall-set-body'));
      const next = rows[Math.min(Math.max(p.index, 0), rows.length - 1)];
      if (next) next.focus();
      else { els.sets.tabIndex = -1; els.sets.focus(); }
    }
    fetch(`/api/sets/${p.id}`, { method: 'DELETE', keepalive: true })
      .then(r => {
        if (!r.ok && r.status !== 204 && r.status !== 404) throw new Error('HTTP ' + r.status);
        sets.delete(p.id);
        rejecting.delete(p.id);
        if (!fromPageHide) announce(`${p.name} removed.`);
      })
      .catch(e => {
        console.error('reject failed', e);
        rejecting.delete(p.id);
        const keep = els.sets.contains(document.activeElement);
        renderSets();
        if (keep) { const back = rowBody(p.id); if (back) back.focus(); }
        announce(`Could not remove ${p.name}. It is back in the list.`);
      });
  }

  if (toast.el) {
    toast.undo.addEventListener('click', undoReject);
    toast.el.addEventListener('mouseenter', pauseRejectTimer);
    let userFocused = false;
    toast.el.addEventListener('mouseleave', () => { if (!userFocused) startRejectTimer(); });
    toast.el.addEventListener('focusin', () => { if (!autoFocusing) { userFocused = true; pauseRejectTimer(); } });
    toast.el.addEventListener('focusout', (ev) => {
      if (toast.el.contains(ev.relatedTarget)) return;
      userFocused = false;
      if (!toast.el.matches(':hover')) startRejectTimer();
    });
    window.addEventListener('pagehide', () => commitReject(true));
  }

  // escapeTopLayer: one Escape press acts on the topmost layer only.
  //   1. an open app dialog (Bootstrap modal): Bootstrap closes it; stop.
  //   2. the clip modal: close it; stop (a pending reject keeps its window).
  //   3. a pending reject's undo toast: commit it now.
  // Registered once, in the capture phase, so no other document-level
  // handler can see the same press after a layer has consumed it.
  document.addEventListener('keydown', function escapeTopLayer(ev) {
    if (ev.key !== 'Escape') return;
    if (document.querySelector('.modal.show')) return;
    if (!els.clipModal.hidden) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      closeClipModal();
      return;
    }
    if (pending) { ev.preventDefault(); commitReject(); }
  }, true);

  // ─── Status pip ─────────────────────────────────────────────────────
  let setsConnected = false;
  let wallConnected = false;
  function updateStatus() {
    const st  = (setsConnected && wallConnected) ? 'live'
              : (setsConnected || wallConnected) ? 'connecting'
              : 'error';
    els.status.dataset.state = st;
    els.statusLabel.textContent = st;
  }
  updateStatus();

  // ─── Initial fetch + SSE: /api/sets/stream ──────────────────────────
  async function loadInitialSets() {
    try {
      // The wall shows today only: fetch today's sets (about 2 KB), not the
      // whole history (about 300 KB). Later days arrive over the stream.
      const day = todayStr();
      const r = await fetch('/api/sets?date=' + encodeURIComponent(day));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const all = await r.json();
      for (const [id, s] of sets) if (s.Date === day) sets.delete(id);
      (all || []).forEach(s => sets.set(s.ID, s));
      renderSets();
    } catch (e) {
      console.error('initial set load failed', e);
    }
  }

  function openSetsStream() {
    const upsert = e => { if (e.set) { sets.set(e.id, e.set); renderSets(); } };
    subscribeSetEvents({
      open: () => { setsConnected = true; updateStatus(); },
      error: () => { setsConnected = false; updateStatus(); },
      add: upsert,
      update: upsert,
      delete: e => { if (e.id) { sets.delete(e.id); renderSets(); } },
      bulk: () => loadInitialSets(),
      // Back after the stream was down: reload what it missed.
      reopen: () => loadInitialSets(),
    });
  }

  // ─── Wall events: wake / sleep / build_changed ──────────────────────
  function openWallStream() {
    // Kept open across PUMP restarts (keepOpen in common.js).
    keepOpen('/api/wall/stream', attachWallStream);
  }
  function attachWallStream(es) {
    es.onopen = () => { wallConnected = true; updateStatus(); };
    es.onerror = () => { wallConnected = false; updateStatus(); };

    es.addEventListener('wake',  () => document.body.classList.remove('sleeping'));
    es.addEventListener('sleep', () => document.body.classList.add('sleeping'));

    es.addEventListener('build_changed', ev => {
      const e = JSON.parse(ev.data);
      if (e.data && window._wallBuildSHA && e.data !== window._wallBuildSHA) {
        console.info('wall: build changed (' + window._wallBuildSHA + ' → ' + e.data + '), reloading');
        // Small jitter so a fleet of kiosks doesn't all reload in the
        // exact same instant if we ever have more than one.
        setTimeout(() => location.reload(), 500 + Math.random() * 1500);
      }
    });
  }

  // Tap the sleep overlay to wake locally (server may also wake us via SSE).
  els.sleep.addEventListener('click', () => {
    document.body.classList.remove('sleeping');
    fetch('/api/wall/wake', { method: 'POST' }).catch(() => {});
  });

  // ─── Cursor idle-hide ───────────────────────────────────────────────
  // Cursor is visible by default; hide it after CURSOR_IDLE_MS of no
  // pointer movement so the wall display is clean for distance viewing.
  // Any movement reveals it again.
  const CURSOR_IDLE_MS = 3 * 60 * 1000;   // 3 minutes
  let cursorIdleTimer = null;
  function resetCursorIdle() {
    document.body.classList.remove('cursor-idle');
    clearTimeout(cursorIdleTimer);
    cursorIdleTimer = setTimeout(() => {
      document.body.classList.add('cursor-idle');
    }, CURSOR_IDLE_MS);
  }
  // pointermove fires for both mouse and pen; touch is left alone since
  // the kiosk's touch input shouldn't keep the cursor visible.
  window.addEventListener('mousemove', resetCursorIdle, { passive: true });
  resetCursorIdle();

  // ─── Calibration wizard ─────────────────────────────────────────────
  // pump-cv enters a needs_calibration state when ≥2 cameras are
  // configured and no .npz files exist yet. This block polls
  // /api/cv/api/v1/calibration/state; whenever phase != "ready" the
  // wizard takeover is shown and the rest of the page (sets, cams)
  // stays paused. Once compute succeeds and the state transitions to
  // "ready" the takeover hides itself and the regular boot proceeds.
  const calib = {
    el:        document.getElementById('wallCalib'),
    prevs:     document.getElementById('wallCalibPrevs'),
    status:    document.getElementById('wallCalibStatus'),
    error:     document.getElementById('wallCalibError'),
    btnCap:    document.getElementById('wallCalibCapture'),
    btnUndo:   document.getElementById('wallCalibUndo'),
    btnCompute:document.getElementById('wallCalibCompute'),
    btnReset:  document.getElementById('wallCalibReset'),
    bootDone:  false,
    pollTimer: null,
    prevTimer: null,
  };
  const CALIB_POLL_MS    = 2000;
  const CALIB_PREVIEW_MS = 1000;
  const CALIB_NEEDED     = 10;

  async function calibFetchState() {
    try {
      const r = await fetch('/api/cv/api/v1/calibration/state');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      console.warn('wall: calibration state unavailable', e);
      return null;
    }
  }

  function calibBuildPrevs(camNames) {
    if (!calib.prevs) return;
    if (calib.prevs.dataset.cams === camNames.join('|')) return;
    calib.prevs.dataset.cams = camNames.join('|');
    calib.prevs.innerHTML = camNames.map(n => `
      <div class="wall-calib-prev" data-cam="${escapeHtml(n)}">
        <span class="wall-calib-prev-label">${escapeHtml(n)}</span>
        <img alt="${escapeHtml(n)} preview" hidden>
        <span class="wall-calib-prev-wait">waiting for camera…</span>
        <span class="wall-calib-prev-detect" hidden></span>
      </div>
    `).join('');
    // Show the frame once it decodes; fall back to the "waiting" label
    // whenever the snapshot 404s (no frame yet) instead of a broken image.
    camNames.forEach(n => {
      const tile = calib.prevs.querySelector(`.wall-calib-prev[data-cam="${cssEscape(n)}"]`);
      if (!tile) return;
      const img  = tile.querySelector('img');
      const wait = tile.querySelector('.wall-calib-prev-wait');
      img.onload  = () => { img.hidden = false; if (wait) wait.hidden = true; };
      img.onerror = () => { img.hidden = true;  if (wait) wait.hidden = false; };
    });
  }

  function calibStartPreviews(camNames) {
    clearInterval(calib.prevTimer);
    const tick = () => {
      if (document.hidden) return;
      camNames.forEach(n => {
        const tile = calib.prevs.querySelector(`.wall-calib-prev[data-cam="${cssEscape(n)}"]`);
        if (!tile) return;
        const img = tile.querySelector('img');
        // Cache-bust so we always get the latest.
        img.src = `/api/cv/api/v1/cameras/${encodeURIComponent(n)}/snapshot?_=${Date.now()}`;
      });
    };
    tick();
    calib.prevTimer = setInterval(tick, CALIB_PREVIEW_MS);
  }
  function calibStopPreviews() {
    clearInterval(calib.prevTimer);
    calib.prevTimer = null;
  }

  // calibMinCaptures is the fewest captures any camera has, treating "no
  // cameras / no captures yet" as 0. Math.min(...[]) is Infinity, and the
  // {0:0} fallback only guards a null captures object — not an empty {} — so
  // an empty object would otherwise report Infinity and enable Compute with
  // zero pairs.
  function calibMinCaptures(s) {
    const vals = Object.values((s && s.captures) || {});
    return vals.length ? Math.min(...vals) : 0;
  }

  function calibUpdateStatus(s) {
    if (!s) {
      calib.status.textContent = 'Waiting for pump-cv…';
      return;
    }
    const counts = Object.entries(s.captures || {})
      .map(([k, v]) => `${k}: ${v}`)
      .join('  •  ') || '0 captures';
    const need = Math.max(0, CALIB_NEEDED - calibMinCaptures(s));
    const phaseLabel = ({
      needs_calibration: 'Awaiting first capture',
      calibrating: need > 0 ? `${need} more pair(s) needed` : 'Ready to compute',
      ready: 'Calibration complete',
      error: 'Compute failed',
    })[s.phase] || s.phase;
    calib.status.textContent = `${phaseLabel} · ${counts}`;
    if (s.phase === 'error' && s.error) {
      calib.error.textContent = s.error;
      calib.error.hidden = false;
    } else {
      calib.error.hidden = true;
    }
    const minCount = calibMinCaptures(s);
    calib.btnCompute.disabled = (minCount < CALIB_NEEDED);
  }

  async function calibCapture() {
    calib.btnCap.disabled = true;
    try {
      const r = await fetch('/api/cv/api/v1/calibration/capture', { method: 'POST' });
      if (!r.ok) {
        const t = await r.text();
        calib.error.textContent = `Capture failed: ${t}`;
        calib.error.hidden = false;
        return;
      }
      const result = await r.json();
      // Briefly flash the per-camera detection result on the tile.
      Object.entries(result.detections || {}).forEach(([n, ok]) => {
        const tile = calib.prevs.querySelector(`.wall-calib-prev[data-cam="${cssEscape(n)}"]`);
        if (!tile) return;
        const badge = tile.querySelector('.wall-calib-prev-detect');
        badge.dataset.ok = ok ? 'true' : 'false';
        badge.textContent = ok ? '✓ board found' : '✗ no board';
        badge.hidden = false;
      });
    } finally {
      calib.btnCap.disabled = false;
    }
  }

  async function calibUndo() {
    const s = await calibFetchState();
    if (!s) return;
    const idx = calibMinCaptures(s) - 1;
    if (idx < 0) return;
    await fetch(`/api/cv/api/v1/calibration/capture/${idx}`, { method: 'DELETE' });
  }

  async function calibCompute() {
    calib.btnCompute.disabled = true;
    calib.status.textContent = 'Computing calibration…';
    try {
      const r = await fetch('/api/cv/api/v1/calibration/compute', { method: 'POST' });
      if (!r.ok) {
        const t = await r.text();
        calib.error.textContent = `Compute failed: ${t}`;
        calib.error.hidden = false;
      }
    } catch (e) {
      calib.error.textContent = String(e);
      calib.error.hidden = false;
    } finally {
      calib.btnCompute.disabled = false;
    }
  }

  async function calibReset() {
    const yes = await pumpConfirm({ title: 'Discard all captures and start over?', body: 'Every captured pair is cleared and calibration restarts from zero.', confirmLabel: 'Start over', danger: true });
    if (!yes) return;
    await fetch('/api/cv/api/v1/calibration/reset', { method: 'POST' });
  }

  function calibStartBoot() {
    if (calib.bootDone) return;
    calib.bootDone = true;
    calibStopPreviews();
    if (calib.el) calib.el.hidden = true;
    clearInterval(calib.pollTimer);
    calib.pollTimer = null;
    loadInitialSets();
    loadCameras();
    openSetsStream();
    openWallStream();
  }

  function calibAttachHandlers() {
    if (!calib.btnCap) return;
    calib.btnCap.addEventListener('click', calibCapture);
    calib.btnUndo.addEventListener('click', calibUndo);
    calib.btnCompute.addEventListener('click', calibCompute);
    calib.btnReset.addEventListener('click', calibReset);
  }

  async function calibPollOnce() {
    const s = await calibFetchState();
    if (!s) {
      // pump-cv unreachable → assume single-cam / no wizard needed and
      // boot the normal page rather than blocking the user.
      calibStartBoot();
      return;
    }
    if (s.phase === 'ready' || s.camera_count < 2) {
      calibStartBoot();
      return;
    }
    if (calib.el) calib.el.hidden = false;
    const camNames = Object.keys(s.captures || {});
    if (camNames.length === 0) {
      // Pump-cv hasn't registered cameras yet; fall back to the
      // configured names by hitting /api/v1/cameras.
      try {
        const r = await fetch('/api/cv/api/v1/cameras');
        if (r.ok) {
          const cams = await r.json();
          cams.forEach(c => { (s.captures = s.captures || {})[c.name] = 0; });
        }
      } catch (_) { /* ignore */ }
    }
    const finalCamNames = Object.keys(s.captures || {});
    if (finalCamNames.length >= 2) {
      calibBuildPrevs(finalCamNames);
      if (!calib.prevTimer) calibStartPreviews(finalCamNames);
    }
    calibUpdateStatus(s);
  }

  calibAttachHandlers();
  calibPollOnce();
  calib.pollTimer = setInterval(calibPollOnce, CALIB_POLL_MS);

  // ─── Boot ───────────────────────────────────────────────────────────
  // calibStartBoot() above triggers the rest of the wall view once
  // pump-cv reports ready (or is unreachable). Don't double-boot here.

  // PWA: register the service worker for offline-resilient kiosk boot.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/wall/sw.js', { scope: '/wall/' })
      .catch(err => console.warn('wall: SW registration failed', err));
  }
})();
