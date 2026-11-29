// PUMP CV admin panel.
//
// All live data comes from pump-cv via /api/cv/* (proxied by PUMP).
// Each tab degrades gracefully: if the backing endpoint is missing or
// pump-cv is down, the tab shows the error inline rather than breaking
// the page.

(function() {
  'use strict';

  // ─── Tab switching (WAI-ARIA tabs: arrow keys, Home/End) ───────────
  const tabs = Array.from(document.querySelectorAll('.admin-tab'));
  const panes = document.querySelectorAll('.admin-pane');
  const loaders = {};   // tab name → load function (called on first activation)
  const loaded = {};

  function activate(name, focus) {
    tabs.forEach(t => {
      const on = t.dataset.tab === name;
      t.classList.toggle('is-active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      t.tabIndex = on ? 0 : -1;
      if (on && focus) t.focus();
    });
    panes.forEach(p => p.classList.toggle('is-active', p.dataset.pane === name));
    if (loaders[name] && !loaded[name]) {
      loaded[name] = true;
      try { loaders[name](); } catch (e) { console.error(e); }
    }
  }
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => activate(t.dataset.tab));
    t.addEventListener('keydown', e => {
      let j = null;
      if (e.key === 'ArrowRight') j = (i + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') j = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') j = 0;
      else if (e.key === 'End') j = tabs.length - 1;
      if (j === null) return;
      e.preventDefault();
      activate(tabs[j].dataset.tab, true);
    });
  });

  // ─── Helpers ───────────────────────────────────────────────────────
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g,
    c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  async function cvFetch(path, opts) {
    const r = await fetch('/api/cv' + path, opts);
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      let detail = '';
      try { detail = JSON.parse(text).error || ''; } catch (_) { detail = text.slice(0, 200); }
      const err = new Error(detail || ('HTTP ' + r.status));
      err.status = r.status;
      err.detail = detail;
      throw err;
    }
    const ct = r.headers.get('Content-Type') || '';
    return ct.includes('json') ? r.json() : r.text();
  }

  // explain turns a failed pump-cv call into a sentence and a next step.
  function explain(e) {
    const st = e && e.status;
    const detail = (e && e.detail) || '';
    if (/PUMP_CV_URL is not configured/i.test(detail)) {
      return { title: 'The camera service isn’t connected to PUMP.',
               next: 'Set PUMP_CV_URL in the PUMP container environment to the pump-cv address, then restart PUMP.' };
    }
    if (st === 502 || st === 503 || st === 504) {
      return { title: 'pump-cv isn’t responding.',
               next: 'Check that the pump-cv pod is running and healthy. This page retries automatically.' };
    }
    if (st === 404) {
      return { title: 'This pump-cv version doesn’t provide this view.',
               next: 'Update pump-cv to a release that includes it.' };
    }
    if (!st) {
      return { title: 'Couldn’t reach PUMP.',
               next: 'Check your network connection; this page retries automatically.' };
    }
    return { title: 'pump-cv returned an error (HTTP ' + st + ').',
             next: 'See the pump-cv logs for details.' };
  }

  // showError renders a readable error card in place of the pane content.
  // For the live <pre> panes the card goes beside the <pre> (hidden while
  // failing) so the next successful poll can restore it via clearError.
  function showError(el, e) {
    const x = explain(e);
    const html = '<div class="admin-stub" role="alert"><strong>' + esc(x.title) + '</strong> ' +
                 esc(x.next) +
                 (e && e.detail ? '<div class="admin-stub-detail">Details: ' + esc(e.detail) + '</div>' : '') +
                 '</div>';
    if (el.tagName === 'PRE') {
      let card = el.previousElementSibling;
      if (!card || !card.classList.contains('admin-error-slot')) {
        card = document.createElement('div');
        card.className = 'admin-error-slot';
        el.parentNode.insertBefore(card, el);
      }
      card.innerHTML = html;
      el.hidden = true;
    } else {
      el.innerHTML = html;
    }
  }
  function clearError(el) {
    const card = el.previousElementSibling;
    if (card && card.classList.contains('admin-error-slot')) card.remove();
    el.hidden = false;
  }

  // ─── Pipeline state (live, polled) ─────────────────────────────────
  loaders.state = function() {
    const el = document.getElementById('paneState');
    async function tick() {
      try {
        const data = await cvFetch('/api/v1/state');
        clearError(el);
        el.textContent = JSON.stringify(data, null, 2);
      } catch (e) { showError(el, e); }
    }
    tick();
    setInterval(tick, 2000);
  };

  // ─── Metrics (Prometheus text format) ──────────────────────────────
  loaders.metrics = function() {
    const el = document.getElementById('paneMetrics');
    async function tick() {
      try {
        const text = await cvFetch('/metrics');
        clearError(el);
        el.textContent = text;
      } catch (e) { showError(el, e); }
    }
    tick();
    setInterval(tick, 5000);
  };

  // ─── Threshold sliders (hot-reload) ───────────────────────────────
  loaders.thresholds = function() {
    const el = document.getElementById('paneThresholds');
    cvFetch('/api/v1/thresholds').then(cfg => {
      el.innerHTML = '';
      const fields = [
        ['rep.min_amplitude_deg',   'Rep min amplitude (deg)',  5,  60, 1],
        ['rep.min_period_s',        'Rep min period (s)',       0.2, 3, 0.1],
        ['rep.smoothing_window',    'Rep smoothing window',     3,  21, 2],
        ['set_boundary.quiet_seconds', 'Set quiet seconds',     5,  120, 1],
        ['confidence_threshold',    'Confidence threshold',     0,  1, 0.01],
      ];
      const updated = {};
      fields.forEach(([key, label, min, max, step]) => {
        const value = key.split('.').reduce((o, k) => o && o[k], cfg);
        const row = document.createElement('div');
        row.className = 'admin-slider-row';
        const id = 'thr-' + key.replace(/[^a-z0-9]+/gi, '-');
        row.innerHTML = `
          <label for="${id}">${esc(label)}</label>
          <input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${esc(value)}">
          <output class="value" for="${id}">${esc(value)}</output>
        `;
        const input = row.querySelector('input');
        const span  = row.querySelector('.value');
        input.addEventListener('input', () => {
          span.textContent = input.value;
          updated[key] = parseFloat(input.value);
          saveBtn.disabled = false;
        });
        el.appendChild(row);
      });
      const saveBtn = document.createElement('button');
      saveBtn.className = 'admin-save-btn';
      saveBtn.textContent = 'Apply (hot-reload)';
      saveBtn.disabled = true;
      saveBtn.addEventListener('click', async () => {
        try {
          await cvFetch('/api/v1/thresholds', {
            method: 'PATCH',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(updated),
          });
          saveBtn.disabled = true;
          status.innerHTML = '';
          saveBtn.textContent = 'Applied ✓';
          setTimeout(() => saveBtn.textContent = 'Apply (hot-reload)', 2000);
        } catch (e) {
          saveBtn.textContent = 'Apply (hot-reload)';
          saveBtn.disabled = false;
          showError(status, e);
          status.querySelector('.admin-stub').insertAdjacentText('afterbegin', 'Thresholds not applied. ');
        }
      });
      el.appendChild(saveBtn);
      const status = document.createElement('div');
      status.className = 'admin-save-status';
      el.appendChild(status);
    }).catch(e => showError(el, e));
  };

  // ─── Prototype manager ────────────────────────────────────────────
  loaders.prototypes = function() {
    const el = document.getElementById('panePrototypes');
    function render() {
      cvFetch('/api/v1/prototypes').then(list => {
        if (!list.length) {
          el.innerHTML = '<div class="admin-empty">No prototypes recorded yet. Record a reference clip from an exercise’s edit page in the Library.</div>';
          return;
        }
        el.innerHTML = '<div class="admin-list">' + list.map(p => `
          <div class="admin-list-row" data-path="${esc(p.path)}">
            <div>
              <div class="name">${esc(p.exercise_name)}</div>
              <div class="meta">${esc(p.frames)} frames · from ${esc(p.source_clip || '(unknown)')}</div>
            </div>
            <div class="meta admin-path">${esc(p.path)}</div>
            <button type="button" class="danger" data-action="delete" aria-label="Delete prototype ${esc(p.exercise_name)}">Delete</button>
          </div>
        `).join('') + '</div>';
        el.querySelectorAll('button[data-action="delete"]').forEach(btn => {
          btn.addEventListener('click', async () => {
            const row = btn.closest('.admin-list-row');
            const path = row.dataset.path;
            const name = row.querySelector('.name').textContent;
            const yes = await pumpConfirm({ title: 'Delete this reference clip for ' + name + '?', body: 'pump-cv stops using it to recognise the exercise. This cannot be undone.', confirmLabel: 'Delete clip', danger: true });
            if (!yes) return;
            try {
              await cvFetch('/api/v1/prototypes?path=' + encodeURIComponent(path),
                            { method: 'DELETE' });
              render();
            } catch (e) { const x = explain(e); pumpAlert({ title: 'Prototype not deleted', body: x.title + ' ' + x.next }); }
          });
        });
      }).catch(e => showError(el, e));
    }
    render();
  };

  // ─── Snapshot gallery ─────────────────────────────────────────────
  loaders.snapshots = function() {
    const el = document.getElementById('paneSnapshots');
    cvFetch('/api/v1/snapshots').then(list => {
      if (!list.length) {
        el.innerHTML = '<div class="admin-empty">No snapshots saved yet. pump-cv saves one each time it closes a set.</div>';
        return;
      }
      el.innerHTML = '<div class="admin-gallery">' + list.map(s => `
        <a class="admin-gallery-tile" href="/api/cv/api/v1/snapshots/${encodeURIComponent(s.path)}" target="_blank" rel="noopener">
          <img src="/api/cv/api/v1/snapshots/${encodeURIComponent(s.path)}" alt="Set snapshot ${esc(s.path)}" loading="lazy" width="220" height="140">
          <div class="caption">${esc(s.path)}</div>
        </a>
      `).join('') + '</div>';
    }).catch(e => showError(el, e));
  };

  // ─── Cameras ──────────────────────────────────────────────────────
  loaders.cameras = function() {
    const el = document.getElementById('paneCameras');
    function tick() {
      cvFetch('/api/v1/cameras').then(data => {
        if (!data.length) {
          el.innerHTML = '<div class="admin-empty">No cameras registered. pump-cv may still be starting its pose source; this list refreshes every 5 seconds.</div>';
          return;
        }
        el.innerHTML = '<div class="admin-list">' + data.map(c => `
          <div class="admin-list-row">
            <div>
              <div class="name">${esc(c.name)}</div>
              <div class="meta">${esc(c.source)} · ${c.fps ? c.fps.toFixed(1) + ' fps' : 'no signal'}</div>
            </div>
            <div class="meta">${c.connected ? '● connected' : '○ disconnected'}</div>
          </div>
        `).join('') + '</div>';
      }).catch(e => showError(el, e));
    }
    tick();
    setInterval(tick, 5000);
  };

  // ─── HSV mask preview ─────────────────────────────────────────────
  loaders.hsv = function() {
    const el = document.getElementById('paneHsv');
    el.innerHTML = `
      <div class="admin-hsv">
        <div>
          <label class="admin-file-label" for="hsvFile">Source image</label>
          <input type="file" id="hsvFile" accept="image/*">
          <div id="hsvSliders"></div>
          <div id="hsvStatus" class="admin-save-status"></div>
        </div>
        <div>
          <h3>Original</h3>
          <img id="hsvOrig" class="admin-hsv-img" alt="Uploaded source image" hidden>
          <p class="admin-muted" id="hsvEmpty">Choose an image to preview the mask.</p>
          <h3>Mask</h3>
          <img id="hsvMask" class="admin-hsv-img admin-hsv-mask" alt="HSV mask preview" hidden>
        </div>
      </div>
    `;
    const sliders = document.getElementById('hsvSliders');
    const ranges = [
      ['h_lo', 'Hue low',    0, 180,   0],
      ['h_hi', 'Hue high',   0, 180, 180],
      ['s_lo', 'Sat low',    0, 255, 100],
      ['s_hi', 'Sat high',   0, 255, 255],
      ['v_lo', 'Val low',    0, 255,  60],
      ['v_hi', 'Val high',   0, 255, 255],
    ];
    const state = {};
    ranges.forEach(([key, label, min, max, def]) => {
      state[key] = def;
      const row = document.createElement('div');
      row.className = 'admin-slider-row';
      row.innerHTML = `<label for="hsv-${key}">${label}</label>
                       <input type="range" id="hsv-${key}" min="${min}" max="${max}" value="${def}">
                       <output class="value" for="hsv-${key}">${def}</output>`;
      const inp = row.querySelector('input');
      const val = row.querySelector('.value');
      inp.addEventListener('input', () => {
        val.textContent = inp.value;
        state[key] = parseInt(inp.value, 10);
        debouncedRefresh();
      });
      sliders.appendChild(row);
    });

    let _file = null;
    const hsvFile = document.getElementById('hsvFile');
    const hsvOrig = document.getElementById('hsvOrig');
    const hsvMask = document.getElementById('hsvMask');
    hsvFile.addEventListener('change', () => {
      const f = hsvFile.files[0];
      if (!f) return;
      _file = f;
      hsvOrig.src = URL.createObjectURL(f);
      hsvOrig.hidden = false;
      document.getElementById('hsvEmpty').hidden = true;
      refresh();
    });

    let timer = null;
    function debouncedRefresh() {
      clearTimeout(timer);
      timer = setTimeout(refresh, 150);
    }
    async function refresh() {
      if (!_file) return;
      const fd = new FormData();
      fd.append('image', _file);
      Object.entries(state).forEach(([k, v]) => fd.append(k, v));
      try {
        const r = await fetch('/api/cv/api/v1/hsv-preview', { method: 'POST', body: fd });
        if (!r.ok) { const err = new Error('HTTP ' + r.status); err.status = r.status; throw err; }
        const blob = await r.blob();
        hsvMask.src = URL.createObjectURL(blob);
        hsvMask.hidden = false;
        document.getElementById('hsvStatus').innerHTML = '';
      } catch (e) {
        console.error('hsv preview failed', e);
        showError(document.getElementById('hsvStatus'), e);
      }
    }
  };

  // Activate the default tab.
  activate('state');
})();
