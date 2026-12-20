/* RentCreeb admin dashboard — plain JS, no build step. Served by the API at /admin; talks to /api/v1/admin. */
(function () {
  'use strict';
  var API = '/api/v1';
  var PAGE = 20;
  var KEY = 'rc_admin_session';
  var session = load();
  var me = null;
  var counts = {};
  var agent = { available: false, known: false, seen: {} }; // live-chat availability + chats already announced

  // ───────── helpers ─────────
  function load() { try { return JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch (e) { return null; } }
  function save(s) { session = s; try { s ? sessionStorage.setItem(KEY, JSON.stringify(s)) : sessionStorage.removeItem(KEY); } catch (e) {} }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function safeUrl(u) { return /^https?:\/\//i.test(String(u || '')) ? esc(u) : ''; }
  function naira(k) { var n = Number(k || 0) / 100; return '₦' + n.toLocaleString('en-NG', { maximumFractionDigits: n % 1 ? 2 : 0 }); }
  function toKobo(v) { var n = Number(String(v == null ? '' : v).replace(/[₦,\s]/g, '')); return isFinite(n) && n > 0 ? Math.round(n * 100) : null; }
  function when(iso) { if (!iso) return '—'; var d = new Date(iso); return d.toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' }) + ' ' + d.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' }); }
  function day(iso) { if (!iso) return '—'; return new Date(iso).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' }); }
  function ago(iso) { if (!iso) return ''; var m = Math.round((Date.now() - Date.parse(iso)) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + 'h ago' : Math.round(m / 1440) + 'd ago'; }
  function name(p) { return p ? esc([p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || 'Unnamed') : '—'; }
  function plainName(p) { return p ? ([p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || 'Unnamed') : ''; }
  function userLink(p) { return p && p.id ? '<a href="#/users/' + esc(p.id) + '">' + name(p) + '</a>' : name(p); }
  function initials(p) { var f = (p && p.first_name) || ''; var l = (p && p.last_name) || ''; return esc(((f.charAt(0) + l.charAt(0)) || '?').toUpperCase()); }
  function avatar(p) { return '<div class="avatar">' + (p && safeUrl(p.avatar_url) ? '<img alt="" src="' + safeUrl(p.avatar_url) + '">' : initials(p)) + '</div>'; }
  function badge(text, tone) { return '<span class="badge ' + (tone || '') + '">' + esc(text) + '</span>'; }
  var TONE = { approved: 'ok', success: 'ok', resolved: 'ok', active: 'ok', completed: 'ok', released: 'ok', confirmed: 'ok', paid: 'ok', rented: 'ok', accepted: 'ok',
    closed: 'grey', pending: 'warn', open: 'warn', investigating: 'warn', in_progress: 'warn', manual_review: 'warn', held: 'warn', pending_payment: 'warn', due: 'warn', ringing: 'warn',
    assigned: 'warn', diagnosing: 'warn', awaiting_approval: 'warn', awaiting_confirmation: 'warn', job_posted: 'warn',
    rejected: 'bad', failed: 'bad', overdue: 'bad', declined: 'bad', reversed: 'bad', cancelled: 'grey', dismissed: 'grey', refunded: 'grey', unlisted: 'grey', paused: 'grey',
    archived: 'grey', expired: 'grey', ended: 'grey', draft: 'grey',
    subscribed: 'ok', sent: 'ok', delivered: 'ok', sending: 'warn', scheduled: 'warn', queued: 'warn', unsubscribed: 'grey', skipped: 'grey', bounced: 'bad', complained: 'bad' };
  function statusBadge(s) { return badge(String(s || '—').replace(/_/g, ' '), TONE[s]); }
  function label(s) { return esc(String(s || '—').replace(/_/g, ' ')); }
  function qs(o) { var p = []; Object.keys(o).forEach(function (k) { if (o[k] !== undefined && o[k] !== null && o[k] !== '') p.push(encodeURIComponent(k) + '=' + encodeURIComponent(o[k])); }); return p.length ? '?' + p.join('&') : ''; }
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function toast(msg, bad) {
    var el = document.createElement('div'); el.className = 't' + (bad ? ' bad' : ''); el.textContent = msg;
    $('#toast').appendChild(el); setTimeout(function () { el.remove(); }, 4000);
  }
  function kv(pairs) { return '<dl class="kv">' + pairs.filter(Boolean).map(function (p) { return '<dt>' + esc(p[0]) + '</dt><dd>' + (p[1] == null || p[1] === '' ? '—' : p[1]) + '</dd>'; }).join('') + '</dl>'; }

  // ───────── API ─────────
  var refreshing = null;
  function refreshSession() {
    if (!refreshing) refreshing = fetch(API + '/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: session.refresh_token }) })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('expired')); })
      .then(function (j) { save(j.session); })
      .finally(function () { refreshing = null; });
    return refreshing;
  }
  /**
   * Speed: identical GETs already on their way share one request, and slow-changing reference data
   * (mailing lists, templates, set-up status, search results, video previews) is reused for a short while.
   * Any change (POST/PATCH/PUT/DELETE) clears the reuse cache, so what you see after an action is always fresh.
   */
  var inflight = {}; var getCache = {};
  var CACHE_RULES = [[/^\/admin\/mailing\/(lists|templates|status)$/, 60000], [/^\/admin\/search\?/, 20000], [/^\/properties\/video-preview\?/, 600000]];
  function cacheTtl(path) { for (var i = 0; i < CACHE_RULES.length; i++) if (CACHE_RULES[i][0].test(path)) return CACHE_RULES[i][1]; return 0; }
  function api(path, opts) {
    var method = (opts && opts.method) || 'GET';
    if (method !== 'GET') { if (!opts.keepCache) getCache = {}; return rawApi(path, opts); }
    var hit = getCache[path]; if (hit && Date.now() - hit.at < cacheTtl(path)) return Promise.resolve(hit.data);
    if (inflight[path]) return inflight[path];
    var p = rawApi(path, opts).then(function (d) { if (cacheTtl(path)) getCache[path] = { at: Date.now(), data: d }; return d; });
    inflight[path] = p;
    var clear = function () { delete inflight[path]; }; p.then(clear, clear);
    return p;
  }
  function rawApi(path, opts, retried) {
    opts = opts || {};
    var headers = { 'Content-Type': 'application/json' };
    if (session && session.access_token) headers.Authorization = 'Bearer ' + session.access_token;
    return fetch(API + path, { method: opts.method || 'GET', headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined })
      .then(function (res) {
        if (res.status === 401 && !retried && session && session.refresh_token && path.indexOf('/auth/') !== 0) {
          return refreshSession().then(function () { return rawApi(path, opts, true); })
            .catch(function () { logout('Your session expired. Please sign in again.'); throw new Error('Session expired'); });
        }
        if (res.status === 204) return null;
        return res.json().catch(function () { return {}; }).then(function (j) {
          if (!res.ok) { var vd = j.error && j.error.code === 'VALIDATION_ERROR' && Array.isArray(j.error.details) ? j.error.details.slice(0, 3).map(function (d) { return (d.path ? d.path.charAt(0).toUpperCase() + d.path.slice(1) + ': ' : '') + d.message; }).join(' · ') : ''; var e = new Error(vd || (j.error && j.error.message) || ('Request failed (' + res.status + ')')); e.status = res.status; e.code = j.error && j.error.code; e.redirect = j.error && j.error.details && j.error.details.redirect; throw e; }
          return j;
        });
      });
  }
  function post(path, body) { return api(path, { method: 'POST', body: body || {} }); }
  function act(promise, okMsg) {
    return promise.then(function (r) { if (okMsg) toast(okMsg); route(); return r; }).catch(function (e) { toast(e.message, true); throw e; });
  }
  /** Authenticated file download (CSV exports). */
  function download(path, filename, retried) {
    return fetch(API + path, { headers: { Authorization: 'Bearer ' + session.access_token } }).then(function (res) {
      if (res.status === 401 && !retried) return refreshSession().then(function () { return download(path, filename, true); });
      if (!res.ok) throw new Error('Export failed (' + res.status + ')');
      return res.blob().then(function (b) {
        var a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = filename; document.body.appendChild(a); a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000); toast('Export downloaded');
      });
    }).catch(function (e) { toast(e.message, true); });
  }

  /** Multipart upload (POST /uploads?folder=…) with the admin's token. Resolves to the first stored file. */
  function uploadFile(folder, file, retried) {
    var fd = new FormData(); fd.append('files', file, file.name);
    return fetch(API + '/uploads?folder=' + encodeURIComponent(folder), { method: 'POST', headers: { Authorization: 'Bearer ' + session.access_token }, body: fd }).then(function (res) {
      if (res.status === 401 && !retried) return refreshSession().then(function () { return uploadFile(folder, file, true); });
      return res.json().catch(function () { return {}; }).then(function (j) {
        if (!res.ok) throw new Error((j.error && j.error.message) || ('Upload failed (' + res.status + ')'));
        return j.files[0];
      });
    });
  }
  /** Full-screen photo viewer. */
  function lightbox(url, caption) {
    if (!safeUrl(url)) return;
    var root = $('#modal-root');
    root.innerHTML = '<div class="backdrop lightbox" role="dialog" aria-modal="true" aria-label="Photo"><img alt="" src="' + safeUrl(url) + '">' +
      '<div class="lightbox-bar"><span>' + esc(caption || '') + '</span><a class="btn sm" target="_blank" rel="noopener" href="' + safeUrl(url) + '">Open original</a><button class="btn sm" id="lb-close">Close</button></div></div>';
    var close = function () { root.innerHTML = ''; document.removeEventListener('keydown', onKey); };
    var onKey = function (e) { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    $('#lb-close').onclick = close;
    $('.lightbox').onclick = function (e) { if (e.target.classList.contains('lightbox')) close(); };
  }
  /** Video tour cards for listing links; titles and thumbnails load from the host (cached by the API). */
  var YT = /(?:youtube(?:-nocookie)?\.com\/(?:watch\?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})/;
  function videoCards(urls) {
    return '<div class="video-cards">' + (urls || []).map(function (u) {
      var yt = YT.exec(u); var thumb = yt ? 'https://i.ytimg.com/vi/' + yt[1] + '/hqdefault.jpg' : '';
      return '<a class="video-card" target="_blank" rel="noopener" href="' + safeUrl(u) + '" data-vurl="' + esc(u) + '"><div class="vthumb"' + (thumb ? ' style="background-image:url(' + esc(thumb) + ')"' : '') + '><span class="play">\u25B6</span></div>' +
        '<div class="vmeta"><b class="vtitle">' + esc(u.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60)) + '</b><span class="faint vprov">Video link</span></div></a>';
    }).join('') + '</div>';
  }
  function fillVideoCards() {
    $$('[data-vurl]').forEach(function (el) {
      api('/properties/video-preview' + qs({ url: el.dataset.vurl })).then(function (j) {
        var p = j.preview; if (!p) return;
        if (p.thumbnail && safeUrl(p.thumbnail)) $('.vthumb', el).style.backgroundImage = 'url("' + p.thumbnail.replace(/"/g, '') + '")';
        $('.vtitle', el).textContent = p.title || p.url.replace(/^https?:\/\/(www\.)?/, '');
        $('.vprov', el).textContent = p.providerName + (p.author ? ' \u00b7 ' + p.author : '');
      }).catch(function () {});
    });
  }

  // ───────── dialogs ─────────
  /**
   * form({ title, body, fields: [{ name, label, type: text|textarea|select|checkbox|number|money|date|checks, options, value, required, min, placeholder, hint }],
   *        confirm, danger, wide, html }) → Promise<values|null>
   */
  function form(opts) {
    return new Promise(function (resolve) {
      var root = $('#modal-root');
      var fields = (opts.fields || []).map(function (f, i) {
        var id = 'f-' + i; var req = f.required ? ' required' : '';
        var hint = f.hint ? '<span class="hint">' + esc(f.hint) + '</span>' : '';
        if (f.type === 'checkbox') return '<label class="check"><input type="checkbox" id="' + id + '"' + (f.value ? ' checked' : '') + '><span>' + esc(f.label) + (f.hint ? '<br><span class="faint">' + esc(f.hint) + '</span>' : '') + '</span></label>';
        if (f.type === 'checks') return '<div class="field"><span>' + esc(f.label) + '</span><div class="checks" id="' + id + '">' + f.options.map(function (o) { return '<label class="check"><input type="checkbox" value="' + esc(o[0]) + '"' + ((f.value || []).indexOf(o[0]) >= 0 ? ' checked' : '') + '><span>' + esc(o[1]) + '</span></label>'; }).join('') + '</div>' + hint + '</div>';
        var input;
        if (f.type === 'textarea') input = '<textarea class="input" id="' + id + '" placeholder="' + esc(f.placeholder || '') + '"' + req + '>' + esc(f.value || '') + '</textarea>';
        else if (f.type === 'select') input = '<select class="input" id="' + id + '">' + f.options.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (String(o[0]) === String(f.value) ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select>';
        else input = '<input class="input" id="' + id + '" type="' + (f.type === 'money' ? 'text' : f.type || 'text') + '" inputmode="' + (f.type === 'money' || f.type === 'number' ? 'decimal' : 'text') + '" value="' + esc(f.value == null ? '' : f.value) + '" placeholder="' + esc(f.placeholder || (f.type === 'money' ? '₦0' : '')) + '"' + req + '>';
        return '<label class="field"><span>' + esc(f.label) + '</span>' + input + hint + '</label>';
      }).join('');
      root.innerHTML = '<div class="backdrop"><form class="card modal' + (opts.wide ? ' wide' : '') + '" role="dialog" aria-modal="true" aria-labelledby="m-title" novalidate><h2 id="m-title">' + esc(opts.title) + '</h2>' +
        (opts.body ? '<p class="muted" style="margin:0">' + esc(opts.body) + '</p>' : '') + (opts.html || '') + fields +
        '<div class="row sticky-actions" style="justify-content:flex-end"><button type="button" class="btn" id="m-cancel">' + (opts.fields || opts.confirm ? 'Cancel' : 'Close') + '</button>' +
        (opts.confirm !== false ? '<button type="submit" class="btn ' + (opts.danger ? 'danger' : 'primary') + '" id="m-ok">' + esc(opts.confirm || 'Confirm') + '</button>' : '') + '</div></form></div>';
      var close = function (v) { root.innerHTML = ''; document.removeEventListener('keydown', onKey); resolve(v); };
      var onKey = function (e) { if (e.key === 'Escape') close(null); };
      document.addEventListener('keydown', onKey);
      $('#m-cancel').onclick = function () { close(null); };
      $('.backdrop').onclick = function (e) { if (e.target.classList.contains('backdrop')) close(null); };
      var first = $('.modal .input'); if (first) setTimeout(function () { first.focus(); }, 30);
      $('.modal').onsubmit = function (e) {
        e.preventDefault();
        var out = {}; var bad = null;
        (opts.fields || []).forEach(function (f, i) {
          var el = $('#f-' + i); var v;
          if (f.type === 'checkbox') v = el.checked;
          else if (f.type === 'checks') v = $$('input:checked', el).map(function (x) { return x.value; });
          else v = el.value.trim();
          if (f.type === 'money' && v !== '') { var k = toKobo(v); if (k == null && !bad) bad = [el, 'Enter an amount in naira']; v = k; }
          if (f.type === 'number' && v !== '') v = Number(v);
          if (f.required && (v === '' || v == null) && !bad) bad = [el, 'Please fill in “' + f.label + '”'];
          if (f.min && typeof v === 'string' && v.length < f.min && (f.required || v.length) && !bad) bad = [el, '“' + f.label + '” needs at least ' + f.min + ' characters'];
          out[f.name] = v === '' ? undefined : v;
        });
        if (bad) { bad[0].focus(); toast(bad[1], true); return; }
        close(out);
      };
    });
  }
  /** Back-compat wrapper: a reason box and/or a select. */
  function ask(o) {
    var fields = [];
    if (o.select) fields.push({ name: 'value', label: o.selectLabel || 'Status', type: 'select', options: o.select, value: o.value });
    if (o.label) fields.push({ name: 'text', label: o.label, type: 'textarea', placeholder: o.placeholder, required: o.required, min: o.required ? 3 : 0 });
    return form({ title: o.title, body: o.body, fields: fields, confirm: o.confirm, danger: o.danger }).then(function (v) { return v ? { text: v.text || '', value: v.value } : null; });
  }
  function reason(title, labelText, opts) {
    opts = opts || {};
    return form({ title: title, body: opts.body, fields: [{ name: 'reason', label: labelText || 'Reason (kept in the audit log)', type: 'textarea', required: true, min: 3, placeholder: opts.placeholder }].concat(opts.extra || []),
      confirm: opts.confirm || 'Confirm', danger: opts.danger });
  }

  // ───────── shell ─────────
  var NAV = [
    ['Dashboard', [['overview', 'Overview'], ['controls', 'Control centre'], ['system', 'System & settings'], ['monitoring', 'Monitoring']]],
    ['Review queues', [['issues', 'All issues'], ['verifications', 'ID verification', 'manualVerifications'], ['listings', 'Listings', 'pendingProperties'], ['artisans', 'Artisans', 'pendingArtisans'], ['artisan-queue', 'Artisan reviews'], ['agent-queue', 'Agent reviews'], ['tenant-cases', 'Complaints'], ['property-queue', 'Property reviews'],
      ['reports', 'Reports', 'openReports'], ['scam', 'Scam alerts', 'scamAlerts'], ['reviews', 'Reviews', 'flaggedReviews'], ['support', 'Support', 'openTickets'], ['feedback', 'App feedback']]],
    ['People', [['users', 'Users'], ['trust', 'Trust reviews'], ['waitlist', 'Waitlist']]],
    ['Hiring', [['career-applications', 'Applications'], ['careers', 'Open roles']]],
    ['Money', [['finance', 'Finance'], ['kpis', 'KPI dashboard'], ['payments', 'Payments', 'stuckPayments'], ['bookings', 'Bookings'], ['escrow', 'Protected payments'], ['withdrawals', 'Withdrawals', 'pendingWithdrawals'], ['fees', 'Fees & commissions'], ['subscriptions', 'Subscriptions & plans'], ['promotions', 'Promotions'], ['partners', 'Partners & referrals']]],
    ['Operations', [['tenancies', 'Tenancies'], ['maintenance', 'Maintenance tickets'], ['activity', 'App activity'], ['jobs', 'Jobs'], ['artisan-market', 'Artisan marketplace'], ['agent-market', 'Agent OS'], ['tenant-ops', 'Tenant OS'], ['property-ops', 'Property OS'], ['co-tenancy', 'Co-Tenancy'], ['business-tools', 'Business tools'], ['rentsave', 'RentKeepa']]],
    ['Mailing', [['mailing', 'Overview'], ['mail-campaigns', 'Campaigns'], ['mail-automations', 'Automations'], ['mail-contacts', 'Contacts'], ['mail-lists', 'Lists & sign-up form'], ['mail-templates', 'Templates']]],
    ['Platform', [['web-analytics', 'Website analytics'], ['seo', 'SEO'], ['media', 'Files & images'], ['assistant', 'AI Assistant'], ['announcements', 'Announcements'], ['audit', 'Audit log']]],
  ];
  // Admin managers (role admin_manager) see only these sections; the API enforces the same limits (src/routes/admin/access.ts).
  var MANAGER_SECTIONS = ['career-applications', 'careers', 'overview', 'issues', 'maintenance', 'activity', 'web-analytics', 'verifications', 'listings', 'artisans', 'artisan-queue', 'agent-queue', 'tenant-cases', 'property-queue', 'reports', 'scam', 'reviews', 'support', 'feedback', 'users', 'trust', 'waitlist', 'bookings', 'tenancies', 'jobs', 'rentsave', 'co-tenancy'];
  function isAdminRole(role) { return role === 'admin' || role === 'admin_manager'; }
  function isManager() { return !!me && me.role === 'admin_manager'; }
  function canSee(section) { return !isManager() || MANAGER_SECTIONS.indexOf(section) >= 0; }
  function visibleNav() { return NAV.map(function (g) { return [g[0], g[1].filter(function (n) { return canSee(n[0]); })]; }).filter(function (g) { return g[1].length; }); }
  var ALL_NAV = []; NAV.forEach(function (g) { ALL_NAV = ALL_NAV.concat(g[1]); });
  // Line icons (24×24, stroke) for the sidebar and controls.
  var ICON_PATHS = {
    'agent-queue': 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M16 11l2 2 4-4',
    'agent-market': 'M3 21h18M5 21V7l7-4 7 4v14M9 21v-6h6v6',
    'property-queue': 'M3 21h18M5 21V8l7-5 7 5v13M9 13h6M9 17h6',
    'web-analytics': 'M3 3v18h18M7 15l4-4 3 3 6-6',
    seo: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-5-5',
    'business-tools': 'M4 4h16v12H5.17L4 17.17V4zM8 8h8M8 12h5',
    'property-ops': 'M3 3v18h18M7 15l4-4 3 3 5-6',
    'tenant-cases': 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2zM12 7v4M12 15h.01',
    'tenant-ops': 'M3 10l9-7 9 7v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM9 22V12h6v10',
    issues: 'M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z',
    activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
    maintenance: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94z',
    'co-tenancy': 'M3 10l9-7 9 7v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM9 22v-6M15 22v-6M12 3v19',
    'artisan-queue': 'M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11',
    'artisan-market': 'M3 3h18v4H3zM5 7v14h14V7M9 11h6',
    overview: 'M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3z',
    controls: 'M12 2v10M18.36 6.64a9 9 0 1 1-12.73 0',
    monitoring: 'M3 12h4l3-8 4 16 3-8h4',
    system: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
    verifications: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM9 12l2 2 4-4',
    listings: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
    artisans: 'M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z',
    reports: 'M4 22V4M4 4h12l-2 4 2 4H4',
    scam: 'M12 2 3 6v6c0 5 3.8 9.4 9 10 5.2-.6 9-5 9-10V6zM12 8v5M12 16h.01',
    reviews: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z',
    support: 'M3 14v-2a9 9 0 0 1 18 0v2M21 14v3a2 2 0 0 1-2 2h-1v-6h3zM3 14v3a2 2 0 0 0 2 2h1v-6H3z',
    feedback: 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12zM8.5 13.5s1.2 1.5 3.5 1.5 3.5-1.5 3.5-1.5M9 9.5h.01M15 9.5h.01',
    waitlist: 'M9 3h6v3H9zM6 4H5a1 1 0 0 0-1 1v15a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V5a1 1 0 0 0-1-1h-1M8 12h8M8 16h5',
    users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8',
    finance: 'M3 3v18h18M7 15v2M11 11v6M15 7v10M19 12v5',
    fees: 'M19 5 5 19M6.5 9a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM17.5 20a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
    payments: 'M2 7a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zM2 10h20M6 15h4',
    bookings: 'M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM16 2v4M8 2v4M3 10h18',
    escrow: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
    withdrawals: 'M12 19V5M5 12l7-7 7 7M5 21h14',
    subscriptions: 'M12 2 2 7l10 5 10-5zM2 17l10 5 10-5M2 12l10 5 10-5',
    tenancies: 'M7.5 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM11 12h10M18 12v3M21 12v2',
    jobs: 'M3 8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM9 6V4h6v2M3 13h18',
    rentsave: 'M5 6a7 3 0 1 0 14 0a7 3 0 1 0-14 0M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6',
    mailing: 'M3 5h18v14H3zM3 6l9 7 9-7',
    'mail-campaigns': 'M22 2 11 13M22 2l-7 20-4-9-9-4z',
    'mail-automations': 'M13 2 3 14h9l-1 8 10-12h-9z',
    'mail-contacts': 'M4 4a2 2 0 0 1 2-2h12v20H6a2 2 0 0 1-2-2zM12 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM8 17a4 4 0 0 1 8 0',
    'mail-lists': 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
    'mail-templates': 'M3 3h18v18H3zM3 9h18M9 21V9',
    announcements: 'M3 11v2a1 1 0 0 0 1 1h3l7 5V5L7 10H4a1 1 0 0 0-1 1zM18 8a5 5 0 0 1 0 8',
    audit: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2',
    careers: 'M3 7h18v13H3zM8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13h18',
    'career-applications': 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M19 8v6M22 11h-6',
    assistant: 'M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9zM19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9zM5 3l.6 1.4L7 5l-1.4.6L5 7l-.6-1.4L3 5l1.4-.6z',
    media: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM21 15l-5-5L5 21',
    upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12',
    'chev-left': 'M15 18l-6-6 6-6', 'chev-down': 'M6 9l6 6 6-6', 'arrow-up': 'M12 19V5M5 12l7-7 7 7',
    bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0', plus: 'M12 5v14M5 12h14',
    refresh: 'M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5', star: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z',
    density: 'M3 6h18M3 12h18M3 18h18', copy: 'M9 9h11v11H9zM5 15H4V4h11v1', download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
    search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3',
    light: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
    dark: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
    auto: 'M2 4h20v13H2zM8 21h8M12 17v4',
    logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
    menu: 'M3 6h18M3 12h18M3 18h18',
    check: 'M20 6 9 17l-5-5',
  };
  function icon(k, cls) {
    return '<svg class="' + (cls || 'ico') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + (ICON_PATHS[k] || ICON_PATHS.overview) + '"/></svg>';
  }

  // Theme: follows the OS unless the admin picks light or dark (remembered in this browser).
  var THEME_KEY = 'rc_admin_theme';
  var THEMES = { auto: 'System', light: 'Light', dark: 'Dark' };
  function getTheme() { try { var t = localStorage.getItem(THEME_KEY); return THEMES[t] ? t : 'auto'; } catch (e) { return 'auto'; } }
  function applyTheme(t) {
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t); else document.documentElement.removeAttribute('data-theme');
    try { t === 'auto' ? localStorage.removeItem(THEME_KEY) : localStorage.setItem(THEME_KEY, t); } catch (e) {}
  }
  applyTheme(getTheme());

  // "/" or Ctrl+K opens search & commands from anywhere (see openPalette).

  // ═════════ Page frame: sidebar (find, pinned, folding groups, icon rail) and top bar ═════════
  var PINS_KEY = 'rc_admin_pins', FOLD_KEY = 'rc_admin_folded', RAIL_KEY = 'rc_admin_rail', DENSITY_KEY = 'rc_admin_density';
  var sideScroll = 0; // the menu keeps its scroll position from page to page
  function pins() { return store(PINS_KEY, []).filter(function (s) { return canSee(s) && ALL_NAV.some(function (n) { return n[0] === s; }); }); }
  function navItem(n, section, pinned) {
    var c = n[2] && counts[n[2]] ? '<span class="badge" data-count="' + n[2] + '">' + counts[n[2]] + '</span>' : '';
    var isPinned = pins().indexOf(n[0]) >= 0;
    return '<a class="nav' + (section === n[0] ? ' on' : '') + '" href="#/' + n[0] + '" data-s="' + n[0] + '" data-find="' + esc((n[1] + ' ' + n[0]).toLowerCase()) + '" title="' + esc(n[1]) + '"' + (section === n[0] ? ' aria-current="page"' : '') + '>' +
      icon(n[0]) + '<span class="txt">' + esc(n[1]) + '</span>' + c +
      '<span class="pin' + (isPinned ? ' on' : '') + '" role="button" tabindex="-1" data-pin="' + n[0] + '" title="' + (isPinned ? 'Unpin' : 'Pin to the top') + '">' + icon('star', 'pin-ico') + '</span></a>';
  }
  function groupCount(items) { return items.reduce(function (t, n) { return t + (n[2] && counts[n[2]] ? Number(counts[n[2]]) || 0 : 0); }, 0); }
  function attentionItems() { return ALL_NAV.filter(function (n) { return n[2] && counts[n[2]] && canSee(n[0]); }); }
  var GROUP_ICONS = { Pinned: 'star', Dashboard: 'overview', 'Review queues': 'issues', People: 'users', Hiring: 'careers', Money: 'payments', Operations: 'activity', Mailing: 'mailing', Platform: 'system' };
  var openGroup = null; // the area whose pages the panel shows (null: the current page's area)
  function shell(section, title, sub, actions) {
    var group = ''; var pinned = pins(); var groups = visibleNav();
    groups.forEach(function (g) { g[1].forEach(function (n) { if (n[0] === section) group = g[0]; }); });
    var shown = openGroup && (openGroup === 'Pinned' ? pinned.length : groups.some(function (g) { return g[0] === openGroup; })) ? openGroup : (group || (groups[0] && groups[0][0]));
    var pinSec = pinned.length ? '<div class="nav-sec pinned' + (shown === 'Pinned' ? ' shown' : '') + '" data-g="Pinned"><div class="nav-group static"><span>Pinned</span></div><div class="nav-items"><div>' +
      pinned.map(function (s) { return navItem(ALL_NAV.filter(function (n) { return n[0] === s; })[0], section, true); }).join('') + '</div></div></div>' : '';
    var nav = pinSec + groups.map(function (g) {
      var gc = groupCount(g[1]);
      return '<div class="nav-sec' + (shown === g[0] ? ' shown' : '') + '" data-g="' + esc(g[0]) + '"><div class="nav-group static"><span>' + esc(g[0]) + '</span>' + (gc ? '<span class="gbadge">' + num(gc) + ' waiting</span>' : '') + '<span class="chev"></span></div>' +
        '<div class="nav-items"><div>' + g[1].map(function (n) { return navItem(n, section); }).join('') + '</div></div></div>';
    }).join('');
    var railBtns = (pinned.length ? [['Pinned', []]] : []).concat(groups).map(function (g) {
      var gc = g[0] === 'Pinned' ? 0 : groupCount(g[1]);
      return '<button type="button" class="rail-g' + (shown === g[0] ? ' on' : '') + (group === g[0] ? ' here' : '') + '" data-rg="' + esc(g[0]) + '" title="' + esc(g[0]) + '" aria-label="' + esc(g[0]) + '">' + icon(GROUP_ICONS[g[0]] || 'overview', '') + (gc ? '<i class="rail-dot" data-rg-count="' + esc(g[0]) + '"></i>' : '') + '<small>' + esc(g[0].replace('Review queues', 'Queues').replace('Operations', 'Ops').replace('Dashboard', 'Home')) + '</small></button>';
    }).join('');
    var theme = getTheme(); var rail = store(RAIL_KEY, false); var att = attentionItems(); var attTotal = groupCount(att);
    var creates = paletteActions().filter(function (a) { return /^(New|Email|Send|Upload|Export)/.test(a[0]) && canSee(a[1]); });
    $('#app').innerHTML = '<div class="shell v3' + (rail ? ' rail' : '') + '"><aside class="side" id="side" aria-label="Sections">' +
      '<div class="rail-col"><a class="rail-logo" href="#/overview" title="RentCreeb admin: overview" aria-label="RentCreeb admin">R</a><div class="rail-groups">' + railBtns + '</div>' +
      '<div class="rail-foot"><button id="theme" title="Theme: ' + THEMES[theme] + ' (click to change)" aria-label="Theme">' + icon(theme, '') + '</button><button id="density" title="Table spacing: ' + (getDensity() === 'compact' ? 'compact' : 'comfortable') + '" aria-label="Table spacing">' + icon('density', '') + '</button>' +
      '<button id="logout" class="logout" title="Sign out" aria-label="Sign out">' + icon('logout', '') + '</button><a class="rail-me" href="#/users/' + esc(me.id) + '" title="' + esc(plainName(me)) + '">' + avatar(me) + '</a></div></div>' +
      '<div class="panel-col"><div class="panel-head"><div><small>RentCreeb ' + (isManager() ? 'manager' : 'admin') + '</small><b id="panel-title">' + esc(shown) + '</b></div><button type="button" class="rail-btn" id="rail" title="Hide this panel ( [ )" aria-label="Hide the page list">' + icon('chev-left', '') + '</button></div>' +
      '<label class="side-find">' + icon('search', '') + '<input id="side-q" placeholder="Find any page" autocomplete="off" aria-label="Find a page"><kbd>.</kbd></label>' +
      '<nav class="side-nav" id="side-nav">' + nav + '<div class="side-none faint" hidden>No page matches.</div></nav>' +
      '<div class="side-foot"><div class="side-user">' + avatar(me) + '<div style="min-width:0"><b>' + name(me) + '</b><small>' + (isManager() ? 'Admin manager' : 'Administrator') + '</small></div></div>' +
      '<button id="avail" class="avail' + (agent.available ? ' on' : '') + '" title="When on, chats handed over by the AI Assistant can be assigned to you"><span class="sw"></span><span>' + (agent.available ? 'Available for live chats' : 'Away from live chats') + '</span></button></div></div></aside>' +
      '<div class="side-scrim" id="scrim"></div>' +
      '<main class="main"><div class="topbar"><button class="btn sm menu-btn" id="menu" aria-label="Open menu">' + icon('menu', '') + '</button>' +
      '<nav class="crumbs" aria-label="Breadcrumb"><a href="#/overview">Admin</a>' + (group ? '<span>/</span><span>' + esc(group) + '</span>' : '') + '<span>/</span><b>' + esc(title) + '</b></nav>' +
      '<form class="head-search" id="gsearch" role="search">' + icon('search', '') + '<input class="input" name="q" placeholder="Search people, listings, payments…" aria-label="Search and commands" autocomplete="off"><kbd>Ctrl K</kbd></form>' +
      '<div class="menu top-menu"><button type="button" class="btn icon-btn" title="Needs attention" aria-label="Needs attention">' + icon('bell', '') + (attTotal ? '<span class="dot-count" id="att-count">' + (attTotal > 99 ? '99+' : attTotal) + '</span>' : '') + '</button>' +
      '<div class="menu-list att-list"><div class="menu-title">Needs attention</div>' + (att.length ? att.map(function (n) { return '<a href="#/' + n[0] + '">' + icon(n[0]) + '<span>' + esc(n[1]) + '</span><b>' + num(counts[n[2]]) + '</b></a>'; }).join('') : '<div class="faint" style="padding:10px 12px">All clear. Nothing is waiting.</div>') + '</div></div>' +
      (creates.length ? '<div class="menu top-menu"><button type="button" class="btn primary sm create-btn">' + icon('plus', '') + '<span>Create</span></button><div class="menu-list">' + creates.map(function (a, i) { return '<button type="button" data-create="' + i + '">' + icon(a[1]) + esc(a[0]) + '</button>'; }).join('') + '</div></div>' : '') +
      '<button type="button" class="btn icon-btn" id="reload" title="Refresh this page (r)" aria-label="Refresh this page">' + icon('refresh', '') + '</button></div>' +
      '<div class="page">' +
      '<div class="head"><div class="head-main"><span class="head-ico">' + icon(section) + '</span><div><h1>' + esc(title) + '</h1>' + (sub ? '<p>' + esc(sub) + '</p>' : '') + '</div></div><div class="row">' + (actions || '') + '</div></div>' +
      (counts.maintenanceMode ? '<div class="alert bad" style="margin-bottom:16px"><b>Maintenance mode is ON.</b> The app is blocked for everyone except admins. <a href="#/system">Turn it off</a></div>' : '') +
      viewsBar(section) + '<div id="view"><div class="spinner" role="status" aria-label="Loading">Loading…</div></div></div></main>' +
      '<button type="button" class="to-top" id="to-top" aria-label="Back to top" title="Back to top">' + icon('arrow-up', '') + '</button></div>';
    $('#logout').onclick = function () { setAvailable(false, true); api('/auth/logout', { method: 'POST' }).catch(function () {}); logout(); };
    $('#avail').onclick = function () { setAvailable(!agent.available); };
    $('#theme').onclick = function () { var order = ['auto', 'light', 'dark']; applyTheme(order[(order.indexOf(getTheme()) + 1) % 3]); var b = $('#theme'); var t = getTheme(); b.innerHTML = icon(t, ''); b.title = 'Theme: ' + THEMES[t] + ' (click to change)'; toast('Theme: ' + THEMES[t]); };
    $('#density').onclick = function () { var d = getDensity() === 'compact' ? 'comfy' : 'compact'; keep(DENSITY_KEY, d); applyDensity(); $('#density').title = 'Table spacing: ' + (d === 'compact' ? 'compact' : 'comfortable'); toast(d === 'compact' ? 'Compact tables' : 'Comfortable tables'); };
    $('#rail').onclick = toggleRail;
    $('#reload').onclick = function () { getCache = {}; route(); };
    $('#to-top').onclick = function () { window.scrollTo({ top: 0, behavior: 'smooth' }); };
    $$('[data-create]').forEach(function (b) { b.onclick = function () { var a = creates[Number(b.dataset.create)]; if (a) a[2](); }; });
    $$('.top-menu > .btn').forEach(function (b) { b.onclick = function (e) { e.stopPropagation(); var m = b.parentElement; var open = m.classList.contains('open'); $$('.menu.open').forEach(function (x) { x.classList.remove('open'); }); if (!open) m.classList.add('open'); }; });
    var closeSide = function () { $('#side').classList.remove('open'); };
    $('#menu').onclick = function () { $('#side').classList.toggle('open'); };
    $('#scrim').onclick = closeSide;
    var sideNav = $('#side-nav');
    var showGroup = function (g) {
      openGroup = g; $('#panel-title').textContent = g;
      $$('.rail-g').forEach(function (b) { b.classList.toggle('on', b.dataset.rg === g); });
      $$('.nav-sec', sideNav).forEach(function (s) { s.classList.toggle('shown', s.dataset.g === g); });
      sideNav.scrollTop = 0;
    };
    $$('.rail-g').forEach(function (b) { b.onclick = function () { if ($('.shell.rail')) toggleRail(); showGroup(b.dataset.rg); }; });
    sideNav.addEventListener('click', function (e) {
      var pin = e.target.closest('[data-pin]');
      if (pin) { e.preventDefault(); e.stopPropagation(); var s = pin.dataset.pin; var list = pins(); var i = list.indexOf(s); if (i >= 0) list.splice(i, 1); else list.push(s); keep(PINS_KEY, list.slice(0, 12)); route(); return; }
      if (e.target.closest('.nav')) { openGroup = null; closeSide(); }
    });
    var findQ = $('#side-q');
    findQ.oninput = function () {
      var t = findQ.value.trim().toLowerCase(); var any = false;
      sideNav.classList.toggle('finding', !!t); $('#panel-title').textContent = t ? 'Search' : (openGroup || shown);
      $$('.nav-sec', sideNav).forEach(function (sec) {
        if (sec.dataset.g === 'Pinned' && t) { sec.hidden = true; return; }
        var hit = 0;
        $$('.nav', sec).forEach(function (a) { var ok = !t || a.dataset.find.indexOf(t) >= 0 || (sec.dataset.g || '').toLowerCase().indexOf(t) >= 0; a.hidden = !ok; if (ok) hit++; });
        sec.hidden = !hit; if (hit && t) any = true;
      });
      $('.side-none', sideNav).hidden = !t || any;
    };
    findQ.onkeydown = function (e) {
      if (e.key === 'Escape') { findQ.value = ''; findQ.oninput(); findQ.blur(); }
      if (e.key === 'Enter') { var first = $$('.nav', sideNav).filter(function (a) { return !a.hidden && !a.closest('[hidden]'); })[0]; if (first) { openGroup = null; location.hash = first.getAttribute('href'); findQ.value = ''; closeSide(); } }
    };
    $('#gsearch').onsubmit = function (e) { e.preventDefault(); var q = e.target.q.value.trim(); if (q.length >= 2) location.hash = '#/search' + qs({ q: q }); };
    $('#gsearch input').onfocus = function (e) { var v = e.target.value; e.target.value = ''; e.target.blur(); openPalette(v); };
    bindViewsBar(section); rememberPage(section, title);
    return $('#view');
  }
  function toggleRail() { var on = !store(RAIL_KEY, false); keep(RAIL_KEY, on); var s = $('.shell'); if (s) s.classList.toggle('rail', on); var b = $('#rail'); if (b) b.title = (on ? 'Expand menu' : 'Collapse menu') + ' ( [ )'; }
  function getDensity() { return store(DENSITY_KEY, 'comfy'); }
  function applyDensity() { document.documentElement.setAttribute('data-density', getDensity()); }
  applyDensity();
  /** Keeps every count in the menu, group headers and the "Needs attention" bell in step with `counts`. */
  function paintCounts() {
    $$('.side .nav[data-s]').forEach(function (a) {
      var n = ALL_NAV.filter(function (x) { return x[0] === a.dataset.s; })[0]; if (!n || !n[2]) return;
      var b = a.querySelector('.badge'); var c = counts[n[2]];
      if (c && !b) a.querySelector('.pin').insertAdjacentHTML('beforebegin', '<span class="badge">' + c + '</span>'); else if (b) { if (c) b.textContent = c; else b.remove(); }
    });
    $$('.side .nav-sec[data-g]').forEach(function (sec) {
      var g = visibleNav().filter(function (x) { return x[0] === sec.dataset.g; })[0]; if (!g) return;
      var gc = groupCount(g[1]); var gb = sec.querySelector('.gbadge');
      if (gc && !gb) sec.querySelector('.chev').insertAdjacentHTML('beforebegin', '<span class="gbadge">' + num(gc) + ' waiting</span>'); else if (gb) { if (gc) gb.textContent = num(gc) + ' waiting'; else gb.remove(); }
      var rb = $('.rail-g[data-rg="' + sec.dataset.g.replace(/"/g, '') + '"]'); var dot = rb && rb.querySelector('.rail-dot');
      if (rb && gc && !dot) rb.insertAdjacentHTML('afterbegin', '<i class="rail-dot"></i>'); else if (dot && !gc) dot.remove();
    });
    var t = groupCount(attentionItems()); var dc = $('#att-count');
    if (dc) { if (t) dc.textContent = t > 99 ? '99+' : t; else dc.remove(); }
  }
  function view(html) { var v = $('#view'); if (v) v.innerHTML = html; return v; }
  function fail(e) { view('<div class="err">' + esc(e.message || 'Something went wrong') + '</div>'); }
  function pageLink(hash, p) { var base = hash.replace(/([?&])page=\d+/, '$1').replace(/[?&]$/, ''); return '#' + base + (base.indexOf('?') >= 0 ? '&' : '?') + 'page=' + p; }
  function pager(page, total, hash) {
    var pages = Math.max(1, Math.ceil((total || 0) / PAGE));
    if (pages <= 1) return total ? '<div class="pager"><span class="faint">' + total + ' total</span></div>' : '';
    var nums = []; for (var i = 1; i <= pages; i++) if (i === 1 || i === pages || Math.abs(i - page) <= 1) nums.push(i);
    var pn = nums.map(function (n, k) { return (k && n - nums[k - 1] > 1 ? '<span class="gap">…</span>' : '') + (n === page ? '<span class="on" aria-current="page">' + n + '</span>' : '<a href="' + pageLink(hash, n) + '">' + n + '</a>'); }).join('');
    return '<div class="pager"><span class="faint">Page ' + page + ' of ' + pages + ' · ' + num(total) + ' total</span><div class="pnums">' + pn + '</div>' +
      (page > 1 ? '<a class="btn sm" href="' + pageLink(hash, page - 1) + '">← Prev</a>' : '') + (page < pages ? '<a class="btn sm" href="' + pageLink(hash, page + 1) + '">Next →</a>' : '') + '</div>';
  }
  function tabs(items, current, hashFor) {
    return '<div class="tabs">' + items.map(function (t) { return '<a class="tab' + (t[0] === current ? ' on' : '') + '" href="#' + hashFor(t[0]) + '">' + esc(t[1]) + (t[2] ? ' <b>' + esc(t[2]) + '</b>' : '') + '</a>'; }).join('') + '</div>';
  }
  function table(cols, rows, render, emptyText) {
    if (!rows || !rows.length) return '<div class="empty">' + esc(emptyText || 'Nothing here.') + '</div>';
    return '<div class="table-wrap"><table><thead><tr>' + cols.map(function (c) { return '<th>' + esc(c) + '</th>'; }).join('') + '</tr></thead><tbody>' + rows.map(render).join('') + '</tbody></table></div>';
  }
  /** Tabs inside a detail page, switched without reloading; the last tab used is remembered per kind of page. */
  var pageTabMemory = {};
  function pageTabs(kind, panes) {
    panes = panes.filter(function (p) { return p && p[3]; });
    var cur = pageTabMemory[kind] && panes.some(function (p) { return p[0] === pageTabMemory[kind]; }) ? pageTabMemory[kind] : panes[0][0];
    return '<div class="tabs page-tabs" role="tablist">' + panes.map(function (p) { return '<button type="button" role="tab" class="tab' + (p[0] === cur ? ' on' : '') + '" data-ptab="' + p[0] + '" aria-selected="' + (p[0] === cur) + '">' + esc(p[1]) + (p[2] ? ' ' + p[2] : '') + '</button>'; }).join('') + '</div>' +
      panes.map(function (p) { return '<div class="ptab-panel" data-panel="' + p[0] + '"' + (p[0] === cur ? '' : ' hidden') + '>' + p[3] + '</div>'; }).join('');
  }
  function bindPageTabs(kind) {
    $$('[data-ptab]').forEach(function (b) { b.onclick = function () {
      pageTabMemory[kind] = b.dataset.ptab;
      $$('[data-ptab]').forEach(function (x) { var on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-selected', String(on)); });
      $$('.ptab-panel').forEach(function (pn) { pn.hidden = pn.dataset.panel !== b.dataset.ptab; });
    }; });
  }
  // Each section card gets a small icon picked from its title (Wallet, Listings, Payments…).
  var SECTION_ICONS = [[/wallet|balance|payout|earning/i, 'rentsave'], [/payment|invoice|quote|fee|price|plan|subscription/i, 'payments'], [/withdraw/i, 'withdrawals'], [/escrow|held|protected/i, 'escrow'],
    [/identity|verif|nin|kyc|document/i, 'verifications'], [/account|profile|person|tenant|landlord|owner|people|member/i, 'users'], [/listing|property|propert|unit|home/i, 'listings'], [/booking|inspection|schedule|visit/i, 'bookings'],
    [/tenanc|lease|rent/i, 'tenancies'], [/job|work|artisan|quote/i, 'jobs'], [/support|ticket|help/i, 'support'], [/report|flag|scam|complaint/i, 'reports'], [/review|rating/i, 'reviews'],
    [/conversation|chat|message|thread/i, 'feedback'], [/note|history|timeline|audit|log|activity/i, 'audit'], [/photo|image|media|evidence|file/i, 'media'], [/email|mail|campaign/i, 'mailing'], [/chart|stat|kpi|trend|revenue|money/i, 'finance']];
  function sectionIcon(title) { for (var i = 0; i < SECTION_ICONS.length; i++) if (SECTION_ICONS[i][0].test(title)) return SECTION_ICONS[i][1]; return 'overview'; }
  function section(title, inner, right) { return '<div class="card stack sec"><div class="row between"><h3><span class="sec-ico">' + icon(sectionIcon(title), '') + '</span>' + esc(title) + '</h3>' + (right || '') + '</div>' + inner + '</div>'; }
  function refreshCounts() {
    return api('/admin/overview').then(function (o) { counts = Object.assign({}, o.queues, { maintenanceMode: o.settings && o.settings.maintenanceMode }); return o; });
  }
  function bind(sel, fn) { $$(sel).forEach(function (el) { var attr = sel.replace(/[\[\]]/g, '').replace('data-', ''); el.onclick = function (e) { e.stopPropagation(); e.preventDefault(); fn(el.dataset[camel(attr)], el); }; }); }
  function camel(s) { return s.replace(/-([a-z])/g, function (_m, c) { return c.toUpperCase(); }); }
  function on(id, fn) { var el = document.getElementById(id); if (el) el.onclick = function (e) { e.preventDefault(); fn(e); }; }
  function bindMenus() {
    $$('.menu > .btn').forEach(function (b) { b.onclick = function (e) { e.stopPropagation(); var m = b.parentElement; var open = m.classList.contains('open'); $$('.menu.open').forEach(function (x) { x.classList.remove('open'); }); if (!open) m.classList.add('open'); }; });
  }
  document.addEventListener('click', function () { $$('.menu.open').forEach(function (x) { x.classList.remove('open'); }); });

  /** Bar chart of a daily series. */
  function chart(series, fmt) {
    if (!series || !series.length) return '';
    var max = Math.max.apply(null, series.map(function (d) { return d.value; }).concat([1]));
    var w = 600, h = 100, gap = 3, bw = (w - gap * (series.length - 1)) / series.length;
    var total = series.reduce(function (t, d) { return t + d.value; }, 0);
    var f = function (v) { return fmt ? fmt(v) : Number(v).toLocaleString('en-NG'); };
    var dayLabel = function (d) { return new Date(d + 'T12:00:00').toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }); };
    var grid = [0.25, 0.5, 0.75].map(function (p) { return '<line x1="0" x2="' + w + '" y1="' + (h * p).toFixed(1) + '" y2="' + (h * p).toFixed(1) + '" class="gridline"/>'; }).join('');
    var bars = series.map(function (d, i) {
      var bh = Math.max(d.value ? 3 : 0, Math.round((d.value / max) * (h - 4)));
      return '<rect class="bar" x="' + (i * (bw + gap)).toFixed(1) + '" y="' + (h - bh) + '" width="' + bw.toFixed(1) + '" height="' + bh + '" rx="2"><title>' + esc(dayLabel(d.day) + ': ' + f(d.value)) + '</title></rect>';
    }).join('');
    return '<div class="chart-box"><div class="chart-sum"><b>' + esc(f(total)) + '</b><span>total \u00b7 peak ' + esc(f(max === 1 && !total ? 0 : max)) + '/day</span></div>' +
      '<svg class="chart" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" role="img" aria-label="Daily chart, total ' + esc(f(total)) + '">' + grid + '<line x1="0" x2="' + w + '" y1="' + h + '" y2="' + h + '" class="axis"/>' + bars + '</svg>' +
      '<div class="chart-axis"><span>' + esc(dayLabel(series[0].day)) + '</span><span>' + esc(dayLabel(series[series.length - 1].day)) + '</span></div></div>';
  }

  // Internal notes
  function notesBlock(type, id, notes) {
    var list = (notes || []).map(function (n) {
      return '<div class="note"><div>' + esc(n.body) + '</div><div class="faint">' + name(n.admin) + ' · ' + when(n.created_at) + ' · <a href="#" data-delnote="' + esc(n.id) + '">delete</a></div></div>';
    }).join('');
    return section('Internal notes', (list || '<div class="faint">No notes yet. Notes are only visible to admins.</div>') +
      '<form class="stack" id="note-form" data-type="' + esc(type) + '" data-id="' + esc(id) + '"><textarea class="input" name="body" placeholder="Add a note for other admins…" style="min-height:60px"></textarea><div class="row" style="justify-content:flex-end"><button class="btn sm primary">Add note</button></div></form>');
  }
  function bindNotes() {
    var f = $('#note-form'); if (f) f.onsubmit = function (e) {
      e.preventDefault(); var body = f.body.value.trim(); if (!body) return;
      act(post('/admin/notes', { targetType: f.dataset.type, targetId: f.dataset.id, body: body }), 'Note added');
    };
    bind('[data-delnote]', function (id) { act(api('/admin/notes/' + id, { method: 'DELETE' }), 'Note deleted'); });
  }

  /** Read a conversation (asks why first; every view is in the audit log). */
  function openConversation(id) {
    if (isManager()) { toast('Only a full admin can read private conversations.'); return; }
    reason('Open this conversation?', 'Why are you reading it? (saved in the audit log)', { body: 'Private messages are only opened to investigate a report, dispute or safety issue.', placeholder: 'e.g. Investigating report about a fake listing', confirm: 'Open' }).then(function (v) {
      if (!v) return;
      api('/admin/conversations/' + id + '/messages' + qs({ reason: v.reason })).then(function (j) {
        var c = j.conversation; var aId = c.a && c.a.id;
        var who = function (sid) { return sid === aId ? c.a : c.b; };
        var html = '<div class="faint">' + label(c.context_type) + ' · between ' + userLink(c.a) + ' and ' + userLink(c.b) + '</div><div class="msgs">' + (j.messages.length ? j.messages.map(function (m) {
          var att = m.attachment && safeUrl(m.attachment) ? '<div><a target="_blank" rel="noopener" href="' + safeUrl(m.attachment) + '">📎 ' + esc(m.attachment_name || 'Attachment') + '</a></div>' : '';
          return '<div class="msg' + (m.sender_id === aId ? '' : ' right') + '">' + esc(m.body || '') + att + '<div class="meta">' + name(who(m.sender_id)) + ' · ' + when(m.created_at) + '</div></div>';
        }).join('') : '<div class="empty">No messages.</div>') + '</div>';
        form({ title: 'Conversation', html: html, wide: true, confirm: false });
      }).catch(function (e) { toast(e.message, true); });
    });
  }

  // ───────── router ─────────
  function parse() {
    var h = (location.hash || '#/overview').slice(1);
    var parts = h.split('?'); var path = parts[0].split('/').filter(Boolean); var q = {};
    (parts[1] || '').split('&').forEach(function (kv2) { if (!kv2) return; var x = kv2.split('='); q[decodeURIComponent(x[0])] = decodeURIComponent((x[1] || '').replace(/\+/g, ' ')); });
    return { path: path, q: q, raw: h };
  }
  var PAGES = {};
  var pageTimer = null; // per-page polling (support thread, sending campaign); cleared on every navigation
  var pageStream = null; // live updates for the current page (server-sent events); closed on every navigation
  var pageLeave = null; // called once when you leave the current page (e.g. the campaign editor saves unsaved edits)
  function stopPage() {
    if (pageLeave) { var f = pageLeave; pageLeave = null; try { f(); } catch (e) { /* never block navigation */ } }
    ED.dirty = false; ED.onSave = null;
    if (pageTimer) { clearInterval(pageTimer); pageTimer = null; } if (pageStream) { pageStream.close(); pageStream = null; }
  }

  /**
   * Server-sent events from GET /admin/live, read with fetch so the token goes in a header. Reconnects by itself
   * (with a fresh token after a 401) until close() is called. onEvent(type, data); onState(true|false) for the "live" dot.
   */
  function liveStream(params, onEvent, onState) {
    var closed = false; var ctrl = null; var retry = 1000;
    var setState = function (s) { if (onState) onState(s); };
    var connect = function () {
      if (closed) return;
      ctrl = new AbortController();
      fetch(API + '/admin/live' + qs(params), { headers: { Authorization: 'Bearer ' + session.access_token, Accept: 'text/event-stream' }, signal: ctrl.signal }).then(function (res) {
        if (res.status === 401) return refreshSession().then(function () { throw new Error('reauth'); });
        if (!res.ok || !res.body) throw new Error('live ' + res.status);
        setState(true); retry = 1000;
        var reader = res.body.getReader(); var dec = new TextDecoder(); var buf = '';
        var pump = function () {
          return reader.read().then(function (r) {
            if (r.done) throw new Error('ended');
            buf += dec.decode(r.value, { stream: true });
            var parts = buf.split('\n\n'); buf = parts.pop();
            parts.forEach(function (chunk) {
              var ev = 'message', data = '';
              chunk.split('\n').forEach(function (ln) { if (ln.indexOf('event:') === 0) ev = ln.slice(6).trim(); else if (ln.indexOf('data:') === 0) data += ln.slice(5).trim(); });
              if (!data) return;
              try { onEvent(ev, JSON.parse(data)); } catch (e) { /* ignore a bad event */ }
            });
            return pump();
          });
        };
        return pump();
      }).catch(function () {
        setState(false);
        if (closed) return;
        setTimeout(connect, retry); retry = Math.min(retry * 2, 20000);
      });
    };
    connect();
    return { close: function () { closed = true; if (ctrl) ctrl.abort(); } };
  }
  function route() {
    $('#modal-root').innerHTML = ''; // never carry a dialog over to another page
    stopLive(); stopPage();
    if (!session) return renderLogin();
    if (!me) return api('/users/me').then(function (r) {
      var p = r.profile || r.user || r;
      if (!p || !isAdminRole(p.role)) { toSite(null, p && p.email); return; }
      me = p; refreshCounts().catch(function () {}).then(route);
    }).catch(function () { logout(); });
    var r = parse(); var s = r.path[0] || 'overview';
    if (!canSee(s)) { shell('overview', 'Not available', ''); view('<div class="alert info">Your manager account can\'t open this section. Ask a full admin if you need something here.</div>'); return; }
    (PAGES[s] || PAGES.overview)(r);
    window.scrollTo({ top: 0, behavior: 'instant' }); // the hashchange handler brings you back to where you were when you go back
  }
  window.addEventListener('hashchange', route);
  function logout(msg) { save(null); me = null; renderLogin(msg); }

  // ═════════ Command palette (Ctrl+K), shortcuts, recent records, saved views ═════════
  var RECENT_KEY = 'rc_admin_recent', VIEWS_KEY = 'rc_admin_views';
  function store(key, fallback) { try { return JSON.parse(localStorage.getItem(key) || 'null') || fallback; } catch (e) { return fallback; } }
  function keep(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* private mode: not remembered */ } }
  /** Detail pages you open are remembered (this browser only) so the palette can take you back. */
  var GENERIC_TITLES = /^(User|Campaign|Contact|Automation|Template|Listing|Booking|Job|Tenancy|Ticket|Not available|New (campaign|template|automation))$/;
  function rememberPage(section, title) {
    var h = location.hash || ''; var p = parse();
    if (!p.path[1] || p.path[1] === 'new' || !title || GENERIC_TITLES.test(title)) return;
    var list = store(RECENT_KEY, []).filter(function (x) { return x.hash !== h; });
    var navItem = ALL_NAV.filter(function (n) { return n[0] === section; })[0];
    list.unshift({ hash: h, title: String(title).slice(0, 80), section: navItem ? navItem[1] : section, at: Date.now() });
    keep(RECENT_KEY, list.slice(0, 12));
  }
  /** Quick actions offered by the palette (filtered by what this admin may do). */
  function paletteActions() {
    var full = !isManager();
    return [
      full && ['New email campaign', 'mail-campaigns', function () { location.hash = '#/mail-campaigns/new'; }],
      full && ['New email template', 'mail-templates', function () { location.hash = '#/mail-templates/new'; }],
      full && ['New automation', 'mail-automations', function () { location.hash = '#/mail-automations/new'; }],
      full && ['Email the waitlist', 'waitlist', function () { location.hash = '#/mail-campaigns/new?for=waitlist'; }],
      full && ['Send an announcement', 'announcements', function () { location.hash = '#/announcements'; }],
      full && ['Upload images & files', 'media', function () { location.hash = '#/media'; }],
      full && ['Export users (CSV)', 'users', function () { download('/admin/users/export', 'rentcreeb-users.csv'); }],
      ['Listings waiting for approval', 'listings', function () { location.hash = '#/listings?tab=pending'; }],
      ['Users joined today', 'users', function () { var d = new Date(); var t = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); location.hash = '#/users' + qs({ since: t }); }],
      ['Suspended users', 'users', function () { location.hash = '#/users?status=suspended'; }],
      ['Refresh the overview', 'overview', function () { location.hash = '#/overview'; api('/admin/overview?fresh=1').then(function (o) { counts = Object.assign({}, o.queues, { maintenanceMode: o.settings && o.settings.maintenanceMode }); lastOverview = o; route(); }).catch(function () {}); }],
      [agent.available ? 'Go away from live chats' : 'Become available for live chats', 'support', function () { setAvailable(!agent.available); }],
      ['Switch theme (system / light / dark)', 'light', function () { var b = $('#theme'); if (b) b.click(); }],
      ['Keyboard shortcuts', 'menu', function () { shortcutsHelp(); }],
      ['Sign out', 'logout', function () { var b = $('#logout'); if (b) b.click(); }],
    ].filter(Boolean);
  }
  var SEARCH_GROUPS = [
    ['users', 'People', function (u) { return [name(u), esc(u.email || u.phone || '') + ' · ' + label(u.role) + (u.is_suspended ? ' · suspended' : ''), '#/users/' + u.id]; }],
    ['properties', 'Listings', function (p) { return [esc(p.title), esc([p.area, p.city].filter(Boolean).join(', ')) + ' · ' + label(p.status) + (p.price_kobo ? ' · ' + naira(p.price_kobo) : ''), '#/listings/' + p.id]; }],
    ['payments', 'Payments', function (p) { return [esc(p.reference), naira(p.amount_kobo) + ' · ' + label(p.purpose) + ' · ' + label(p.status), null, function () { paymentDialog(p.id); }]; }],
    ['tickets', 'Support', function (t) { return [esc(t.subject), label(t.kind) + ' · ' + label(t.status) + ' · ' + ago(t.created_at), '#/support/' + t.id]; }],
    ['contacts', 'Mailing contacts', function (c) { return [esc(c.email), esc([c.first_name, c.last_name].filter(Boolean).join(' ')) + ' · ' + label(c.status), '#/mail-contacts/' + c.id]; }],
    ['bookings', 'Bookings', function (b) { return [esc((b.properties && b.properties.title) || 'Booking'), label(b.status) + ' · ' + when(b.scheduled_at), '#/bookings/' + b.id]; }],
    ['tenancies', 'Tenancies', function (t) { return [esc((t.properties && t.properties.title) || 'Tenancy'), label(t.status), '#/tenancies/' + t.id]; }],
    ['jobs', 'Jobs', function (j) { return [esc(j.title || 'Job'), label(j.status) + ' · ' + ago(j.created_at), '#/jobs/' + j.id]; }],
  ];
  function openPalette(initial) {
    if ($('#palette')) return;
    var wrap = document.createElement('div'); wrap.id = 'palette'; wrap.className = 'backdrop palette-bg';
    wrap.innerHTML = '<div class="palette card" role="dialog" aria-modal="true" aria-label="Search and commands"><div class="pal-in">' + icon('search', '') +
      '<input id="pal-q" autocomplete="off" spellcheck="false" placeholder="Search people, listings, payments, tickets… or type a command"><kbd>Esc</kbd></div><div class="pal-list" id="pal-list" role="listbox"></div>' +
      '<div class="pal-foot faint"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>Enter</kbd> open</span><span><kbd>Ctrl</kbd>+<kbd>Enter</kbd> all results</span><span><kbd>g</kbd> then a letter jumps to a section · <kbd>?</kbd> shortcuts</span></div></div>';
    document.body.appendChild(wrap);
    var q = $('#pal-q'), list = $('#pal-list'); var items = []; var active = 0; var timer = null; var seq = 0; var server = null;
    var close = function () { wrap.remove(); document.removeEventListener('keydown', onKey, true); };
    var go = function (it) { close(); if (it.run) it.run(); else if (it.hash) location.hash = it.hash; };
    var paint = function () {
      var t = q.value.trim().toLowerCase(); items = []; var html = '';
      var add = function (group, rows) {
        if (!rows.length) return;
        html += '<div class="pal-group">' + esc(group) + '</div>';
        rows.forEach(function (it) { var i = items.length; items.push(it); html += '<button type="button" class="pal-item" data-i="' + i + '" role="option">' + (it.icon ? icon(it.icon, 'pal-ico') : '<span class="pal-ico"></span>') + '<span class="pal-txt"><b>' + it.title + '</b>' + (it.sub ? '<span class="faint">' + it.sub + '</span>' : '') + '</span>' + (it.kbd ? '<kbd>' + esc(it.kbd) + '</kbd>' : '') + '</button>'; });
      };
      var match = function (s) { if (!t) return true; s = s.toLowerCase(); return t.split(/\s+/).every(function (w) { return s.indexOf(w) >= 0; }); };
      if (!t) add('Recent', store(RECENT_KEY, []).slice(0, 6).map(function (x) { return { title: esc(x.title), sub: esc(x.section) + ' · ' + ago(new Date(x.at).toISOString()), hash: x.hash, icon: 'audit' }; }));
      if (server && server.q === q.value.trim()) SEARCH_GROUPS.forEach(function (g) {
        add(g[1], (server.data[g[0]] || []).map(function (x) { var r = g[2](x); return { title: r[0], sub: r[1], hash: r[2], run: r[3], icon: g[0] === 'properties' ? 'listings' : g[0] === 'tickets' ? 'support' : g[0] === 'contacts' ? 'mail-contacts' : g[0] }; }));
      });
      var groupOf = {}; visibleNav().forEach(function (g) { g[1].forEach(function (n) { groupOf[n[0]] = g[0]; }); });
      add('Go to', visibleNav().reduce(function (a, g) { return a.concat(g[1]); }, []).filter(function (n) { return match(n[1] + ' ' + groupOf[n[0]] + ' ' + n[0]); }).slice(0, t ? 8 : 6)
        .map(function (n) { var k = Object.keys(GO_KEYS).filter(function (x) { return GO_KEYS[x] === n[0]; })[0]; return { title: esc(n[1]), sub: esc(groupOf[n[0]]) + (n[2] && counts[n[2]] ? ' · ' + num(counts[n[2]]) + ' waiting' : ''), hash: '#/' + n[0], icon: n[0], kbd: k ? 'g ' + k : '' }; }));
      add('Actions', paletteActions().filter(function (a) { return match(a[0]); }).slice(0, t ? 8 : 5).map(function (a) { return { title: esc(a[0]), icon: a[1], run: a[2] }; }));
      if (t.length >= 2) add('Search', [{ title: 'See all results for “' + esc(q.value.trim()) + '”', icon: 'search', hash: '#/search' + qs({ q: q.value.trim() }), kbd: 'Ctrl+Enter' }]);
      if (server && server.loading && server.q === q.value.trim()) html += '<div class="pal-empty faint">Searching…</div>';
      list.innerHTML = html || '<div class="pal-empty faint">Nothing matches. Try a name, email, phone number, listing title, payment reference or an ID.</div>';
      active = Math.min(active, Math.max(0, items.length - 1)); mark();
    };
    var mark = function () { $$('.pal-item', list).forEach(function (b, i) { b.classList.toggle('on', i === active); if (i === active) b.scrollIntoView({ block: 'nearest' }); }); };
    var search = function () {
      var v = q.value.trim(); clearTimeout(timer);
      if (v.length < 2) { server = null; paint(); return; }
      if (!server || server.q !== v) server = { q: v, data: {}, loading: true };
      paint();
      timer = setTimeout(function () {
        var my = ++seq;
        api('/admin/search' + qs({ q: v, limit: 5 })).then(function (j) { if (my !== seq || !$('#palette')) return; server = { q: v, data: j, loading: false }; active = 0; paint(); })
          .catch(function () { if (my === seq && server) { server.loading = false; paint(); } });
      }, 220);
    };
    var onKey = function (e) {
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(items.length - 1, active + 1); mark(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); mark(); return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        if ((e.ctrlKey || e.metaKey) && q.value.trim().length >= 2) { close(); location.hash = '#/search' + qs({ q: q.value.trim() }); return; }
        if (items[active]) go(items[active]);
      }
    };
    document.addEventListener('keydown', onKey, true);
    q.oninput = function () { active = 0; search(); };
    list.onclick = function (e) { var b = e.target.closest('[data-i]'); if (b) go(items[Number(b.dataset.i)]); };
    list.onmousemove = function (e) { var b = e.target.closest('[data-i]'); if (b && Number(b.dataset.i) !== active) { active = Number(b.dataset.i); mark(); } };
    wrap.onclick = function (e) { if (e.target === wrap) close(); };
    q.value = initial || ''; search(); setTimeout(function () { q.focus(); }, 10);
  }

  // "g" then a letter jumps to a section; "?" lists the shortcuts.
  var GO_KEYS = { o: 'overview', u: 'users', l: 'listings', v: 'verifications', r: 'reports', s: 'support', p: 'payments', b: 'bookings', w: 'withdrawals', f: 'finance', m: 'mailing', c: 'mail-campaigns', t: 'mail-templates', k: 'mail-contacts', a: 'audit', y: 'system', i: 'waitlist', z: 'controls' };
  function shortcutsHelp() {
    var row = function (k, d) { return '<tr><td>' + k + '</td><td>' + esc(d) + '</td></tr>'; };
    var goRows = Object.keys(GO_KEYS).filter(function (k) { return canSee(GO_KEYS[k]); }).map(function (k) { var n = ALL_NAV.filter(function (x) { return x[0] === GO_KEYS[k]; })[0]; return row('<kbd>g</kbd> <kbd>' + k + '</kbd>', n ? n[1] : GO_KEYS[k]); }).join('');
    form({ title: 'Keyboard shortcuts', wide: true, confirm: false, html: '<div class="grid cols-2"><table class="kbd-table"><tbody>' +
      row('<kbd>Ctrl</kbd> <kbd>K</kbd> or <kbd>/</kbd>', 'Search & commands') + row('<kbd>?</kbd>', 'This list') + row('<kbd>[</kbd>', 'Fold or unfold the menu') + row('<kbd>.</kbd>', 'Find a page in the menu') + row('<kbd>r</kbd>', 'Refresh this page') + row('<kbd>Ctrl</kbd> <kbd>S</kbd>', 'Save the open email or template') +
      row('<kbd>Ctrl</kbd> <kbd>B</kbd> / <kbd>I</kbd> / <kbd>K</kbd>', 'Bold / italic / link in the email editor') + row('<kbd>Esc</kbd>', 'Close a dialog') +
      '</tbody></table><table class="kbd-table"><tbody>' + goRows + '</tbody></table></div>' });
  }
  var gPending = 0;
  document.addEventListener('keydown', function (e) {
    var t = e.target; if (t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName))) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') { if (!me) return; e.preventDefault(); openPalette(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey || !me || $('#palette') || $('#modal-root').innerHTML) return;
    if (e.key === '/') { e.preventDefault(); openPalette(); return; }
    if (e.key === '?') { e.preventDefault(); shortcutsHelp(); return; }
    if (e.key === 'g') { gPending = Date.now(); return; }
    if (gPending && Date.now() - gPending < 1200 && GO_KEYS[e.key] && canSee(GO_KEYS[e.key])) { e.preventDefault(); location.hash = '#/' + GO_KEYS[e.key]; }
    gPending = 0;
  });
  // Ctrl+K also works while typing in a field.
  document.addEventListener('keydown', function (e) {
    var t = e.target; if (!t || !/^(input|textarea|select)$/i.test(t.tagName) || t.id === 'pal-q' || t.id === 'ed-html') return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k' && me) { e.preventDefault(); openPalette(); }
  });

  /** Saved views: any filtered list (users, listings, payments, contacts…) can be saved with a name and reopened in one click. */
  function viewsBar(section) {
    var p = parse(); if (p.path[1] || !section || ['overview', 'system', 'controls', 'monitoring', 'search', 'mailing'].indexOf(section) >= 0) return '';
    var all = store(VIEWS_KEY, {}); var mine = all[section] || [];
    var cur = '#' + p.raw.replace(/([?&])page=\d+&?/, '$1').replace(/[?&]$/, '');
    var hasQuery = cur.indexOf('?') >= 0;
    if (!mine.length && !hasQuery) return '';
    return '<div class="views-bar row">' + (mine.length ? '<span class="faint">Saved views</span>' : '') + mine.map(function (v, i) {
      return '<span class="view-chip' + (v.hash === cur ? ' on' : '') + '"><a href="' + esc(v.hash) + '">' + esc(v.name) + '</a><button type="button" data-vdel="' + i + '" aria-label="Remove saved view ' + esc(v.name) + '">×</button></span>';
    }).join('') + (hasQuery && !mine.some(function (v) { return v.hash === cur; }) ? '<button type="button" class="btn sm" id="view-save">☆ Save this view</button><a class="btn sm" href="#/' + esc(section) + '">Clear filters</a>' : '') + '</div>';
  }
  function bindViewsBar(section) {
    on('view-save', function () {
      var p = parse(); var cur = '#' + p.raw.replace(/([?&])page=\d+&?/, '$1').replace(/[?&]$/, '');
      var guess = Object.keys(p.q).filter(function (k) { return k !== 'page' && p.q[k]; }).map(function (k) { return p.q[k]; }).join(' · ').slice(0, 40);
      form({ title: 'Save this view', body: 'Saved in this browser. It appears above this list.', fields: [{ name: 'name', label: 'Name', value: guess, required: true }], confirm: 'Save view' }).then(function (v) {
        if (!v) return; var all = store(VIEWS_KEY, {}); all[section] = (all[section] || []).concat([{ name: v.name.slice(0, 40), hash: cur }]).slice(-12); keep(VIEWS_KEY, all); toast('View saved'); route();
      });
    });
    bind('[data-vdel]', function (i) { var all = store(VIEWS_KEY, {}); (all[section] || []).splice(Number(i), 1); keep(VIEWS_KEY, all); route(); });
  }

  /** Runs one request per id, a few at a time, with a progress toast. Resolves to { ok, failed: [[id, message]] }. */
  function runBulk(ids, fn, labelText) {
    var i = 0, ok = 0, failed = [], live = 0, CONC = 3;
    var el = document.createElement('div'); el.className = 't'; $('#toast').appendChild(el);
    var paint = function () { el.textContent = labelText + ': ' + (ok + failed.length) + ' of ' + ids.length + '…'; };
    paint();
    return new Promise(function (resolve) {
      var next = function () {
        if (i >= ids.length && !live) { el.remove(); resolve({ ok: ok, failed: failed }); return; }
        while (live < CONC && i < ids.length) {
          var id = ids[i++]; live++;
          fn(id).then(function () { ok++; }, (function (x) { return function (e) { failed.push([x, e.message]); }; })(id)).then(function () { live--; paint(); next(); });
        }
      };
      next();
    });
  }
  function bulkReport(r, what) {
    if (!r.failed.length) { toast(what + ': done for ' + r.ok); return; }
    form({ title: what + ': ' + r.ok + ' done, ' + r.failed.length + ' failed', confirm: false, html: '<ul class="stack" style="margin:0;padding-left:18px">' + r.failed.slice(0, 20).map(function (f) { return '<li><span class="faint">' + esc(f[0].slice(0, 8)) + '…</span> ' + esc(f[1]) + '</li>'; }).join('') + '</ul>' });
  }
  /** Spreadsheet-safe CSV of rows already on screen. */
  function csvDownload(filename, cols, rows) {
    var cell = function (v) { var s = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    var text = '﻿' + [cols.map(function (c) { return cell(c[1]); }).join(',')].concat(rows.map(function (r) { return cols.map(function (c) { return cell(typeof c[0] === 'function' ? c[0](r) : r[c[0]]); }).join(','); })).join('\r\n');
    var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' })); a.download = filename; document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  // ───────── login (Google) ─────────
  // Google through Supabase OAuth with PKCE: the verifier stays in this tab, Supabase sends Google back to this page with
  // ?code=…, and POST /auth/oauth/finish (source "admin") swaps it for a session — only for existing admin accounts.
  // Supabase must list this page (…/admin/) under Auth → URL Configuration → Redirect URLs.
  var PKCE_KEY = 'rc_admin_pkce';
  var SITE = 'https://rentcreeb.com';
  /** Not an admin: no dashboard at all — clear any session and send them to the main website. */
  function toSite(url, who) {
    save(null); me = null;
    $('#app').innerHTML = '<div class="login"><img src="logo-white.svg" alt="RentCreeb" height="28" class="login-brand"><div class="card">' +
      '<div><h1>Admins only</h1><p class="muted">' + esc((who ? who + ' is' : 'This account is') + ' not a RentCreeb admin. Taking you to rentcreeb.com…') + '</p></div></div></div>';
    setTimeout(function () { location.replace(/^https:\/\//.test(url || '') ? url : SITE); }, 1500);
  }
  function b64url(bytes) { var s = ''; for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function adminPageUrl() { return location.origin + location.pathname.replace(/\/?$/, '/'); }
  function startGoogle() {
    if (!window.crypto || !crypto.subtle) return Promise.reject(new Error('Google sign-in needs a secure (https) connection.'));
    var verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)).then(function (hash) {
      sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier: verifier, hash: location.hash || '' }));
      return api('/auth/oauth/start', { method: 'POST', body: { provider: 'google', redirectTo: adminPageUrl(), codeChallenge: b64url(new Uint8Array(hash)) } });
    }).then(function (r) { location.assign(r.url); });
  }
  /** Back from Google: finish the sign-in. Returns true when this load was a Google return (handled here). */
  function finishGoogle() {
    var q = new URLSearchParams(location.search);
    var code = q.get('code'), oauthErr = q.get('error_description') || q.get('error');
    if (!code && !oauthErr) return false;
    var saved = null; try { saved = JSON.parse(sessionStorage.getItem(PKCE_KEY) || 'null'); } catch (e) {}
    sessionStorage.removeItem(PKCE_KEY);
    history.replaceState(null, '', location.pathname + ((saved && saved.hash) || location.hash || ''));
    if (oauthErr) { renderLogin('Google sign-in was cancelled or failed: ' + oauthErr); return true; }
    if (!saved || !saved.verifier) { renderLogin('That sign-in link has expired. Try again.'); return true; }
    renderLogin(null, true);
    api('/auth/oauth/finish', { method: 'POST', body: { code: code, codeVerifier: saved.verifier, source: 'admin' } }).then(function (r) {
      if (!r.profile || !isAdminRole(r.profile.role)) { toSite(null, r.profile && r.profile.email); return; }
      save(r.session); me = r.profile;
      refreshCounts().catch(function () {}).then(function () { if (!location.hash || location.hash === '#/') location.hash = '#/overview'; else route(); });
    }).catch(function (err) {
      if (err.code === 'NOT_ADMIN') { toSite(err.redirect, (err.message || '').replace(/ is not a RentCreeb admin\.$/, '')); return; }
      renderLogin(err.message || 'Google sign-in failed. Try again.');
    });
    return true;
  }
  var GOOGLE_G = '<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';
  function renderLogin(msg, busy) {
    $('#app').innerHTML = '<div class="login"><img src="logo-white.svg" alt="RentCreeb" height="28" class="login-brand">' +
      '<div class="card" id="login"><div><h1>Sign in to Admin</h1><p class="muted">Use your RentCreeb admin Google account.</p></div>' +
      (msg ? '<div class="err">' + esc(msg) + '</div>' : '') +
      '<button class="btn google" type="button" id="g-login"' + (busy ? ' disabled' : '') + '>' + GOOGLE_G + '<span>' + (busy ? 'Signing you in…' : 'Continue with Google') + '</span></button>' +
      '</div><p class="login-note">Admins only · every action is recorded</p></div>';
    $('#g-login').onclick = function () {
      var btn = this; btn.disabled = true; btn.querySelector('span').textContent = 'Opening Google…';
      startGoogle().catch(function (err) { renderLogin(err.message || 'Could not start Google sign-in.'); });
    };
  }

  // ═════════ Overview ═════════
  // Renders the last result straight away when you come back to it (no spinner), then refreshes in the background.
  var lastOverview = null;
  function changePct(cur, prev) { cur = Number(cur || 0); prev = Number(prev || 0); if (!prev) return cur ? null : 0; return Math.round(((cur - prev) / prev) * 100); }
  function delta(cur, prev, label) {
    var p = changePct(cur, prev);
    if (p === null) return '<span class="delta up" title="Nothing in the 7 days before">new</span>';
    var cls = p > 0 ? 'up' : p < 0 ? 'down' : 'flat';
    return '<span class="delta ' + cls + '" title="' + esc(label || 'vs the 7 days before') + '">' + (p > 0 ? '▲ ' : p < 0 ? '▼ ' : '') + Math.abs(p) + '%</span>';
  }
  /** Tiny line of the last 14 days for a KPI tile. */
  function spark(series) {
    if (!series || series.length < 2) return '';
    var s = series.slice(-14), w = 120, h = 30;
    var max = Math.max.apply(null, s.map(function (d) { return Number(d.value); }).concat([1]));
    var pts = s.map(function (d, i) { return (i * (w / (s.length - 1))).toFixed(1) + ',' + (h - 2 - (Number(d.value) / max) * (h - 4)).toFixed(1); });
    return '<svg class="spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" aria-hidden="true"><polyline points="0,' + h + ' ' + pts.join(' ') + ' ' + w + ',' + h + '" class="area"/><polyline points="' + pts.join(' ') + '" class="line"/></svg>';
  }
  function kpi(value, labelText, extra, href, series) {
    var tag = href ? 'a' : 'div';
    return '<' + tag + ' class="card stat kpi"' + (href ? ' href="' + href + '"' : '') + '><span class="l">' + esc(labelText) + '</span><span class="n">' + value + '</span><div class="row between kpi-foot">' + (extra || '<span></span>') + spark(series) + '</div></' + tag + '>';
  }
  /** Horizontal bars: [[label, value, href?, tone?]] */
  function hbars(items, fmt, empty) {
    items = (items || []).filter(function (x) { return Number(x[1]) > 0; });
    if (!items.length) return '<div class="empty">' + esc(empty || 'Nothing yet.') + '</div>';
    var max = Math.max.apply(null, items.map(function (x) { return Number(x[1]); }));
    var total = items.reduce(function (t, x) { return t + Number(x[1]); }, 0);
    return '<div class="hbars">' + items.map(function (x) {
      var w = Math.max(2, Math.round((Number(x[1]) / max) * 100));
      var lab = x[2] ? '<a href="' + x[2] + '">' + esc(x[0]) + '</a>' : esc(x[0]);
      return '<div class="hbar"><div class="hbar-top"><span>' + lab + '</span><span class="num">' + esc(fmt ? fmt(x[1]) : num(x[1])) + ' <span class="faint">' + Math.round((Number(x[1]) / total) * 100) + '%</span></span></div>' +
        '<div class="hbar-track"><div class="hbar-fill ' + (x[3] || '') + '" style="width:' + w + '%"></div></div></div>';
    }).join('') + '</div>';
  }
  /** Each step as a share of the first. */
  function funnel(steps) {
    var top = Number(steps[0][1]) || 1;
    return '<div class="funnel">' + steps.map(function (s, i) {
      var p = Math.round((Number(s[1]) / top) * 100);
      return '<div class="funnel-step"><div class="funnel-bar" style="width:' + Math.max(p, 3) + '%"></div><div class="funnel-txt"><span>' + esc(s[0]) + '</span><span class="num"><b>' + num(s[1]) + '</b> <span class="faint">' + (i ? p + '%' : '') + '</span></span></div></div>';
    }).join('') + '</div>';
  }
  var PURPOSE = { shortlet: 'Shortlet stays', promotion: 'Promotions', inspection: 'Inspection fees', subscription: 'Subscriptions', rent: 'Rent', rentsave: 'RentKeepa', job_escrow: 'Job payments', job_topup: 'Job top-ups', bill: 'Bills', utility: 'Utilities', wallet_topup: 'Wallet top-ups', nin_verification: 'NIN checks' };
  var ROLE_NAMES = { tenant: 'Tenants', landlord: 'Landlords', estate_manager: 'Estate managers', agent: 'Agents', artisan: 'Artisans', developer: 'Developers', investor: 'Investors', admin: 'Admins', admin_manager: 'Admin managers' };
  var LISTING_STATUS = { approved: ['Live', 'ok'], pending: ['Awaiting approval', 'warn'], rejected: ['Rejected', 'bad'], rented: ['Rented', 'violet'], archived: ['Archived', 'grey'], unlisted: ['Unlisted', 'grey'] };

  PAGES.overview = function () {
    var head = function (o) {
      var when_ = o && o.generatedAt ? 'Updated ' + ago(o.generatedAt) : '';
      shell('overview', 'Overview', 'What needs attention, and how RentCreeb is doing.', '<span class="faint" id="ov-upd">' + esc(when_) + '</span><button class="btn sm" id="ov-refresh">Refresh</button>');
      on('ov-refresh', function () { $('#ov-upd').textContent = 'Refreshing…'; api('/admin/overview?fresh=1').then(function (x) { counts = Object.assign({}, x.queues); lastOverview = x; draw(x); }).catch(function (e) { toast(e.message, true); }); });
    };
    var draw = function (o) {
      head(o);
      var q = o.queues || {}, u = o.users || {}, a = o.activity || {}, m = o.money, l = o.listings || {}, t = o.trends || {}, rc = o.recent || {};
      var full = !isManager() && !!m;
      var banner = o.settings && o.settings.maintenanceMode ? '<div class="alert bad" style="margin-bottom:14px">Maintenance mode is ON: the app is closed to users. <a href="#/system">Turn it off</a></div>'
        : o.settings && o.settings.banner ? '<div class="alert info" style="margin-bottom:14px">App banner showing: “' + esc(o.settings.banner.message) + '” · <a href="#/system">edit</a></div>' : '';

      // 1. Queues: what needs a person
      var queue = [['manualVerifications', 'ID checks', '#/verifications'], ['pendingProperties', 'Listings to approve', '#/listings'], ['pendingArtisans', 'Artisan applications', '#/artisans'],
        ['openReports', 'Open reports', '#/reports'], ['scamAlerts', 'Scam alerts', '#/scam'], ['flaggedReviews', 'Flagged reviews', '#/reviews'], ['openTickets', 'Support tickets', '#/support']]
        .concat(full ? [['pendingWithdrawals', 'Withdrawals over 1h', '#/withdrawals?tab=pending'], ['stuckPayments', 'Stuck payments', '#/payments?status=pending']] : []);
      var waiting = queue.reduce(function (n, x) { return n + Number(q[x[0]] || 0); }, 0);
      var queues = '<div class="queue-grid">' + queue.map(function (x) {
        var n = Number(q[x[0]] || 0);
        return '<a class="queue' + (n ? ' hot' : '') + '" href="' + x[2] + '"><span class="qn">' + num(n) + '</span><span class="ql">' + esc(x[1]) + '</span></a>';
      }).join('') + '</div>';

      // 2. KPIs, last 7 days vs the 7 before
      var kpis = '<div class="grid cols-' + (full ? 5 : 4) + '">' +
        kpi(num(u.new7d), 'New users · 7 days', delta(u.new7d, u.newPrev7d), '#/users', t.signups) +
        kpi(num(a.bookings7d), 'Bookings · 7 days', delta(a.bookings7d, a.bookingsPrev7d), '#/bookings') +
        (full ? kpi(esc(naira(m.payments7dKobo)), 'Payments · 7 days', delta(m.payments7dKobo, m.paymentsPrev7dKobo), '#/finance', t.paymentsKobo) : '') +
        kpi(num(l.new7d), 'New listings · 7 days', delta(l.new7d, l.newPrev7d), '#/listings', t.listings) +
        kpi(num(a.waitlist), 'On the waitlist', '<span class="delta up">+' + num(a.waitlist7d) + ' this week</span>', '#/waitlist') + '</div>';

      // 3. Money
      var money = full ? '<h2 class="section-title">Money</h2><div class="grid cols-3 money-grid">' +
        kpi(esc(naira(m.revenue30dKobo)), 'RentCreeb revenue · 30 days', '<span class="faint">plans + escrow fees</span>', '#/finance') +
        kpi(esc(naira(m.payments30dKobo)), 'Payments · 30 days', '<span class="faint">' + num(m.paymentsCount30d) + ' payments' + (m.failed7d ? ' · ' + num(m.failed7d) + ' failed this week' : '') + '</span>', '#/payments') +
        kpi(esc(naira(Number(m.escrowHeldKobo) + Number(m.walletsKobo) + Number(m.withdrawalsPendingKobo))), 'Money held for users', '<span class="faint">escrow ' + esc(naira(m.escrowHeldKobo)) + ' · wallets ' + esc(naira(m.walletsKobo)) + ' · payouts ' + esc(naira(m.withdrawalsPendingKobo)) + '</span>', '#/escrow') +
        '</div>' : '';

      // 4. Trends
      var trends = '<div class="grid cols-2" style="margin-top:14px">' + section('Sign-ups, last 30 days', chart(t.signups)) +
        (full && t.paymentsKobo ? section('Payments, last 30 days', chart(t.paymentsKobo, naira)) : section('New listings, last 30 days', chart(t.listings))) + '</div>';

      // 5. People and listings
      var byRole = Object.keys(u.byRole || {}).map(function (k) { return [ROLE_NAMES[k] || k, u.byRole[k], '#/users?role=' + k]; }).sort(function (x, y) { return y[1] - x[1]; });
      if (!byRole.length) byRole = [['Tenants', u.tenants], ['Landlords & estate managers', u.landlords], ['Agents', u.agents], ['Artisans', u.artisans]];
      var byStatus = Object.keys(l.byStatus || {}).map(function (k) { var s = LISTING_STATUS[k] || [k, '']; return [s[0], l.byStatus[k], '#/listings?tab=' + k, s[1]]; }).sort(function (x, y) { return y[1] - x[1]; });
      var people = '<h2 class="section-title">People & listings</h2><div class="grid cols-3">' +
        section('Users by role', hbars(byRole, null, 'No users yet.'), '<span class="faint">' + num(u.total) + ' total' + (u.today ? ' · ' + num(u.today) + ' today' : '') + '</span>') +
        section('Verification funnel', funnel([['Signed up', u.total], ['Finished onboarding', u.onboarded], ['Phone verified', u.phoneVerified], ['NIN verified', u.verified]].filter(function (x) { return x[1] != null; })) +
          (u.suspended ? '<div class="faint" style="margin-top:8px"><a href="#/users?status=suspended">' + num(u.suspended) + ' suspended</a></div>' : '')) +
        section('Listings by status', hbars(byStatus, null, 'No listings yet.'), '<span class="faint">' + num(a.liveProperties) + ' live</span>') + '</div>';

      // 6. Where, and what money is for
      var cities = (l.topCities || []);
      var where = '<div class="grid cols-' + (full ? 2 : 1) + '" style="margin-top:14px">' +
        section('Top cities (live listings)', cities.length ? table(['City', 'Live listings', 'Average price'], cities, function (c) {
          return '<tr><td><b>' + esc(c.city) + '</b></td><td class="num">' + num(c.n) + '</td><td class="num">' + esc(naira(c.avgKobo)) + '</td></tr>'; }) : '<div class="empty">No live listings yet.</div>') +
        (full ? section('What people paid for · 30 days', hbars((m.byPurpose30d || []).map(function (p) { return [PURPOSE[p.purpose] || p.purpose, p.kobo, '#/payments?purpose=' + p.purpose]; }), naira, 'No payments in the last 30 days.')) : '') + '</div>';

      // 7. Operations
      var ops = '<h2 class="section-title">Operations</h2><div class="ops">' + [
        [a.activeTenancies, 'Active tenancies', '#/tenancies'], [a.openJobs, 'Open repair jobs', '#/jobs'], [a.heldEscrows, 'Escrows held', full ? '#/escrow' : null],
        [a.activeSubscriptions, 'Active subscriptions', full ? '#/subscriptions' : null], [a.tickets7d, 'Support tickets this week', '#/support'], [a.liveProperties, 'Live listings', '#/listings?tab=approved'],
      ].filter(function (x) { return x[0] != null; }).map(function (x) {
        return (x[2] ? '<a class="op" href="' + x[2] + '">' : '<div class="op">') + '<b>' + num(x[0]) + '</b><span>' + esc(x[1]) + '</span>' + (x[2] ? '</a>' : '</div>');
      }).join('') + '</div>';

      // 8. Recent
      var signups = (rc.signups || []).map(function (p) {
        return '<a class="feed-row" href="#/users/' + esc(p.id) + '">' + avatar(p) + '<div class="grow"><b>' + name(p) + '</b><div class="faint">' + label(ROLE_NAMES[p.role] ? ROLE_NAMES[p.role].replace(/s$/, '') : p.role) + ' · ' + esc(p.email || '') + '</div></div>' +
          '<div class="feed-meta">' + (p.nin_verified ? badge('NIN', 'ok') : p.phone_verified ? badge('Phone', 'warn') : '') + '<span class="faint">' + esc(ago(p.created_at)) + '</span></div></a>';
      }).join('') || '<div class="empty">No sign-ups yet.</div>';
      var pays = full ? (rc.payments || []).map(function (p) {
        return '<div class="feed-row">' + '<div class="pay-ico">₦</div><div class="grow"><b>' + esc(naira(p.amount_kobo)) + '</b> <span class="faint">' + esc(PURPOSE[p.purpose] || p.purpose) + '</span><div class="faint">' + (p.user ? userLink(p.user) : '—') + '</div></div>' +
          '<div class="feed-meta">' + statusBadge(p.status) + '<span class="faint">' + esc(ago(p.paid_at || p.created_at)) + '</span></div></div>';
      }).join('') || '<div class="empty">No payments yet.</div>' : '';
      var recent = '<h2 class="section-title">Latest</h2><div class="grid cols-' + (full ? 2 : 1) + '">' + section('New sign-ups', '<div class="feed">' + signups + '</div>', '<a class="btn sm" href="#/users">All users →</a>') +
        (full ? section('Latest payments', '<div class="feed">' + pays + '</div>', '<a class="btn sm" href="#/payments">All payments →</a>') : '') + '</div>';

      var activity = full ? '<h2 class="section-title">Recent admin activity <a class="btn sm" href="#/audit">Full audit log →</a></h2><div class="card">' + actionsTable(o.recentActions) + '</div>' : '';

      view(banner + '<h2 class="section-title">Needs attention ' + (waiting ? badge(num(waiting) + ' waiting', 'bad') : badge('All clear', 'ok')) + '</h2>' + queues +
        '<h2 class="section-title">Last 7 days</h2>' + kpis + money + trends + people + where + ops + recent + activity);
    };
    if (lastOverview) draw(lastOverview); else head(null);
    refreshCounts().then(function (o) { lastOverview = o; if ((parse().path[0] || 'overview') === 'overview') draw(o); }).catch(function (e) { if (!lastOverview) fail(e); });
  };

  function actionsTable(rows) {
    if (!rows || !rows.length) return '<div class="empty">No admin actions recorded yet.</div>';
    var link = function (x) {
      var id = esc(x.target_id || '');
      var map = { user: '#/users/', property: '#/listings/', booking: '#/bookings/', verification: '#/verifications/', tenancy: '#/tenancies/', job: '#/jobs/' };
      return map[x.target_type] && x.target_id ? '<a href="' + map[x.target_type] + id + '">' + esc(x.target_type) + '</a>' : esc(x.target_type);
    };
    return table(['When', 'Admin', 'Action', 'Target', 'Details'], rows, function (x) {
      var d = x.details || {}; var det = Object.keys(d).map(function (k) { return esc(k) + ': ' + esc(typeof d[k] === 'object' ? JSON.stringify(d[k]) : d[k]); }).join('<br>');
      return '<tr><td class="num">' + when(x.created_at) + '</td><td>' + (x.admin ? name(x.admin) : /^property\.auto/.test(x.action) ? badge('RentCreeb AI', 'grey') : '—') + '</td><td>' + badge(x.action.replace(/\./g, ' · ')) + '</td><td>' + link(x) + '</td><td class="faint">' + (det || '—') + '</td></tr>';
    });
  }

  // ═════════ Search ═════════
  PAGES.search = function (r) {
    var term = String(r.q.q || '').trim();
    shell('', 'Search', term ? 'Results for “' + term + '”' : '');
    if (term.length < 2) { view('<div class="card empty">Type at least 2 characters to search. Tip: press Ctrl+K anywhere for instant results.</div>'); return; }
    api('/admin/search' + qs({ q: term, limit: 25 })).then(function (j) {
      var groups = SEARCH_GROUPS.filter(function (g) { return (j[g[0]] || []).length; });
      var more = { users: '#/users' + qs({ q: term }), properties: '#/listings' + qs({ q: term }), contacts: '#/mail-contacts' + qs({ q: term }), tickets: '#/support' + qs({ q: term }) };
      var payActions = [];
      view(!groups.length ? '<div class="card empty">Nothing matches “' + esc(term) + '”. Try a name, “first last”, email, phone (any format), listing title or area, payment reference, ticket subject or an ID.</div>' :
        '<div class="row chips" style="margin-bottom:12px">' + groups.map(function (g) { return '<a class="btn sm" href="#sr-' + g[0] + '">' + esc(g[1]) + ' <b>' + j[g[0]].length + (j[g[0]].length >= 25 ? '+' : '') + '</b></a>'; }).join('') + '</div>' +
        '<div class="grid cols-2">' + groups.map(function (g) {
          var rows = j[g[0]].map(function (x) { var it = g[2](x); if (it[3]) payActions.push(it[3]); return '<tr class="click"' + (it[2] ? ' data-go="' + esc(it[2]) + '"' : ' data-srun="' + (payActions.length - 1) + '"') + '><td><b>' + it[0] + '</b><div class="faint">' + it[1] + '</div></td></tr>'; }).join('');
          return '<div id="sr-' + g[0] + '">' + section(g[1], '<div class="table-wrap"><table><tbody>' + rows + '</tbody></table></div>', more[g[0]] && j[g[0]].length >= 25 ? '<a class="btn sm" href="' + more[g[0]] + '">See all →</a>' : '<span class="faint">' + j[g[0]].length + '</span>') + '</div>';
        }).join('') + '</div>');
      bindGo(); bind('[data-srun]', function (i) { payActions[Number(i)](); });
      $$('.chips a[href^="#sr-"]').forEach(function (a) { a.onclick = function (e) { e.preventDefault(); var t = document.getElementById(a.getAttribute('href').slice(1)); if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' }); }; });
    }).catch(fail);
  };
  function bindGo() { bind('[data-go]', function (h) { location.hash = h; }); }

  // ═════════ ID verification ═════════
  var REASON = { FACE_BORDERLINE: ['Close match', 'warn'], MANUAL_REQUEST: ['Asked for manual review', ''], FACE_MISMATCH: ['Face did not match', 'bad'], NIN_NOT_FOUND: ['NIN not found', 'bad'],
    PROVIDER_REVIEW: ['ninja.ng asked for review', 'warn'], PROVIDER_UNKNOWN_OUTCOME: ['Unclear result', 'warn'], DETAILS_MISMATCH: ['Details did not match', 'bad'], NIN_SUSPENDED: ['NIN suspended', 'bad'],
    UNDERAGE: ['Under 18', 'bad'], PROVIDER_UNAVAILABLE: ['Automatic check could not finish', 'warn'], LIVENESS_FAILED: ['Liveness failed', 'bad'], LINK_EXPIRED: ['Link expired unused', 'grey'], REPLACED: ['Replaced by a new check', 'grey'], NIN_IN_USE: ['NIN on another account', 'warn'], POSSIBLE_DUPLICATE: ['Same person as another verified account?', 'warn'],
    REJECTED_BY_ADMIN: ['Rejected by admin', 'bad'], REVOKED: ['Revoked', 'bad'], SUPERSEDED: ['Superseded', 'grey'] };
  function reasonBadge(v) { var k = v.failure_reason || (v.nin_last3 === '---' && v.status === 'manual_review' ? 'MANUAL_REQUEST' : ''); var x = REASON[k]; return x ? badge(x[0], x[1]) : k ? badge(k.toLowerCase().replace(/_/g, ' '), 'grey') : ''; }
  var DOC = { nin_slip: 'NIN slip', national_id: 'National ID card', passport: 'International passport', drivers_licence: 'Driver’s licence', voters_card: 'Voter’s card', other: 'ID document' };
  function nameMatch(nimc, first, last) {
    var norm = function (s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(function (t) { return t.length > 1; }); };
    var a = norm(nimc), b = norm((first || '') + ' ' + (last || ''));
    if (!a.length || !b.length) return null;
    var hits = b.filter(function (t) { return a.indexOf(t) >= 0; }).length;
    return hits >= Math.min(2, b.length) ? 'match' : hits ? 'partial' : 'mismatch';
  }

  PAGES.verifications = function (r) {
    if (r.path[1]) return verificationDetail(r.path[1]);
    var tab = r.q.tab || 'manual_review'; var page = Number(r.q.page || 1);
    shell('verifications', 'ID verification', 'Review NIN checks the automatic matcher could not decide, and requests for manual verification.');
    api('/admin/verifications' + qs({ status: tab, page: page, limit: PAGE })).then(function (j) {
      var c = j.counts || {};
      view(tabs([['manual_review', 'Needs review', c.manual_review], ['failed', 'Failed', c.failed], ['success', 'Passed', c.success]], tab, function (t) { return '/verifications?tab=' + t; }) +
        '<div class="card">' + table(['Person', 'Why it is here', 'Face score', 'Evidence', 'NIN', 'Submitted'], j.verifications, function (v) {
          var u = v.user || {};
          var ev = (v.hasSelfie ? badge('Selfie', 'ok') : '') + (v.hasNimcPhoto ? badge('NIMC photo', 'ok') : '') + (v.hasNimcResponse ? badge('NIN response', 'grey') : '') + (v.hasDocument ? badge(DOC[v.document_type] || 'ID', 'ok') : '') + (v.metadata && v.metadata.nimc_name ? badge('NIMC name', 'grey') : '');
          return '<tr class="click" data-go="#/verifications/' + esc(v.id) + '"><td><div class="row">' + avatar(u) + '<div><b>' + name(u) + '</b><div class="faint">' + label(u.role) + ' · ' + esc(u.phone || u.email || '') + '</div></div></div></td>' +
            '<td>' + reasonBadge(v) + (v.metadata && v.metadata.note ? '<div class="faint">“' + esc(String(v.metadata.note).slice(0, 80)) + '”</div>' : '') + '</td>' +
            '<td class="num">' + (v.confidence != null ? Math.round(Number(v.confidence)) + '%' : '—') + '</td><td><div class="chips">' + (ev || '<span class="faint">none</span>') + '</div></td>' +
            '<td class="num">•••' + esc(v.nin_last3) + '</td><td class="num">' + when(v.created_at) + '<div class="faint">' + ago(v.created_at) + '</div></td></tr>';
        }, tab === 'manual_review' ? 'No ID checks waiting. 🎉' : 'Nothing here.') + '</div>' + pager(page, j.total, r.raw));
      bindGo();
    }).catch(fail);
  };

  function verificationDetail(id) {
    shell('verifications', 'ID review', '', '<a class="btn sm" href="#/verifications">← Back to queue</a>');
    api('/admin/verifications/' + encodeURIComponent(id)).then(function (j) {
      var v = j.verification, u = j.user || {}, e = j.evidence || {}, meta = v.metadata || {};
      shell('verifications', 'ID review: ' + plainName(u), 'Submitted ' + when(v.created_at) + ' · ' + ago(v.created_at), '<a class="btn sm" href="#/verifications">← Back to queue</a>');
      var fig = function (url, cap, sub, pdf) {
        if (!url) return '<figure><div class="none">' + esc(cap) + ':<br>not provided</div><figcaption><span>' + esc(cap) + '</span></figcaption></figure>';
        if (pdf) return '<figure><div class="none"><a class="btn" target="_blank" rel="noopener" href="' + safeUrl(url) + '">Open PDF</a></div><figcaption><span>' + esc(cap) + '</span><span>' + esc(sub || '') + '</span></figcaption></figure>';
        return '<figure><a target="_blank" rel="noopener" href="' + safeUrl(url) + '"><img alt="' + esc(cap) + '" src="' + safeUrl(url) + '"></a><figcaption><span>' + esc(cap) + '</span><span>' + esc(sub || '') + '</span></figcaption></figure>';
      };
      var match = nameMatch(meta.nimc_name, u.first_name, u.last_name);
      var matchBadge = match === 'match' ? badge('Names match', 'ok') : match === 'partial' ? badge('Partly matches', 'warn') : match === 'mismatch' ? badge('Names differ', 'bad') : '';
      var open = v.status === 'manual_review';
      var warnings = (j.sameNinOtherAccounts || []).length ? '<div class="alert bad"><b>This NIN was also used by another account:</b> ' + j.sameNinOtherAccounts.map(function (x) { return userLink(x.user); }).join(', ') + '. Approving is blocked if that account is already verified.</div>' : '';
      if (u.nin_verified) warnings += '<div class="alert ok">This account is already NIN-verified.</div>';
      if (u.is_suspended) warnings += '<div class="alert warn">This account is suspended.</div>';
      var nimcImgs = e.nimcImages || [];
      // The NIN check response, flattened into rows (pictures are shown with the evidence, so they are placeholders here).
      var flat = function (o, pre, out) {
        Object.keys(o || {}).forEach(function (k) {
          var val = o[k], key = pre ? pre + '.' + k : k;
          if (val && typeof val === 'object' && !Array.isArray(val)) flat(val, key, out);
          else if (Array.isArray(val) && val.some(function (x) { return x && typeof x === 'object'; })) val.forEach(function (x, i) { if (x && typeof x === 'object') flat(x, key + '[' + i + ']', out); else out.push([key + '[' + i + ']', x]); });
          else out.push([key, Array.isArray(val) ? val.join(', ') : val]);
        });
        return out;
      };
      var nimcRows = e.nimcResponse ? flat(e.nimcResponse, '', []) : [];
      var nimcSection = e.nimcResponse
        ? section('NIN verification response', '<p class="muted" style="margin:0">Everything the NIN check returned for this attempt (' + (meta.provider === 'bytid' ? 'Bytid: the NIMC record, face match and liveness result; the NIMC photo is shown with the evidence above' : 'ninja.ng: outcome, face score and how each detail matched; ninja.ng never sends the NIN or the NIMC record back') + '). Pictures are shown with the evidence above.</p>' +
            '<div style="max-height:460px;overflow:auto">' + kv(nimcRows.map(function (x) { return [x[0].replace(/_/g, ' '), x[1] == null || x[1] === '' ? '' : '<span style="word-break:break-word">' + esc(String(x[1])) + '</span>']; })) + '</div>' +
            '<details><summary class="faint" style="cursor:pointer">Raw JSON</summary><pre style="white-space:pre-wrap;word-break:break-word;max-height:360px;overflow:auto;font-size:12px">' + esc(JSON.stringify(e.nimcResponse, null, 2)) + '</pre></details>')
        : '';
      if (!e.selfieUrl && !e.documentUrl && !nimcImgs.length) warnings +='<div class="alert info">No photos were kept for this check (older checks, or the person sent none). Ask them to submit a manual review with a photo of their ID from the app, or verify them on a video call.</div>';
      view('<div class="stack">' + warnings + '<div class="grid cols-2">' +
        section('Evidence', '<div class="evidence">' + fig(e.selfieUrl, 'Selfie', v.confidence != null ? 'face score ' + Math.round(v.confidence) + '%' : '') +
          nimcImgs.map(function (x, i) { return fig(x.url, i === 0 && !/signature/i.test(x.field) ? 'NIMC ID photo' : /signature/i.test(x.field) ? 'NIMC signature' : 'NIMC picture', 'from the NIN check · ' + x.field); }).join('') +
          (e.documentUrl || !nimcImgs.length ? fig(e.documentUrl, DOC[e.documentType] || 'ID document', '', e.documentIsPdf) : '') +
          (safeUrl(u.avatar_url) ? fig(u.avatar_url, 'Profile photo', 'on the account') : '') + '</div><div class="faint">Photos open full size in a new tab. Links expire after 10 minutes. The selfie, NIMC photo and NIN response from a NIN check are kept on file; ID documents sent for manual review are deleted once you decide.</div>') +
        '<div class="stack">' + section('Does it match the account?',
          '<div class="compare"><div><div class="label">Name on the account</div><div class="value">' + name(u) + '</div></div><div><div class="label">Name on the NIMC record</div><div class="value">' + (meta.nimc_name ? esc(meta.nimc_name) : '<span class="faint">not available</span>') + '</div></div></div>' +
          '<div class="row">' + matchBadge + reasonBadge(v) + statusBadge(v.status) + '</div>' +
          kv([['Face score', v.confidence != null ? Math.round(v.confidence) + '%' : '—'], ['NIN', '••••••••' + esc(v.nin_last3)], ['Date of birth', esc(u.date_of_birth ? day(u.date_of_birth) : '')],
            ['Phone', esc(u.phone || '') + (u.phone_verified ? ' ' + badge('verified', 'ok') : '')], ['Email', esc(u.email || '')], ['Role', label(u.role)], ['Joined', when(u.created_at)],
            ['Their note', meta.note ? '“' + esc(meta.note) + '”' : ''], ['Details they gave', esc([meta.typed_name, meta.typed_dob ? day(meta.typed_dob) : '', meta.typed_gender].filter(Boolean).join(' · '))], [meta.provider === 'bytid' ? 'Bytid liveness' : 'ninja.ng session', meta.provider === 'bytid' ? esc([meta.liveness_status, meta.liveness_score != null ? 'score ' + meta.liveness_score : '', meta.face_match ? 'face ' + meta.face_match : '', meta.nimc_name ? 'NIMC name: ' + meta.nimc_name : ''].filter(Boolean).join(' · ')) : meta.session_id ? '<span class="faint">' + esc(meta.session_id) + (meta.outcome ? ' · ' + esc(meta.outcome) : '') + (meta.sandbox ? ' · sandbox' : '') + '</span>' : (meta.request_id ? '<span class="faint">' + esc(meta.request_id) + '</span>' : '')],
            ['Paid for this check', j.payment ? esc(naira(j.payment.amount_kobo)) + ' ' + statusBadge(j.payment.status) + ' <span class="faint">' + esc(j.payment.reference) + (j.payment.paid_at ? ' · ' + when(j.payment.paid_at) : '') + '</span>' : ''],
            ['Split', meta.price ? esc(naira(meta.price.provider_kobo)) + (meta.provider === 'bytid' ? ' Bytid' : ' ninja.ng') + ' + <b>' + esc(naira(meta.price.rentcreeb_kobo)) + ' RentCreeb</b>' : ''],
            ['Attempts used', esc(j.attempts.paid ? String(j.attempts.used) + ' (paid checks, no limit)' : j.attempts.used + ' of ' + j.attempts.max)], v.review_note ? ['Review note', esc(v.review_note)] : null, v.reviewed_at ? ['Reviewed', when(v.reviewed_at)] : null]) +
          '<div class="row"><a class="btn sm" href="#/users/' + esc(u.id) + '">Open account →</a></div>') +
        section('Decision', open ? '<p class="muted" style="margin:0">Approve only if the selfie is clearly the same person as the ID photo, and the names agree.</p><div class="row"><button class="btn ok" id="v-ok">Approve: verify identity</button><button class="btn ghost-danger" id="v-no">Reject</button></div>'
          : '<div class="row">' + statusBadge(v.status) + '<span class="muted">This check is closed.</span>' + (!u.nin_verified ? '<button class="btn sm" id="v-reset">Reset attempts so they can retry</button>' : '') + '</div>') + '</div></div>' +
        nimcSection +
        section('All checks for this person', table(['Status', 'Reason', 'Score', 'Counts toward limit', 'When', 'Note'], j.history, function (h) {
          return '<tr' + (h.id === v.id ? ' style="font-weight:600"' : ' class="click" data-go="#/verifications/' + esc(h.id) + '"') + '><td>' + statusBadge(h.status) + '</td><td>' + reasonBadge(h) + '</td><td class="num">' + (h.confidence != null ? Math.round(h.confidence) + '%' : '—') + '</td><td>' + (h.status === 'failed' ? (h.counts_as_attempt === false ? 'No' : 'Yes') : '—') + '</td><td class="num">' + when(h.created_at) + '</td><td class="faint">' + esc(h.review_note || '') + '</td></tr>';
        })) + '</div>');
      bindGo();
      on('v-ok', function () {
        form({ title: 'Verify ' + plainName(u) + '?', body: 'They get full access to RentCreeb and are told by notification and email.', fields: [{ name: 'note', label: 'Note for the audit log (optional)', type: 'textarea', placeholder: 'e.g. Selfie matches NIN slip; names agree' }], confirm: 'Verify identity' })
          .then(function (x) { if (x) act(post('/admin/verifications/' + v.id + '/approve', { note: x.note }), 'Identity verified').then(function () { location.hash = '#/verifications'; }); });
      });
      on('v-no', function () {
        form({ title: 'Reject this ID check', fields: [
          { name: 'reason', label: 'Message to the person', type: 'textarea', required: true, min: 3, placeholder: 'e.g. Your selfie was too dark to compare. Please retake it facing a window.' },
          { name: 'allowRetry', label: 'Let them try again', type: 'checkbox', value: true, hint: 'Resets their attempt count. Untick for suspected fraud.' }], confirm: 'Reject', danger: true })
          .then(function (x) { if (x) act(post('/admin/verifications/' + v.id + '/reject', { reason: x.reason, allowRetry: !!x.allowRetry }), 'ID check rejected').then(function () { location.hash = '#/verifications'; }); });
      });
      on('v-reset', function () { act(post('/admin/users/' + u.id + '/reset-attempts'), 'Attempts reset: they can verify again'); });
    }).catch(fail);
  }

  // ───────── AI listing review ─────────
  var STAGE = { rules: 'checking the rules', ai: 'AI is looking at the photos and text', deciding: 'deciding' };
  function liveBadge(st) {
    if (!st || st.status === 'done') return '';
    return st.status === 'running' ? badge('AI checking now: ' + (STAGE[st.stage] || 'working'), 'warn') : badge('AI check queued' + (st.attempts ? ' (retry ' + st.attempts + ')' : ''), 'grey');
  }
  function aiBadge(rv, st) {
    if (st && st.status !== 'done') return liveBadge(st);
    if (!rv) return badge('AI check pending', 'grey');
    if (rv.decision === 'auto_approved') return badge('Approved by AI', 'ok');
    if (rv.decision === 'error') return badge('AI check failed', 'bad');
    return badge('AI: needs a look', 'warn');
  }
  function aiSummary(rv, st) {
    if (st && st.status !== 'done') return '<div class="faint">' + liveBadge(st) + '</div>';
    if (!rv) return '';
    var reasons = (rv.reasons || []).slice(0, 3).map(esc).join(' · ');
    return '<div class="faint">' + aiBadge(rv) + ' ' + (rv.ai && rv.ai.summary ? esc(rv.ai.summary) + ' ' : '') + (reasons ? '<br>Why not auto-approved: ' + reasons : '') + '</div>';
  }
  function aiPanel(rv, p) {
    var st = p.ai_status;
    var runBtns = '<button class="btn sm" id="ai-run">Check now (report only)</button>' + (p.status === 'pending' ? '<button class="btn sm primary" id="ai-apply">Re-run automatic check</button>' : '');
    if (st && st.status !== 'done') return section('AI review', '<div class="row">' + liveBadge(st) + '<span class="faint">since ' + ago(st.since) + '. This page updates by itself.</span></div>' + (rv ? '<div class="faint">Previous result: ' + aiBadge(rv) + '</div>' : ''));
    if (!rv) return section('AI review', '<div class="faint">Not checked yet. Pending listings are checked automatically within a few minutes of their last change.</div>', '<div class="row">' + runBtns + '</div>');
    var checks = (rv.checks || []).map(function (c) { return '<div class="row" style="gap:8px"><span class="dot ' + (c.ok ? 'ok' : c.soft ? 'warn' : 'bad') + '"></span><span>' + esc(c.label) + (c.soft && !c.ok ? ' (hint, does not block)' : '') + '</span>' + (c.detail ? '<span class="faint">' + esc(c.detail) + '</span>' : '') + '</div>'; }).join('');
    var ai = rv.ai ? '<div class="stack" style="gap:6px"><div class="row">' + badge('AI verdict: ' + (rv.ai.verdict === 'approve' ? 'looks genuine' : 'needs review'), rv.ai.verdict === 'approve' ? 'ok' : 'warn') + badge(Math.round(rv.ai.confidence * 100) + '% confident', 'grey') + '</div>' +
      (rv.ai.summary ? '<div class="quote">' + esc(rv.ai.summary) + '</div>' : '') +
      (rv.ai.issues && rv.ai.issues.length ? '<div><b>Issues</b><ul style="margin:4px 0 0 18px;padding:0">' + rv.ai.issues.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div>' : '') +
      (rv.ai.photos && rv.ai.photos.length ? '<div><b>Photos</b>' + rv.ai.photos.map(function (ph) { return '<div class="row" style="gap:8px"><span class="dot ' + (ph.ok ? 'ok' : 'bad') + '"></span><span class="faint">#' + (ph.index + 1) + '</span><span>' + esc(ph.shows) + '</span>' + (ph.note ? '<span class="faint">' + esc(ph.note) + '</span>' : '') + '</div>'; }).join('') + '</div>' : '') + '</div>'
      : '<div class="faint">No AI result' + (rv.model ? '' : ' (AI is not configured)') + '.</div>';
    var reasons = (rv.reasons || []).length ? '<div class="alert warn"><b>Not auto-approved because:</b><ul style="margin:4px 0 0 18px;padding:0">' + rv.reasons.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div>' : '';
    return section('AI review', '<div class="row">' + aiBadge(rv) + '<span class="faint">checked ' + ago(rv.at) + (rv.model ? ' · ' + esc(rv.model) : '') + (rv.autoApproveOn ? '' : ' · auto-approval off') + '</span></div>' + reasons +
      '<div class="grid cols-2"><div class="stack" style="gap:6px"><b>Rule checks</b>' + checks + '</div>' + ai + '</div><div class="faint">The AI never rejects on its own: anything it is unsure about waits here for you.</div>', '<div class="row">' + runBtns + '</div>');
  }

  // Live view of the automatic reviewer (polls every 3 s while a listings page is open)
  var liveTimer = null, liveSeen = null;
  function stopLive() { if (liveTimer) { clearInterval(liveTimer); liveTimer = null; } liveSeen = null; }
  function startLive(render) {
    stopLive();
    var tick = function () {
      if (document.visibilityState !== 'visible') return;
      api('/admin/ai-reviews/live').then(function (live) {
        var ids = live.active.map(function (a) { return a.propertyId; }).join(',');
        var finished = liveSeen !== null && liveSeen.split(',').some(function (id) { return id && ids.indexOf(id) < 0; });
        liveSeen = ids;
        render(live, finished);
      }).catch(function () {});
    };
    tick(); liveTimer = setInterval(tick, 3000);
  }
  function renderLivePanel(live, finished) {
    var el = document.getElementById('ai-live'); if (!el) return;
    if (finished) { refreshCounts().catch(function () {}); route(); return; } // a check just finished: show the new state
    var act = live.active.map(function (a) {
      return '<div class="row between" style="padding:6px 0;border-bottom:1px solid var(--border)"><div class="row"><span class="dot ' + (a.status === 'running' ? 'warn' : '') + '"></span><a href="#/listings/' + esc(a.propertyId) + '">' + esc(a.title || 'Listing') + '</a><span class="faint">' + esc(a.area || '') + '</span></div>' +
        '<div class="row">' + liveBadge(a) + '<span class="faint">' + ago(a.since) + '</span></div></div>';
    }).join('');
    var rec = live.recent.slice(0, 6).map(function (r) {
      var b = r.decision === 'auto_approved' ? badge('Approved by AI', 'ok') : r.decision === 'error' ? badge('Check failed', 'bad') : badge('Sent to you', 'warn');
      return '<div class="row between" style="padding:6px 0;border-bottom:1px solid var(--border)"><div class="row"><a href="#/listings/' + esc(r.propertyId) + '">' + esc(r.title || 'Listing') + '</a>' + b + '</div><span class="faint">' + ago(r.at) + '</span></div>';
    }).join('');
    el.innerHTML = '<div class="card stack" style="margin-bottom:12px"><div class="row between"><h3>AI reviewer</h3><span class="faint">' +
      (live.active.length ? live.queue.running + ' checking · ' + Math.max(0, live.active.length - live.queue.running) + ' queued' : 'Idle: new listings are checked within seconds of being submitted') + ' · updates live</span></div>' +
      (act || '') + (rec ? '<div class="faint" style="margin-top:6px">Latest decisions</div>' + rec : '') + '</div>';
  }

  // ═════════ Listings ═════════
  PAGES.listings = function (r) {
    if (r.path[1]) return listingDetail(r.path[1]);
    var tab = r.q.tab || 'pending'; var page = Number(r.q.page || 1);
    shell('listings', 'Listings', 'Approve new listings, take down problem ones, and manage any listing.');
    var search = '<form class="row" id="lsearch" style="margin-bottom:12px"><input class="input" name="q" placeholder="Search title, address, area or city" value="' + esc(r.q.q || '') + '">' +
      '<select class="input" name="type"><option value="">Any type</option>' + ['apartment', 'house', 'duplex', 'bungalow', 'self_contain', 'room', 'shop', 'office', 'land', 'commercial'].map(function (x) { return '<option' + (r.q.type === x ? ' selected' : '') + ' value="' + x + '">' + label(x) + '</option>'; }).join('') + '</select><button class="btn">Search</button></form>';
    var head = tabs([['pending', 'Awaiting approval', counts.pendingProperties || ''], ['approved', 'Live'], ['rejected', 'Rejected / removed'], ['rented', 'Rented'], ['archived', 'Archived'], ['all', 'All']], tab, function (t) { return '/listings?tab=' + t; });
    var req = tab === 'pending' ? api('/admin/properties/pending').then(function (j) { return { properties: j.properties || [], total: (j.properties || []).length }; })
      : api('/admin/properties' + qs({ status: tab === 'all' ? '' : tab, q: r.q.q, type: r.q.type, page: page, limit: PAGE }));
    req.then(function (j) {
      var list = j.properties || [];
      var bulk = tab === 'pending' && list.length ? '<div class="card row between" style="margin-bottom:12px"><label class="check"><input type="checkbox" id="sel-all"><span>Select all</span></label><div class="row"><span class="faint" id="sel-n">0 selected</span><button class="btn ok sm" id="bulk-ok" disabled>Approve selected</button><button class="btn ghost-danger sm" id="bulk-no" disabled>Reject selected</button></div></div>' : '';
      view(head + (tab === 'pending' ? '<div id="ai-live"></div>' : search) + bulk + (list.length ? '<div class="stack">' + list.map(function (p) {
        var img = (p.property_media || []).slice().sort(function (a, b) { return (a.position || 0) - (b.position || 0); })[0];
        var acts = p.status === 'pending' ? '<button class="btn ok sm" data-approve="' + esc(p.id) + '">Approve</button><button class="btn ghost-danger sm" data-reject="' + esc(p.id) + '">Reject</button>'
          : ['approved', 'paused', 'unlisted'].indexOf(p.status) >= 0 ? '<button class="btn ghost-danger sm" data-down="' + esc(p.id) + '">Take down</button>'
          : p.status === 'rejected' ? '<button class="btn sm" data-restore="' + esc(p.id) + '">Restore</button>' : '';
        return '<div class="card list-item">' + (tab === 'pending' ? '<input type="checkbox" class="sel" data-id="' + esc(p.id) + '" aria-label="Select">' : '') +
          (img && safeUrl(img.url) ? '<img class="thumb" alt="" src="' + safeUrl(img.url) + '">' : '<div class="thumb"></div>') +
          '<div class="grow stack" style="gap:4px"><div class="row between"><h3><a href="#/listings/' + esc(p.id) + '">' + esc(p.title) + '</a></h3><div class="row">' + (p.is_verified ? badge('Verified', 'ok') : '') + statusBadge(p.status) + '</div></div>' +
          '<div class="muted">' + esc([p.address, p.area, p.city].filter(Boolean).join(', ')) + '</div>' +
          '<div class="row"><b class="num">' + naira(p.price_kobo) + '/' + esc(p.price_period || 'year') + '</b><span class="faint">' + label(p.property_type || '') + (p.bedrooms ? ' · ' + p.bedrooms + ' bed' : '') + '</span>' +
          (p.owner ? '<span class="faint">· by ' + userLink(Object.assign({ id: p.owner_id }, p.owner)) + ' (' + label(p.owner.role) + ')' + (p.owner.nin_verified === false ? ' ' + badge('owner not verified', 'warn') : '') + '</span>' : '') + '<span class="faint">· ' + ago(p.created_at) + '</span><span class="faint">· ' + (p.property_media || []).length + ' photos</span></div>' +
          (p.rejection_reason ? '<div class="faint">Reason: ' + esc(p.rejection_reason) + '</div>' : '') + (p.status === 'pending' ? aiSummary(p.ai_review, p.ai_status) : '') + (p.description ? '<div class="quote">' + esc(String(p.description).slice(0, 500)) + '</div>' : '') +
          '</div><div class="stack">' + acts + '<a class="btn sm" href="#/listings/' + esc(p.id) + '">Details</a></div></div>';
      }).join('') + '</div>' : '<div class="card empty">Nothing here.</div>') + (tab === 'pending' ? '' : pager(page, j.total, r.raw)));
      var sf = $('#lsearch'); if (sf) sf.onsubmit = function (e) { e.preventDefault(); location.hash = '#/listings' + qs({ tab: tab, q: e.target.q.value.trim(), type: e.target.type.value }); };
      if (tab === 'pending') startLive(renderLivePanel);
      bindListingActions();
      var selected = function () { return $$('.sel:checked').map(function (x) { return x.dataset.id; }); };
      var upd = function () { var n = selected().length; var t = $('#sel-n'); if (t) t.textContent = n + ' selected'; ['bulk-ok', 'bulk-no'].forEach(function (b) { var el = document.getElementById(b); if (el) el.disabled = !n; }); };
      $$('.sel').forEach(function (x) { x.onchange = upd; });
      var all = $('#sel-all'); if (all) all.onchange = function () { $$('.sel').forEach(function (x) { x.checked = all.checked; }); upd(); };
      on('bulk-ok', function () { var ids = selected(); act(post('/admin/properties/bulk-decision', { ids: ids, approve: true }), ids.length + ' listings approved'); });
      on('bulk-no', function () { var ids = selected(); reason('Reject ' + ids.length + ' listings', 'Reason (sent to each owner)', { confirm: 'Reject all', danger: true }).then(function (v) { if (v) act(post('/admin/properties/bulk-decision', { ids: ids, approve: false, reason: v.reason }), 'Listings rejected'); }); });
    }).catch(fail);
  };
  function bindListingActions() {
    bind('[data-approve]', function (id) { act(post('/admin/properties/' + id + '/decision', { approve: true }), 'Listing approved'); });
    bind('[data-reject]', function (id) { reason('Reject listing', 'Reason (sent to the owner)', { placeholder: 'e.g. Photos are unclear: please upload clear photos of each room', confirm: 'Reject', danger: true })
      .then(function (m) { if (m) act(post('/admin/properties/' + id + '/decision', { approve: false, reason: m.reason }), 'Listing rejected'); }); });
    bind('[data-down]', function (id) { reason('Take listing down', 'Reason (sent to the owner)', { body: 'It disappears from search immediately. The owner is notified.', confirm: 'Take down', danger: true })
      .then(function (m) { if (m) act(post('/admin/properties/' + id + '/takedown', { down: true, reason: m.reason }), 'Listing taken down'); }); });
    bind('[data-restore]', function (id) { act(post('/admin/properties/' + id + '/takedown', { down: false }), 'Listing restored'); });
  }
  function listingDetail(id) {
    shell('listings', 'Listing', '', '<a class="btn sm" href="#/listings">← Listings</a>');
    api('/admin/properties/' + encodeURIComponent(id)).then(function (j) {
      var p = j.property, o = p.owner || {};
      shell('listings', p.title, [p.address, p.area, p.city].filter(Boolean).join(', '), '<a class="btn sm" href="#/listings">← Listings</a>');
      var media = (p.property_media || []).map(function (m) {
        if (!safeUrl(m.url)) return '';
        return m.media_type === 'video' ? '<a target="_blank" rel="noopener" href="' + safeUrl(m.url) + '"><video src="' + safeUrl(m.url) + '" muted></video></a>' : '<a target="_blank" rel="noopener" href="' + safeUrl(m.url) + '"><img alt="" src="' + safeUrl(m.url) + '"></a>';
      }).join('');
      var acts = (p.status === 'pending' ? '<button class="btn ok" data-approve="' + esc(p.id) + '">Approve</button><button class="btn ghost-danger" data-reject="' + esc(p.id) + '">Reject</button>' : '') +
        (['approved', 'paused', 'unlisted'].indexOf(p.status) >= 0 ? '<button class="btn ghost-danger" data-down="' + esc(p.id) + '">Take down</button>' : '') +
        (p.status === 'rejected' ? '<button class="btn" data-restore="' + esc(p.id) + '">Restore</button>' : '') +
        '<button class="btn" id="p-status">Change status</button><button class="btn" id="p-verify">' + (p.is_verified ? 'Remove verified badge' : 'Give verified badge') + '</button>';
      view('<div class="stack"><div class="card row between"><div class="row">' + statusBadge(p.status) + (p.is_verified ? badge('Verified listing', 'ok') : badge('Not verified', 'grey')) + '<span class="faint">' + j.savedCount + ' saves · created ' + when(p.created_at) + '</span></div><div class="row">' + acts + '</div></div>' +
        (p.rejection_reason ? '<div class="alert warn">Reason given: ' + esc(p.rejection_reason) + '</div>' : '') +
        aiPanel(p.ai_review, p) +
        section('Photos & videos (' + (p.property_media || []).length + ')', media ? '<div class="gallery">' + media + '</div>' : '<div class="faint">No media</div>') +
        ((p.video_urls || []).length ? section('Video tour links (' + p.video_urls.length + ')', videoCards(p.video_urls) + '<div class="faint">Check the video shows this property before approving.</div>') : '') +
        '<div class="grid cols-2">' + section('Details', kv([['Price', '<b>' + naira(p.price_kobo) + '</b> / ' + esc(p.price_period)], ['Type', label(p.property_type)], ['Bedrooms', esc(p.bedrooms)], ['Bathrooms', esc(p.bathrooms)],
          ['Size', p.size_sqm ? esc(p.size_sqm) + ' m²' : ''], ['Inspection fee', p.inspection_fee_kobo != null ? naira(p.inspection_fee_kobo) : ''], ['Caution fee', p.caution_fee_kobo != null ? naira(p.caution_fee_kobo) : ''], ['Agency fee', p.agency_fee_kobo != null ? naira(p.agency_fee_kobo) : ''],
          ['Amenities', (p.amenities || []).map(function (a) { return badge(a, 'grey'); }).join(' ')], ['Security', (p.security_features || []).map(function (a) { return badge(a, 'grey'); }).join(' ')], ['Title document', esc(p.title_document || '')], ['Landmark', esc(p.landmark || '')],
          ['Map', p.lat && p.lng ? '<a target="_blank" rel="noopener" href="https://www.google.com/maps?q=' + encodeURIComponent(p.lat + ',' + p.lng) + '">Open in Google Maps</a>' : '']]) + (p.description ? '<div class="quote">' + esc(p.description) + '</div>' : '')) +
        section('Owner', '<div class="row">' + avatar(o) + '<div><b>' + userLink(o) + '</b><div class="faint">' + label(o.role) + ' · ' + esc(o.phone || '') + ' · ' + esc(o.email || '') + '</div></div></div><div class="chips">' + (o.nin_verified ? badge('NIN verified', 'ok') : badge('Not verified', 'warn')) + (o.is_suspended ? badge('Suspended', 'bad') : '') + '</div>') + '</div>' +
        (j.units.length ? section('Units (' + j.units.length + ')', table(['Unit', 'Type', 'Rent / month', 'Status'], j.units, function (u) { return '<tr><td>' + esc(u.label) + '</td><td>' + label(u.unit_type) + '</td><td class="num">' + naira(u.rent_kobo) + '</td><td>' + statusBadge(u.status) + '</td></tr>'; })) : '') +
        '<div class="grid cols-2">' + section('Bookings', table(['Tenant', 'Status', 'Date', 'Amount'], j.bookings, function (b) { return '<tr class="click" data-go="#/bookings/' + esc(b.id) + '"><td>' + name(b.tenant) + '</td><td>' + statusBadge(b.status) + '</td><td class="num">' + when(b.scheduled_at) + '</td><td class="num">' + naira(b.amount_kobo) + '</td></tr>'; }, 'No bookings')) +
        section('Reviews', table(['Rating', 'By', 'Comment'], j.reviews, function (x) { return '<tr><td>' + '★'.repeat(x.rating) + (x.hidden ? ' ' + badge('hidden', 'grey') : '') + '</td><td>' + name(x.reviewer) + '</td><td class="faint">' + esc(String(x.comment || '').slice(0, 120)) + '</td></tr>'; }, 'No reviews')) + '</div>' +
        (j.tenancies.length ? section('Tenancies', table(['Tenant', 'Status', 'Rent', 'Lease'], j.tenancies, function (t) { return '<tr class="click" data-go="#/tenancies/' + esc(t.id) + '"><td>' + name(t.tenant) + '</td><td>' + statusBadge(t.status) + '</td><td class="num">' + naira(t.rent_kobo) + ' ' + label(t.frequency) + '</td><td class="num">' + day(t.lease_start) + ' – ' + day(t.lease_end) + '</td></tr>'; })) : '') +
        notesBlock('property', p.id, j.notes) + '</div>');
      bindListingActions(); fillVideoCards(); bindGo(); bindNotes();
      on('p-status', function () {
        form({ title: 'Change listing status', fields: [{ name: 'status', label: 'Status', type: 'select', value: p.status, options: [['approved', 'Live (approved)'], ['pending', 'Awaiting approval'], ['unlisted', 'Unlisted'], ['rented', 'Rented'], ['rejected', 'Rejected / removed'], ['archived', 'Archived']] },
          { name: 'reason', label: 'Reason (sent to the owner)', type: 'textarea' }, { name: 'notifyOwner', label: 'Notify the owner', type: 'checkbox', value: true }], confirm: 'Save' })
          .then(function (v) { if (v) act(api('/admin/properties/' + p.id, { method: 'PATCH', body: { status: v.status, reason: v.reason, notifyOwner: v.notifyOwner } }), 'Status updated'); });
      });
      var runAi = function (apply) {
        if (apply) { post('/admin/properties/' + p.id + '/ai-review', { background: true }).then(function () { toast('Queued: watch it run here'); route(); }).catch(function (e) { toast(e.message, true); }); return; }
        toast('Checking the listing… this takes up to a minute');
        post('/admin/properties/' + p.id + '/ai-review', { apply: false }).then(function (x) {
          toast(x.review.decision === 'error' ? 'The check failed' : 'Checked (nothing changed)');
          route();
        }).catch(function (e) { toast(e.message, true); });
      };
      on('ai-run', function () { runAi(false); });
      on('ai-apply', function () { runAi(true); });
      if (p.ai_status && p.ai_status.status !== 'done') startLive(function (live) {
        var mine = live.active.filter(function (a) { return a.propertyId === p.id; })[0];
        if (!mine) { stopLive(); route(); return; }  // finished: reload to show the result
      });
      on('p-verify', function () { act(api('/admin/properties/' + p.id, { method: 'PATCH', body: { isVerified: !p.is_verified, notifyOwner: false } }), p.is_verified ? 'Badge removed' : 'Listing marked verified'); });
    }).catch(fail);
  }

  // ═════════ Artisans ═════════
  var REL = { client: 'Past client', employer: 'Employer', colleague: 'Colleague', supplier: 'Supplier', landlord: 'Landlord / Estate', other: 'Other' };
  PAGES.artisans = function (r) {
    var tab = r.q.tab || 'pending';
    shell('artisans', 'Artisans', 'Check documents and references, then approve or send back. Withdraw approval when needed.');
    api('/admin/artisans' + qs({ status: tab })).then(function (j) {
      var list = j.artisans || [];
      view(tabs([['pending', 'Awaiting review', counts.pendingArtisans || ''], ['approved', 'Approved'], ['rejected', 'Sent back'], ['draft', 'Not submitted']], tab, function (t) { return '/artisans?tab=' + t; }) + (list.length ? '<div class="stack">' + list.map(function (a) {
        var p = a.profiles || {};
        var docs = (a.artisan_documents || []).map(function (d) { return '<button class="btn sm" data-doc="' + esc(d.id) + '">View ' + label(d.doc_type) + '</button>'; }).join('') || '<span class="faint">No documents</span>';
        var refs = (a.artisan_references || []).map(function (x) {
          var socials = (x.socials || []).map(function (s) { var h = String(s.handle || ''); var href = /^https?:\/\//i.test(h) ? h : ''; return badge(s.platform + ': ' + h, 'grey') + (href ? ' <a target="_blank" rel="noopener" href="' + safeUrl(href) + '">open</a>' : ''); }).join(' ');
          return '<div class="ref"><div class="row between"><b>' + esc(x.name) + '</b>' + (x.consent ? badge('Agreed to be contacted', 'ok') : badge('No consent recorded', 'warn')) + '</div>' +
            '<div class="muted">' + esc([REL[x.relationship] || x.relationship, [x.job_title, x.company].filter(Boolean).join(' at '), x.years_known != null ? 'known ' + x.years_known + ' yr' : ''].filter(Boolean).join(' · ')) + '</div>' +
            '<div><a href="tel:' + esc(x.phone) + '">' + esc(x.phone) + '</a>' + (x.email ? ' · <a href="mailto:' + esc(x.email) + '">' + esc(x.email) + '</a>' : '') + '</div>' +
            (socials ? '<div class="chips">' + socials + '</div>' : '') + (x.note ? '<div class="faint">“' + esc(x.note) + '”</div>' : '') + '</div>';
        }).join('') || '<span class="faint">No references given</span>';
        var portfolio = (a.artisan_portfolio || []).filter(function (x) { return safeUrl(x.url); }).map(function (x) { return '<a target="_blank" rel="noopener" href="' + safeUrl(x.url) + '"><img alt="' + esc(x.caption || '') + '" src="' + safeUrl(x.url) + '"></a>'; }).join('');
        var acts = a.review_status === 'pending' ? '<button class="btn ghost-danger" data-areject="' + esc(a.user_id) + '">Send back</button><button class="btn ok" data-aapprove="' + esc(a.user_id) + '">Approve artisan</button>'
          : a.review_status === 'approved' ? '<button class="btn" data-astatus="' + esc(a.user_id) + '">Account status</button><button class="btn ghost-danger" data-arevoke="' + esc(a.user_id) + '">Withdraw approval</button>' : '';
        return '<div class="card stack"><div class="row between"><div class="row">' + avatar(p) + '<div><h3><a href="#/users/' + esc(a.user_id) + '">' + name(p) + '</a></h3><div class="faint">' + esc(p.phone || '') + ' · ' + esc(p.email || '') + '</div></div></div>' +
          '<div class="row">' + (p.nin_verified ? badge('NIN verified', 'ok') : badge('NIN not verified', 'bad')) + statusBadge(a.review_status) + '<span class="faint">' + (a.submitted_at ? 'submitted ' + ago(a.submitted_at) : '') + '</span></div></div>' +
          kv([['Primary skill', '<b>' + esc(a.skill_category || '—') + '</b>'], ['Other skills', '<div class="chips">' + ((a.additional_skills || []).map(function (s) { return badge(s, 'grey'); }).join('') || '—') + '</div>'],
            ['Service areas', '<div class="chips">' + ((a.service_areas || []).map(function (s) { return badge(s, 'grey'); }).join('') || '—') + '</div>'], ['Experience', esc(a.years_experience || 0) + ' years'],
            ['Home', esc([a.home_address, a.lga, a.state].filter(Boolean).join(', '))], a.bio ? ['Bio', esc(a.bio)] : null, a.review_note ? ['Last note', esc(a.review_note)] : null, ['Documents', '<div class="row">' + docs + '</div>']]) +
          (portfolio ? '<div><h3 style="margin-bottom:8px">Portfolio</h3><div class="gallery">' + portfolio + '</div></div>' : '') +
          '<div><h3 style="margin-bottom:8px">References</h3><div class="grid cols-2">' + refs + '</div></div>' +
          (acts ? '<div class="row" style="justify-content:flex-end">' + acts + '</div>' : '') + '</div>';
      }).join('') + '</div>' : '<div class="card empty">' + (tab === 'pending' ? 'No applications waiting. 🎉' : 'Nothing here.') + '</div>'));
      bind('[data-doc]', function (id) { api('/admin/artisan-documents/' + id + '/url').then(function (x) { window.open(x.url, '_blank', 'noopener'); }).catch(function (e) { toast(e.message, true); }); });
      bind('[data-aapprove]', function (id) { act(post('/admin/artisans/' + id + '/decision', { approve: true }), 'Artisan approved'); });
      // Migration 051: active / restricted / under review / suspended, and categories they may not work in.
      bind('[data-astatus]', function (id) {
        var a = list.filter(function (x) { return x.user_id === id; })[0] || {};
        form({ title: 'Artisan account status', body: 'Suspended artisans get no new jobs but can still withdraw money they have earned. Everything is audited.', fields: [
          { name: 'status', label: 'Status', type: 'select', value: a.account_status || 'active', options: [['active', 'Active'], ['restricted', 'Restricted (some categories)'], ['under_review', 'Under review'], ['suspended', 'Suspended']] },
          { name: 'restricted', label: 'Restricted categories (codes, comma separated, e.g. electrical, gas.install)', value: (a.restricted_categories || []).join(', ') },
          { name: 'reason', label: 'Reason (sent to the artisan and kept in the audit log)', type: 'textarea', required: true, min: 3 }], confirm: 'Save' })
          .then(function (v) { if (v) act(post('/admin/artisans/' + id + '/status', { status: v.status, reason: v.reason, restrictedCategories: String(v.restricted || '').split(',').map(function (c) { return c.trim(); }).filter(Boolean) }), 'Status saved'); });
      });
      bind('[data-areject]', function (id) { reason('Send application back', 'What needs fixing? (sent to the artisan)', { placeholder: 'e.g. Your ID photo is blurry: please upload a clearer one', confirm: 'Send back', danger: true })
        .then(function (m) { if (m) act(post('/admin/artisans/' + id + '/decision', { approve: false, reason: m.reason }), 'Application sent back'); }); });
      bind('[data-arevoke]', function (id) { reason('Withdraw artisan approval', 'Reason (sent to the artisan)', { body: 'They stop getting job alerts until they resubmit and you approve again.', confirm: 'Withdraw', danger: true })
        .then(function (m) { if (m) act(post('/admin/artisans/' + id + '/revoke', { reason: m.reason }), 'Approval withdrawn'); }); });
    }).catch(fail);
  };

  // ═════════ Reports ═════════
  PAGES.reports = function (r) {
    var tab = r.q.tab || 'open'; var page = Number(r.q.page || 1);
    shell('reports', 'Reports', 'Scam and misconduct reports filed by users.');
    api('/admin/reports' + qs({ status: tab === 'all' ? '' : tab, page: page, limit: PAGE })).then(function (j) {
      var list = j.reports || [];
      view(tabs([['open', 'Open'], ['investigating', 'Investigating'], ['resolved', 'Resolved'], ['dismissed', 'Dismissed'], ['all', 'All']], tab, function (t) { return '/reports?tab=' + t; }) +
        (list.length ? '<div class="stack">' + list.map(function (x) {
          var ev = (x.evidence_urls || []).filter(function (u) { return safeUrl(u); }).map(function (u) { return '<a target="_blank" rel="noopener" href="' + safeUrl(u) + '"><img class="thumb" alt="Evidence" src="' + safeUrl(u) + '"></a>'; }).join('');
          var agent = x.agent || {};
          return '<div class="card stack"><div class="row between"><div><h3>' + esc(x.reason) + '</h3><div class="faint">Reported ' + ago(x.created_at) + ' by ' + userLink(x.reporter) + '</div></div>' + statusBadge(x.status) + '</div>' +
            '<div class="row">Against: <b>' + userLink(agent) + '</b> <span class="faint">' + label(agent.role) + '</span>' + (agent.is_suspended ? badge('Suspended', 'bad') : '') + (x.reportsAgainstTotal > 1 ? badge(x.reportsAgainstTotal + ' reports in total', 'bad') : '') + '</div>' +
            (x.details ? '<div class="quote">' + esc(x.details) + '</div>' : '') + (ev ? '<div class="row">' + ev + '</div>' : '') + (x.admin_note ? '<div class="faint">Admin note: ' + esc(x.admin_note) + '</div>' : '') +
            '<div class="row" style="justify-content:flex-end">' + (x.booking_id ? '<a class="btn sm" href="#/bookings/' + esc(x.booking_id) + '">Booking</a>' : '') + (x.conversationId ? '<button class="btn sm" data-conv="' + esc(x.conversationId) + '">Read their chat</button>' : '') +
            (agent.id && !agent.is_suspended ? '<button class="btn ghost-danger" data-rsusp="' + esc(agent.id) + '">Suspend reported user</button>' : '') +
            '<button class="btn primary" data-rstat="' + esc(x.id) + '" data-cur="' + esc(x.status) + '">Update status</button></div></div>';
        }).join('') + '</div>' : '<div class="card empty">No reports here.</div>') + pager(page, j.total, r.raw));
      bind('[data-rstat]', function (id, el) {
        form({ title: 'Update report', fields: [{ name: 'status', label: 'Status', type: 'select', value: el.dataset.cur === 'open' ? 'investigating' : el.dataset.cur, options: [['open', 'Open'], ['investigating', 'Investigating'], ['resolved', 'Resolved: action taken'], ['dismissed', 'Dismissed: no breach']] },
          { name: 'adminNote', label: 'Internal note (optional)', type: 'textarea' }, { name: 'notifyReporter', label: 'Tell the reporter the outcome (when resolved or dismissed)', type: 'checkbox', value: true }], confirm: 'Save' })
          .then(function (m) { if (m) act(api('/admin/reports/' + id, { method: 'PATCH', body: { status: m.status, adminNote: m.adminNote, notifyReporter: !!m.notifyReporter } }), 'Report updated'); });
      });
      bind('[data-rsusp]', suspendFlow);
      bind('[data-conv]', openConversation);
    }).catch(fail);
  };
  function suspendFlow(id) {
    form({ title: 'Suspend this account?', body: 'They are signed out of the app and cannot sign in until you lift it.', fields: [
      { name: 'reason', label: 'Reason (kept in the audit log)', type: 'textarea', required: true, min: 3 },
      { name: 'notifyUser', label: 'Email them that their account is suspended (with the reason)', type: 'checkbox' }], confirm: 'Suspend', danger: true })
      .then(function (m) { if (m) act(post('/admin/users/' + id + '/suspend', { suspended: true, reason: m.reason, notifyUser: !!m.notifyUser }), 'Account suspended'); });
  }

  // ═════════ Reviews ═════════
  PAGES.reviews = function (r) {
    var tab = r.q.tab || 'true'; var page = Number(r.q.page || 1);
    shell('reviews', 'Reviews', 'Reviews flagged by agents or users.');
    api('/admin/reviews' + qs({ flagged: tab, page: page, limit: PAGE })).then(function (j) {
      var list = j.reviews || [];
      view(tabs([['true', 'Flagged'], ['hidden', 'Hidden'], ['false', 'All recent']], tab, function (t) { return '/reviews?tab=' + t; }) + (list.length ? '<div class="stack">' + list.map(function (x) {
        var reasons = (x.review_flags || []).map(function (f) { return f.reason; }).filter(Boolean);
        return '<div class="card stack"><div class="row between"><div><b>' + '★'.repeat(x.rating) + '<span class="faint">' + '★'.repeat(5 - x.rating) + '</span></b> <span class="muted">by ' + userLink(x.reviewer) + ' for ' + userLink(x.agent) + (x.properties ? ' · <a href="#/listings/' + esc(x.properties.id) + '">' + esc(x.properties.title) + '</a>' : '') + ' · ' + ago(x.created_at) + '</span></div>' +
          '<div class="row">' + (x.flag_count ? badge(x.flag_count + ' flag' + (x.flag_count === 1 ? '' : 's'), 'warn') : '') + (x.hidden ? badge('Hidden', 'grey') : '') + '</div></div>' +
          (x.comment ? '<div class="quote">' + esc(x.comment) + '</div>' : '<div class="faint">No comment</div>') + (x.reply ? '<div class="faint">Reply: ' + esc(x.reply) + '</div>' : '') + (reasons.length ? '<div class="faint">Flag reasons: ' + reasons.map(esc).join(' · ') + '</div>' : '') +
          '<div class="row" style="justify-content:flex-end">' + (x.flag_count && !x.hidden ? '<button class="btn" data-clear="' + esc(x.id) + '">Keep: clear flags</button>' : '') +
          '<button class="btn ' + (x.hidden ? '' : 'ghost-danger') + '" data-hide="' + esc(x.id) + '" data-h="' + (x.hidden ? '0' : '1') + '">' + (x.hidden ? 'Show again' : 'Hide review') + '</button></div></div>';
      }).join('') + '</div>' : '<div class="card empty">No reviews here.</div>') + pager(page, j.total, r.raw));
      bind('[data-hide]', function (id, el) { act(post('/admin/reviews/' + id + '/hide', { hidden: el.dataset.h === '1' }), el.dataset.h === '1' ? 'Review hidden' : 'Review visible again'); });
      bind('[data-clear]', function (id) { act(post('/admin/reviews/' + id + '/clear-flags'), 'Flags cleared'); });
    }).catch(fail);
  };

  // ═════════ Support ═════════
  // Every ticket is a chat thread in the user's Messages. Replies land there instantly; closing locks the thread.
  var KIND = { support: ['Support', ''], bug: ['Bug', 'warn'], data_request: ['Data request', 'bad'] };
  PAGES.support = function (r) {
    if (r.path[1]) return ticketPage(r.path[1]);
    var tab = r.q.tab || 'awaiting'; var page = Number(r.q.page || 1);
    shell('support', 'Support', 'Requests, bug reports and data requests. Each one is a conversation in the user’s Messages.');
    var filt = '<form class="row" id="tfilter" style="margin-bottom:12px"><input class="input" name="q" placeholder="Search subject or message" value="' + esc(r.q.q || '') + '"><select class="input" name="kind"><option value="">All kinds</option>' +
      [['support', 'Support'], ['bug', 'Bug reports'], ['data_request', 'Data requests']].map(function (x) { return '<option value="' + x[0] + '"' + (r.q.kind === x[0] ? ' selected' : '') + '>' + x[1] + '</option>'; }).join('') + '</select><button class="btn">Filter</button></form>';
    var query = tab === 'awaiting' ? { awaiting: 'staff' } : tab === 'mine' ? { assigned: 'me' } : tab === 'unassigned' ? { assigned: 'none' } : tab === 'all' ? {} : { status: tab };
    var fetchList = function () { return api('/admin/tickets' + qs(Object.assign({}, query, { kind: r.q.kind, q: r.q.q, page: page, limit: PAGE }))).then(function (j) {
      var list = j.tickets || [];
      view(tabs([['awaiting', 'Needs a reply'], ['mine', 'Assigned to me'], ['unassigned', 'Unassigned'], ['open', 'Open'], ['in_progress', 'In progress'], ['resolved', 'Resolved'], ['closed', 'Closed'], ['all', 'All']], tab, function (t) { return '/support' + qs({ tab: t, kind: r.q.kind }); }) + filt +
        (list.length ? '<div class="card">' + table(['', 'Request', 'From', 'Status', 'Last activity'], list, function (t) {
          var k = KIND[t.kind] || [t.kind, ''];
          return '<tr class="click" data-go="#/support/' + esc(t.id) + '"><td>' + (t.awaiting === 'staff' ? '<span class="dot hot" title="Waiting for support"></span>' : '<span class="dot"></span>') + '</td>' +
            '<td><div class="row" style="gap:6px">' + badge(k[0], k[1]) + (t.severity ? badge(t.severity, t.severity === 'high' ? 'bad' : 'grey') : '') + '<b>' + esc(t.subject) + '</b></div><div class="faint clamp">' + esc(t.admin_note && t.awaiting === 'user' ? 'You: ' + t.admin_note : t.message) + '</div></td>' +
            '<td>' + name(t.user) + '<div class="faint">' + esc(t.category) + (t.assignee ? ' \u00b7 ' + (t.assignee.id === me.id ? 'you' : esc(t.assignee.first_name || 'agent')) : '') + '</div></td><td>' + statusBadge(t.status) + (t.awaiting === 'user' ? '<div class="faint">waiting for user</div>' : '') + '</td><td class="num">' + ago(t.last_message_at || t.created_at) + '</td></tr>';
        }) + '</div>' : '<div class="card empty">' + (tab === 'awaiting' ? 'All caught up: nobody is waiting for a reply.' : 'No tickets here.') + '</div>') + pager(page, j.total, r.raw));
      $('#tfilter').onsubmit = function (e) { e.preventDefault(); location.hash = '#/support' + qs({ tab: tab, q: e.target.q.value.trim(), kind: e.target.kind.value }); };
      bindGo();
    }).catch(fail); };
    fetchList();
    // New requests and replies appear on their own (debounced; never while you're typing in the filter).
    var soon = null;
    pageStream = liveStream({ inbox: '1' }, function (type) {
      if (type !== 'ticket') return;
      clearTimeout(soon);
      soon = setTimeout(function () { var a = document.activeElement; if (!a || !a.closest || !a.closest('#tfilter')) fetchList(); }, 400);
    });
  };

  function ticketPage(id) {
    shell('support', 'Support request', '');
    var last = null; var draft = ''; var pending = null; var pendingUrl = null;
    var userTyping = false; var typingOff = null; var userId = null; var liveOn = false;
    var paintTyping = function () { var el = $('#typing-ind'); if (el) el.hidden = !userTyping; var d = $('#live-dot'); if (d) { d.className = 'live-dot' + (liveOn ? ' on' : ''); d.title = liveOn ? 'Live: new messages appear instantly' : 'Reconnecting…'; } };
    // Tell the user "Support is typing…" (throttled; stops after a pause or when the reply is sent).
    var myTyping = false; var lastPing = 0; var idle = null;
    var pingTyping = function (on) {
      clearTimeout(idle);
      if (on) { idle = setTimeout(function () { pingTyping(false); }, 4000); if (Date.now() - lastPing < 3000 && myTyping) return; lastPing = Date.now(); }
      if (!on && !myTyping) return;
      myTyping = on; post('/admin/tickets/' + id + '/typing', { typing: on }).catch(function () {});
    };
    var showChip = function () {
      var c = $('#reply-chip'); if (!c) return;
      if (pendingUrl) { URL.revokeObjectURL(pendingUrl); pendingUrl = null; }
      if (!pending) { c.innerHTML = ''; return; }
      var isImg = /^image\//.test(pending.type); if (isImg) pendingUrl = URL.createObjectURL(pending);
      c.innerHTML = '<div class="file-chip">' + (isImg ? '<img alt="" src="' + pendingUrl + '">' : '<span class="fi">PDF</span>') + '<div><b>' + esc(pending.name) + '</b><div class="faint">' + Math.max(1, Math.round(pending.size / 1024)) + ' KB \u00b7 sent with your reply</div></div><button type="button" class="btn sm" id="chip-x" aria-label="Remove attachment">\u2715</button></div>';
      on('chip-x', function () { pending = null; showChip(); });
    };
    var STATUS = [['open', 'Open'], ['in_progress', 'In progress'], ['resolved', 'Resolved'], ['closed', 'Closed']];
    function load(first) {
      return api('/admin/tickets/' + id).then(function (j) {
        var t = j.ticket; var u = t.user || {};
        var staff = {}; (j.staff || []).forEach(function (s) { staff[s.id] = s; });
        var tail = j.messages.length ? j.messages[j.messages.length - 1] : null;
        var sig = j.messages.length + ':' + (tail ? tail.id + tail.read_at : '') + ':' + t.status + ':' + j.closed;
        if (!first && sig === last) return; last = sig;
        var box = $('#reply-body'); if (box) draft = box.value;
        var k = KIND[t.kind] || [t.kind, ''];
        var thread = j.messages.map(function (m) {
          if (m.system) return '<div class="msg system">' + esc(m.body) + '<div class="meta">' + when(m.created_at) + '</div></div>';
          var att = m.attachment && safeUrl(m.attachment) ? (/^image\//.test(m.attachment_type || '') ? '<button type="button" class="att-btn" data-photo="' + safeUrl(m.attachment) + '" aria-label="View photo"><img class="att" alt="" loading="lazy" src="' + safeUrl(m.attachment) + '"></button>' : '<div><a target="_blank" rel="noopener" href="' + safeUrl(m.attachment) + '">📎 ' + esc(m.attachment_name || 'Attachment') + '</a></div>') : '';
          var who = m.staff ? (staff[m.sender_id] ? plainName(staff[m.sender_id]) : 'Support') + ' (support)' : plainName(u);
          return '<div class="msg' + (m.staff ? ' right' : '') + '">' + esc(m.body || '') + att + '<div class="meta">' + esc(who) + ' · ' + when(m.created_at) + (m.staff ? (m.read_at ? ' · seen' : ' · sent') : '') + '</div></div>';
        }).join('');
        var composer = j.closed
          ? '<div class="alert info">This conversation is closed. The user can no longer send messages here. <button class="btn sm" data-st="in_progress">Reopen</button></div>'
          : '<form class="stack" id="reply"><textarea class="input" id="reply-body" placeholder="Reply to ' + esc(plainName(u) || 'the user') + '… (Ctrl+Enter to send)" style="min-height:90px"></textarea>' +
            '<div id="reply-chip"></div><input type="file" id="reply-file" accept="image/jpeg,image/png,image/webp,application/pdf" hidden>' +
            '<div class="row between"><div class="row"><button type="button" class="btn" id="reply-attach">\uD83D\uDCCE Photo or file</button><span class="faint">Arrives in their Messages, as a push and by email.</span></div><div class="row">' +
            '<button type="button" class="btn" id="reply-resolve">Send &amp; resolve</button><button type="button" class="btn ghost-danger" id="reply-close">Send &amp; close</button><button class="btn primary">Send reply</button></div></div></form>';
        view('<div class="row" style="margin-bottom:12px"><a class="btn sm" href="#/support">← All requests</a></div><div class="grid ticket-grid">' +
          '<div class="card stack"><div class="row between"><div class="row">' + badge(k[0], k[1]) + (t.severity ? badge(t.severity + ' severity', t.severity === 'high' ? 'bad' : 'grey') : '') + '<h2>' + esc(t.subject) + '</h2></div><div class="row"><span id="live-dot" class="live-dot' + (liveOn ? ' on' : '') + '"></span>' + statusBadge(t.status) + '</div></div>' +
          '<div class="msgs thread" id="thread">' + (thread || '<div class="empty">No messages yet.</div>') + '</div>' +
          '<div class="typing-ind" id="typing-ind" hidden><span class="dots"><i></i><i></i><i></i></span>' + esc(u.first_name || 'They') + ' is typing\u2026</div>' + composer + '</div>' +
          '<div class="stack">' + section('Person', '<div class="row">' + avatar(u) + '<div>' + userLink(u) + '<div class="faint">' + label(u.role) + (u.is_suspended ? ' · suspended' : '') + '</div></div></div>' +
            kv([['Email', esc(u.email || '')], ['Phone', esc(u.phone || '')], ['Member since', day(u.created_at)]])) +
          section('Assigned to', '<div class="row between"><span>' + (t.assignee ? (t.assignee.id === me.id ? '<b>You</b>' : name(t.assignee)) : '<span class="faint">Nobody yet</span>') + '</span>' +
            (t.assignee && t.assignee.id === me.id ? '<button class="btn sm" id="t-unassign">Unassign</button>' : '<button class="btn sm primary" id="t-take">Take this chat</button>') + '</div>' +
            (t.meta && t.meta.assistantConversationId ? '<button class="btn sm" id="t-transcript">\u2728 View AI Assistant chat</button><div class="faint">The user started with the AI Assistant' + (t.meta.reason ? ': \u201c' + esc(t.meta.reason) + '\u201d' : '') + '</div>' : '')) +
          section('Status', '<div class="row">' + STATUS.map(function (s) { return '<button class="btn sm' + (t.status === s[0] ? ' primary' : '') + '" data-st="' + s[0] + '"' + (t.status === s[0] ? ' disabled' : '') + '>' + s[1] + '</button>'; }).join('') + '</div>' +
            '<div class="faint">Resolved keeps the chat open (a reply from the user re-opens the ticket). Closed locks the chat until you reopen it.</div>' +
            kv([['Category', esc(t.category)], ['Opened', when(t.created_at)], ['Closed', t.closed_at ? when(t.closed_at) : '']])) +
          (t.meta && Object.keys(t.meta).filter(function (m) { return ['source', 'assistantConversationId', 'reason'].indexOf(m) < 0; }).length ? section('Device', kv(Object.keys(t.meta).filter(function (m) { return ['source', 'assistantConversationId', 'reason'].indexOf(m) < 0; }).map(function (m) { return [m, esc(typeof t.meta[m] === 'object' ? JSON.stringify(t.meta[m]) : t.meta[m])]; }))) : '') +
          (t.kind === 'data_request' ? section('Data request', '<p class="faint">Export or erase their data from the account page.</p><a class="btn" href="#/users/' + esc(u.id) + '">Open account</a>') : '') +
          ((j.otherTickets || []).length ? section('Their other requests', table(['Subject', 'Status'], j.otherTickets, function (o) { return '<tr class="click" data-go="#/support/' + esc(o.id) + '"><td>' + esc(o.subject) + '<div class="faint">' + ago(o.created_at) + '</div></td><td>' + statusBadge(o.status) + '</td></tr>'; })) : '') +
          notesBlock('ticket', t.id, j.notes) + '</div></div>');
        userId = u.id; paintTyping();
        var th = $('#thread'); if (th) th.scrollTop = th.scrollHeight;
        var rb = $('#reply-body'); if (rb) { rb.value = draft; if (first) rb.focus(); }
        bindGo(); bindNotes(); showChip();
        on('t-take', function () { act(api('/admin/tickets/' + id, { method: 'PATCH', body: { assignedTo: me.id } }), 'Assigned to you'); });
        on('t-unassign', function () { act(api('/admin/tickets/' + id, { method: 'PATCH', body: { assignedTo: null } }), 'Unassigned'); });
        on('t-transcript', function () { showAssistantChat(t.meta.assistantConversationId); });
        $$('[data-photo]').forEach(function (b) { b.onclick = function () { lightbox(b.dataset.photo, plainName(u)); }; });
        var fi = $('#reply-file'); if (fi) {
          on('reply-attach', function () { fi.click(); });
          fi.onchange = function () {
            var f = fi.files && fi.files[0]; fi.value = ''; if (!f) return;
            if (f.size > 25 * 1024 * 1024) { toast('That file is larger than 25 MB', true); return; }
            if (!/^(image\/(jpeg|png|webp)|application\/pdf)$/.test(f.type)) { toast('Send a JPG, PNG, WebP or PDF', true); return; }
            pending = f; showChip();
          };
          // Paste a screenshot straight into the reply box.
          rb.onpaste = function (e) { var it = [].slice.call((e.clipboardData || {}).items || []).filter(function (x) { return /^image\//.test(x.type); })[0]; if (it) { var f = it.getAsFile(); if (f) { pending = new File([f], 'screenshot-' + Date.now() + '.png', { type: f.type }); showChip(); e.preventDefault(); } } };
        }
        bind('[data-st]', function (st) {
          var go = function () { act(api('/admin/tickets/' + id, { method: 'PATCH', body: { status: st } }), st === 'closed' ? 'Closed: the user can no longer reply' : 'Status updated'); };
          if (st === 'closed') form({ title: 'Close this conversation?', body: 'The user’s chat is locked straight away and they can’t send more messages on this request.', confirm: 'Close', danger: true }).then(function (v) { if (v) go(); });
          else go();
        });
        var send = function (status) {
          var body = ($('#reply-body').value || '').trim(); if (!body && !pending) { toast('Write a reply or attach a photo', true); return; }
          pingTyping(false);
          $$('#reply button').forEach(function (b) { b.disabled = true; });
          var file = pending;
          (file ? uploadFile('chat-files', file).then(function (up) { return { path: up.path, name: up.name || file.name, type: up.mime || file.type, size: up.size || file.size }; }) : Promise.resolve(undefined))
            .then(function (attachment) { return post('/admin/tickets/' + id + '/messages', { body: body, status: status, attachment: attachment }); })
            .then(function () { pending = null; showChip(); }).then(function () { draft = ''; $('#reply-body').value = ''; toast(status === 'closed' ? 'Sent and closed' : status === 'resolved' ? 'Sent and resolved' : 'Reply sent'); last = null; return load(); })
            .catch(function (e) { toast(e.message, true); $$('#reply button').forEach(function (b) { b.disabled = false; }); });
        };
        var f = $('#reply'); if (f) {
          f.onsubmit = function (e) { e.preventDefault(); send(); };
          rb.onkeydown = function (e) { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } };
          rb.oninput = function () { pingTyping(!!rb.value.trim()); };
          on('reply-resolve', function () { send('resolved'); });
          on('reply-close', function () { form({ title: 'Send and close?', body: 'The user’s chat locks right after your reply.', confirm: 'Send & close', danger: true }).then(function (v) { if (v) send('closed'); }); });
        }
      });
    }
    load(true).catch(fail);
    // New messages from the user show up without a reload.
    var soon = null;
    var refresh = function () { clearTimeout(soon); soon = setTimeout(function () { if (!$('#modal-root').innerHTML) load().catch(function () {}); }, 120); };
    pageStream = liveStream({ ticketId: id }, function (type, e) {
      if (type === 'message') { if (e.op === 'insert') { userTyping = false; paintTyping(); } refresh(); }
      else if (type === 'typing' && e.userId === userId) {
        userTyping = !!e.on; paintTyping();
        clearTimeout(typingOff); if (userTyping) typingOff = setTimeout(function () { userTyping = false; paintTyping(); }, 7000);
      }
    }, function (on) { liveOn = on; paintTyping(); if (on) refresh(); });
    pageTimer = setInterval(function () { if (document.visibilityState === 'visible' && !$('#modal-root').innerHTML) load().catch(function () {}); }, liveOn ? 60000 : 30000);
  }

  // ═════════ Scam alerts ═════════
  // Warnings raised in chats by services/scamGuard.ts. The warned person sees them in the chat; the suspect never does.
  var SCAM_CAT = { off_platform_payment: 'Payment outside RentCreeb', advance_fee: 'Money before inspection', credential_phishing: 'Asked for OTP / PIN / password', fake_listing: 'Fake listing story',
    impersonation: 'Pretends to be RentCreeb', off_platform_contact: 'Moving off RentCreeb', pressure: 'Pressure to pay', other: 'Other' };
  var SCAM_STATUS = { open: ['New', 'warn'], reported: ['Reported by user', 'bad'], dismissed: ['User said it’s fine', 'grey'], confirmed: ['Confirmed scam', 'bad'], cleared: ['False alarm', 'ok'] };
  PAGES.scam = function (r) {
    var page = Number(r.q.page || 1); var tab = r.q.tab || 'todo';
    shell('scam', 'Scam alerts', 'Chats where the AI spotted a likely scam. The person at risk was warned in the chat.');
    api('/admin/scam-alerts' + qs({ tab: tab, page: page, limit: PAGE })).then(function (j) {
      if (j.missing) return view('<div class="err">Run migration 024_scam_alerts.sql in Supabase to turn on scam alerts.</div>');
      var c = j.counts || {};
      view(tabs([['todo', 'To review', String((c.open || 0) + (c.reported || 0))], ['reported', 'Reported by user', String(c.reported || 0)], ['confirmed', 'Confirmed'], ['cleared', 'False alarms'], ['dismissed', 'User said fine'], ['all', 'All']], tab, function (t) { return '/scam' + qs({ tab: t }); }) +
        '<div class="card">' + table(['When', 'Risk', 'Suspect', 'Warned', 'What was said', 'Status', ''], j.alerts, function (a) {
          var st = SCAM_STATUS[a.status] || [a.status, ''];
          var sus = a.suspect ? userLink(a.suspect) + '<div class="chips">' + (a.suspect.is_suspended ? badge('Suspended', 'bad') : '') + (a.suspectAlertCount > 1 ? badge(a.suspectAlertCount + ' alerts', 'bad') : '') + '</div>' : '—';
          return '<tr><td class="num">' + when(a.created_at) + '</td><td>' + badge(a.risk === 'high' ? 'High' : 'Medium', a.risk === 'high' ? 'bad' : 'warn') + '<div class="faint">' + esc(SCAM_CAT[a.category] || label(a.category)) + '</div><div class="faint">' + (a.source === 'ai' ? 'AI' : 'Rules') + '</div></td>' +
            '<td>' + sus + '</td><td>' + userLink(a.recipient) + '</td>' +
            '<td style="max-width:360px"><div style="white-space:pre-wrap">' + esc((a.excerpt || '').slice(0, 300)) + '</div><div class="faint" style="margin-top:6px">Warning shown: ' + esc(a.reason) + '</div>' +
            ((a.signals || []).length ? '<div class="chips" style="margin-top:6px">' + a.signals.map(function (x) { return badge(x, 'grey'); }).join('') + '</div>' : '') +
            (a.admin_note ? '<div class="faint" style="margin-top:6px;white-space:pre-wrap">' + esc(a.admin_note) + '</div>' : '') + '</td>' +
            '<td>' + badge(st[0], st[1]) + '</td>' +
            '<td><div class="row" style="justify-content:flex-end;flex-wrap:wrap;gap:6px"><button class="btn sm" data-conv="' + esc(a.conversation_id) + '">Read chat</button>' +
            (a.status !== 'confirmed' ? '<button class="btn sm danger" data-sconfirm="' + esc(a.id) + '">Confirm scam</button>' : '') +
            (a.status !== 'cleared' ? '<button class="btn sm" data-sclear="' + esc(a.id) + '">False alarm</button>' : '') + '</div></td></tr>';
        }, tab === 'todo' ? 'Nothing to review. 🎉' : 'No alerts here.') + '</div>' + pager(page, j.total, r.raw));
      bind('[data-conv]', function (id) { openConversation(id); });
      bind('[data-sconfirm]', function (id) {
        var a = j.alerts.filter(function (x) { return x.id === id; })[0];
        form({ title: 'Confirm this was a scam?', body: 'The warned person is told it was confirmed. To stop the suspect, suspend them from their user page.', confirm: 'Confirm scam', danger: true,
          fields: [{ name: 'note', label: 'Note (kept with the alert)', type: 'textarea' }, { name: 'tellRecipient', label: 'Notify the person who was warned', type: 'checkbox', value: true }] }).then(function (v) {
          if (!v) return;
          act(api('/admin/scam-alerts/' + id, { method: 'PATCH', body: { status: 'confirmed', note: v.note, tellRecipient: !!v.tellRecipient } }), 'Marked as a scam').then(function () {
            if (a && a.suspect && !a.suspect.is_suspended) form({ title: 'Suspend ' + plainName(a.suspect) + '?', body: 'Open their user page to suspend them (this also blocks sign-in).', confirm: 'Open user page' }).then(function (go) { if (go) location.hash = '#/users/' + a.suspect.id; });
          });
        });
      });
      bind('[data-sclear]', function (id) {
        form({ title: 'Mark as a false alarm?', body: 'The warning disappears from the chat.', confirm: 'False alarm', fields: [{ name: 'note', label: 'Note (optional)', type: 'textarea' }] }).then(function (v) {
          if (v) act(api('/admin/scam-alerts/' + id, { method: 'PATCH', body: { status: 'cleared', note: v.note } }), 'Marked as a false alarm');
        });
      });
    }).catch(fail);
  };

  // ═════════ Feedback ═════════
  PAGES.feedback = function (r) {
    var page = Number(r.q.page || 1); var rating = r.q.rating || '';
    shell('feedback', 'App feedback', 'What people say in “Rate RentCreeb”.');
    api('/admin/feedback' + qs({ rating: rating, page: page, limit: PAGE })).then(function (j) {
      var s = j.summary; var max = Math.max.apply(null, s.distribution.concat([1]));
      var dist = [5, 4, 3, 2, 1].map(function (n) { var c = s.distribution[n - 1]; return '<a class="bar-row" style="text-decoration:none;color:inherit" href="#/feedback?rating=' + n + '"><span>' + n + ' ★</span><div class="bar-track"><div class="bar-fill" style="width:' + Math.round(c / max * 100) + '%"></div></div><span class="num">' + c + '</span></a>'; }).join('');
      view('<div class="grid cols-2">' + section('Summary', '<div class="stat"><span class="n">' + (s.count ? s.average.toFixed(2) + ' ★' : '—') + '</span><span class="l">' + s.count + ' ratings</span></div>' + dist) + '</div>' +
        tabs([['', 'All'], ['5', '5 ★'], ['4', '4 ★'], ['3', '3 ★'], ['2', '2 ★'], ['1', '1 ★']], rating, function (t) { return '/feedback' + qs({ rating: t }); }) +
        '<div class="card">' + table(['When', 'Who', 'Rating', 'Tags', 'Comment', 'App'], j.feedback, function (f) {
          return '<tr><td class="num">' + when(f.created_at) + '</td><td>' + userLink(f.user) + '</td><td>' + '★'.repeat(f.rating) + '</td><td><div class="chips">' + (f.tags || []).map(function (t) { return badge(t, 'grey'); }).join('') + '</div></td><td>' + esc(f.comment || '') + '</td><td class="faint">' + esc([f.platform, f.app_version].filter(Boolean).join(' ')) + '</td></tr>';
        }, 'No feedback yet.') + '</div>' + pager(page, j.total, r.raw));
    }).catch(fail);
  };

  // ═════════ Waitlist ═════════
  // Website "Join the waitlist" sign-ups (mailing contacts tagged "waitlist"). API: src/routes/admin/waitlist.ts.
  var WL_STATUS = [['pending', 'Pending'], ['contacted', 'Contacted'], ['invited', 'Invited'], ['joined', 'Joined the app'], ['declined', 'Not interested']];
  var WL_TONE = { pending: 'warn', contacted: '', invited: '', joined: 'ok', declined: 'grey' };
  function wlLabel(s) { var f = WL_STATUS.filter(function (x) { return x[0] === s; })[0]; return f ? f[1] : s; }
  // Group by: [param, label]. Clicking a group filters the list to it (the same param name is the filter).
  var WL_GROUPS = [['month', 'Month'], ['week', 'Week'], ['day', 'Day'], ['state', 'State'], ['lga', 'LGA'], ['city', 'City'], ['iAm', 'I am'], ['interest', 'Interested in'], ['status', 'Status'], ['source', 'Source']];
  var WL_FILTERS = ['month', 'week', 'day', 'state', 'lga', 'city', 'iAm', 'interest', 'source'];
  function wlGroupName(by) { var g = WL_GROUPS.filter(function (x) { return x[0] === by; })[0]; return g ? g[1] : by; }
  function wlKeyLabel(by, key, lbl) {
    if (key === '-' || key === '') return 'Not given';
    if (by === 'month') return new Date(key + '-01T12:00:00').toLocaleDateString('en-NG', { month: 'long', year: 'numeric' });
    if (by === 'week') return 'Week of ' + new Date(key + 'T12:00:00').toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });
    if (by === 'day') return new Date(key + 'T12:00:00').toLocaleDateString('en-NG', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    if (by === 'status') return wlLabel(key);
    return lbl || key;
  }
  PAGES.waitlist = function (r) {
    var page = Number(r.q.page || 1);
    var f = { q: r.q.q, status: r.q.status, from: r.q.from, to: r.q.to, group: r.q.group, then: r.q.then };
    WL_FILTERS.forEach(function (k) { if (r.q[k]) f[k] = r.q[k]; });
    var hashWith = function (o) { return '/waitlist' + qs(Object.assign({}, f, o)); };
    var filtering = function () { return Object.keys(f).some(function (k) { return f[k] && k !== 'group' && k !== 'then'; }); };
    shell('waitlist', 'Waitlist', 'People who joined the waitlist on rentcreeb.com. New sign-ups get the “Waitlist welcome” email straight away (Mailing → Automations) and move to “Contacted” once it is sent.',
      isManager() ? '' : '<button class="btn sm" id="wl-export">Export CSV</button><a class="btn sm primary" href="#/mail-campaigns/new?for=waitlist">Email the waitlist</a>');
    api('/admin/waitlist' + qs(Object.assign({ page: page, limit: PAGE }, f))).then(function (j) {
      var s = j.summary; var items = j.items; var groups = j.groups;
      var stat = function (n, l, h) { var tag = h ? 'a' : 'div'; return '<' + tag + (h ? ' href="#' + h + '"' : '') + ' class="card stat"><span class="n">' + num(n) + '</span><span class="l">' + esc(l) + '</span></' + tag + '>'; };
      var opt = function (list, cur, none) { return '<option value="">' + esc(none) + '</option>' + list.map(function (x) { return '<option value="' + esc(x[0]) + '"' + (x[0] === cur ? ' selected' : '') + '>' + esc(x[1]) + '</option>'; }).join(''); };
      // Drill-down filters currently applied, each removable.
      var active = WL_FILTERS.filter(function (k) { return f[k]; }).map(function (k) {
        var o = {}; o[k] = undefined; o.page = undefined;
        return '<a class="badge grey" href="#' + hashWith(o) + '" title="Remove this filter">' + esc(wlGroupName(k) + ': ' + wlKeyLabel(k, f[k], f[k])) + ' ✕</a>';
      });
      var groupHtml = '';
      if (groups) {
        var max = Math.max.apply(null, groups.map(function (g) { return g.count; }).concat([1]));
        var sum = groups.reduce(function (t, g) { return t + g.count; }, 0);
        var row = function (g, by, o, sub) {
          var pct = j.total ? Math.round((g.count / j.total) * 100) : 0;
          return '<tr class="click" data-wlg="' + esc(JSON.stringify(o)) + '"><td' + (sub ? ' style="padding-left:28px"' : '') + '>' + (sub ? '<span class="faint">↳ </span>' + esc(wlKeyLabel(by, g.key, g.label)) : '<b>' + esc(wlKeyLabel(by, g.key, g.label)) + '</b>') + '</td>' +
            '<td class="num"><b>' + num(g.count) + '</b> <span class="faint">' + pct + '%</span></td>' +
            '<td style="min-width:120px"><div class="bar-track"><div class="bar-fill" style="background:var(--primary);width:' + Math.max(2, Math.round((g.count / max) * 100)) + '%"></div></div></td>' +
            '<td class="num">' + num(g.contacted) + '</td><td class="num">' + num(g.joined) + '</td><td class="faint">' + day(g.latest) + '</td></tr>';
        };
        var setDim = function (o, by, key) { if (by === 'status') o.status = key; else o[by] = key; };
        var rows = [];
        groups.forEach(function (g) {
          // Drilling into a group: switch to the "then by" grouping if there is one, otherwise just list those people.
          var o = { page: null, then: null, group: f.then && f.then !== f.group ? f.then : null }; // null, not undefined: it must survive JSON in data-wlg
          setDim(o, f.group, g.key);
          rows.push(row(g, f.group, o, false));
          (g.sub || []).forEach(function (x) {
            var o2 = Object.assign({}, o, { group: null });
            setDim(o2, f.then, x.key);
            rows.push(row(x, f.then, o2, true));
          });
        });
        var title = 'By ' + wlGroupName(f.group).toLowerCase() + (f.then && f.then !== f.group ? ', then ' + wlGroupName(f.then).toLowerCase() : '');
        groupHtml = '<div class="card" style="margin-bottom:16px"><div class="row between" style="margin-bottom:8px;flex-wrap:wrap;gap:6px"><h3>' + esc(title) + '</h3>' +
          '<span class="faint">' + num(groups.length) + ' group' + (groups.length === 1 ? '' : 's') + (f.group === 'interest' && sum !== j.total ? ' · people can pick more than one interest' : '') + ' · click a row to see those people</span></div>' +
          (rows.length ? '<div class="table-wrap"><table><thead><tr><th>' + esc(wlGroupName(f.group)) + '</th><th>People</th><th></th><th>Contacted</th><th>Joined the app</th><th>Latest</th></tr></thead><tbody>' + rows.join('') + '</tbody></table></div>' : '<div class="empty">Nobody matches.</div>') + '</div>';
      }
      view('<div class="grid cols-4" style="margin-bottom:16px">' + stat(s.total, 'On the waitlist') + stat(s.thisMonth, 'Joined this month') + stat(s.lastWeek, 'Joined in the last 7 days') +
        stat(s.byStatus.pending || 0, 'Not contacted yet', '/waitlist?status=pending') + stat(s.byStatus.joined || 0, 'Joined the app', '/waitlist?status=joined') + '</div>' +
        tabs([['', 'All', String(s.total)]].concat(WL_STATUS.map(function (x) { return [x[0], x[1], String(s.byStatus[x[0]] || 0)]; })), f.status || '', function (t) { return hashWith({ status: t, page: undefined }); }) +
        '<form class="row" id="wlf" style="margin:12px 0;flex-wrap:wrap;gap:8px"><input class="input" name="q" placeholder="Search name, email or phone" value="' + esc(f.q || '') + '">' +
        '<input class="input" type="date" name="from" value="' + esc(f.from || '') + '" aria-label="Joined from" title="Joined from"><input class="input" type="date" name="to" value="' + esc(f.to || '') + '" aria-label="Joined to" title="Joined to">' +
        '<select class="input" name="group" aria-label="Group by">' + opt(WL_GROUPS, f.group, 'No grouping') + '</select>' +
        '<select class="input" name="then" aria-label="Then group by"' + (f.group ? '' : ' hidden') + '>' + opt(WL_GROUPS, f.then, 'Then by… (optional)') + '</select>' +
        '<button class="btn primary">Apply</button>' + (filtering() || f.group ? '<a class="btn" href="#/waitlist">Clear</a>' : '') + '</form>' +
        (active.length ? '<div class="chips" style="margin-bottom:12px;align-items:center"><span class="faint">Showing only:</span>' + active.join('') + '</div>' : '') +
        groupHtml +
        '<div class="card">' + (groups ? '<h3 style="margin-bottom:8px">People (' + num(j.total) + ')</h3>' : '') + table(['Joined', 'Person', 'I am', 'Interested in', 'Location', 'Status', ''], items, function (x, i) {
          return '<tr class="click" data-wl="' + i + '"><td class="num">' + when(x.createdAt) + '</td><td><b>' + esc(x.name || '—') + '</b><div class="faint">' + esc(x.email) + (x.phone ? ' · ' + esc(x.phone) : '') + '</div></td>' +
            '<td>' + esc(x.iAm || '—') + '</td><td><div class="chips">' + x.interest.map(function (t) { return badge(t, 'grey'); }).join('') + '</div></td>' +
            '<td class="faint">' + esc([x.city, x.lga, x.state].filter(Boolean).join(', ') || '—') + '</td><td>' + badge(wlLabel(x.status), WL_TONE[x.status]) + (x.notes ? ' <span class="faint" title="Has notes">✎</span>' : '') +
            (x.contactedAt ? '<div class="faint" style="font-size:12px" title="Contacted">' + esc(day(x.contactedAt)) + '</div>' : '') + '</td>' +
            '<td><button class="btn sm" data-wl="' + i + '">Open</button></td></tr>';
        }, filtering() ? 'Nobody matches.' : 'Nobody has joined the waitlist yet.') + '</div>' + pager(page, j.total, r.raw));
      var fm = $('#wlf');
      fm.group.onchange = function () { fm.then.hidden = !fm.group.value; if (!fm.group.value) fm.then.value = ''; };
      fm.onsubmit = function (e) {
        e.preventDefault(); var t = e.target;
        location.hash = '#' + hashWith({ q: t.q.value.trim(), from: t.from.value, to: t.to.value, group: t.group.value, then: t.group.value && t.then.value !== t.group.value ? t.then.value : '', page: undefined });
      };
      bind('[data-wl]', function (i) { waitlistEntry(items[Number(i)]); });
      bind('[data-wlg]', function (o) { location.hash = '#' + hashWith(JSON.parse(o)); });
    }).catch(fail);
    on('wl-export', function () { download('/admin/waitlist.csv' + qs(f), f.group ? 'rentcreeb-waitlist-by-' + f.group + '.csv' : 'rentcreeb-waitlist.csv'); });
  };
  function waitlistEntry(x) {
    var rowOf = function (k, v) { return v ? '<div class="row between" style="gap:12px;padding:6px 0;border-bottom:1px solid var(--line, #e5e7eb)"><span class="faint">' + esc(k) + '</span><span style="text-align:right">' + v + '</span></div>' : ''; };
    var info = '<div style="margin:8px 0 4px">' + rowOf('Email', '<a href="mailto:' + esc(x.email) + '">' + esc(x.email) + '</a>') + rowOf('Phone', x.phone ? '<a href="tel:' + esc(x.phone) + '">' + esc(x.phone) + '</a>' : '') +
      rowOf('I am', esc(x.iAm)) + rowOf('Interested in', esc(x.interest.join(', '))) + rowOf('Location', esc([x.city, x.lga, x.state].filter(Boolean).join(', '))) +
      rowOf('Joined', when(x.createdAt)) + rowOf('Source', esc(x.source)) + rowOf('Mailing', x.mailStatus ? '<a href="#/mail-contacts/' + esc(x.id) + '">' + label(x.mailStatus) + '</a>' : '') +
      (x.message ? '<div style="padding:8px 0"><div class="faint">Message</div><div style="white-space:pre-wrap">' + esc(x.message) + '</div></div>' : '') + '</div>';
    form({ title: x.name || x.email, wide: true, html: info, confirm: 'Save',
      fields: [{ name: 'status', label: 'Status', type: 'select', options: WL_STATUS, value: x.status }, { name: 'notes', label: 'Internal notes', type: 'textarea', value: x.notes, placeholder: 'e.g. Called on Monday, wants a 2-bed in Lekki' }] }).then(function (v) {
      if (!v) return;
      act(api('/admin/waitlist/' + encodeURIComponent(x.id), { method: 'PATCH', body: { status: v.status, notes: v.notes || '' } }), 'Saved');
    });
    var foot = $('.modal .sticky-actions');
    if (foot) {
      var rm = document.createElement('button'); rm.type = 'button'; rm.className = 'btn danger'; rm.textContent = 'Remove from waitlist'; rm.style.marginRight = 'auto';
      rm.onclick = function () {
        $('#m-cancel').click(); // closes the entry dialog properly before the confirmation opens
        form({ title: 'Remove ' + (x.name || x.email) + ' from the waitlist?', body: 'They stay on the mailing list. This does not email them.', confirm: 'Remove', danger: true }).then(function (ok) {
          if (ok) act(api('/admin/waitlist/' + encodeURIComponent(x.id), { method: 'DELETE' }), 'Removed from the waitlist');
        });
      };
      foot.insertBefore(rm, foot.firstChild);
    }
  }

  // ═════════ Users ═════════
  var ROLES = [['tenant', 'Tenant'], ['landlord', 'Landlord'], ['estate_manager', 'Estate manager'], ['agent', 'Agent'], ['artisan', 'Artisan'], ['developer', 'Developer'], ['investor', 'Investor'], ['admin_manager', 'Admin manager'], ['admin', 'Admin']];
  PAGES.users = function (r) {
    if (r.path[1]) return userDetail(r.path[1]);
    var page = Number(r.q.page || 1);
    var f = { q: r.q.q, role: r.q.role, status: r.q.status, sort: r.q.sort };
    shell('users', 'Users', 'Search accounts, check activity, verify, message or suspend.', isManager() ? '' : '<button class="btn sm" id="u-export">Export CSV</button>');
    var filters = '<form class="row" id="ufilter" style="margin-bottom:14px"><input class="input" name="q" placeholder="Name, email, phone or ID" value="' + esc(r.q.q || '') + '">' +
      '<select class="input" name="role"><option value="">All roles</option>' + ROLES.map(function (x) { return '<option' + (r.q.role === x[0] ? ' selected' : '') + ' value="' + x[0] + '">' + x[1] + '</option>'; }).join('') + '</select>' +
      '<select class="input" name="status"><option value="">Any status</option>' + [['verified', 'NIN verified'], ['phone_only', 'Phone verified only'], ['unverified', 'Not NIN verified'], ['active', 'Not suspended'], ['suspended', 'Suspended'], ['deleted', 'Deleted']].map(function (x) { return '<option' + (r.q.status === x[0] ? ' selected' : '') + ' value="' + x[0] + '">' + x[1] + '</option>'; }).join('') + '</select>' +
      '<select class="input" name="sort">' + [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['name', 'By name']].map(function (x) { return '<option' + (r.q.sort === x[0] ? ' selected' : '') + ' value="' + x[0] + '">' + x[1] + '</option>'; }).join('') + '</select>' +
      '<button class="btn primary">Filter</button></form>';
    api('/admin/users' + qs(Object.assign({ page: page, limit: PAGE }, f))).then(function (j) {
      view(filters + '<div class="card">' + table(['Name', 'Role', 'Contact', 'Status', 'Joined'], j.users, function (u) {
        return '<tr class="click" data-go="#/users/' + esc(u.id) + '"><td><div class="row">' + avatar(u) + '<b>' + name(u) + '</b></div></td><td>' + label(u.role) + '</td><td>' + esc(u.email || '') + '<div class="faint">' + esc(u.phone || '') + '</div></td>' +
          '<td><div class="chips">' + (u.deleted_at ? badge('Deleted', 'grey') : u.is_suspended ? badge('Suspended', 'bad') : '') + (u.nin_verified ? badge('NIN verified', 'ok') : u.phone_verified ? badge('Phone only', 'warn') : badge('Unverified', 'grey')) + '</div></td><td class="num">' + when(u.created_at) + '</td></tr>';
      }, 'No users match.') + '</div>' + pager(page, j.total, r.raw));
      $('#ufilter').onsubmit = function (e) { e.preventDefault(); var x = e.target; location.hash = '#/users' + qs({ q: x.q.value.trim(), role: x.role.value, status: x.status.value, sort: x.sort.value }); };
      bindGo();
    }).catch(fail);
    on('u-export', function () { download('/admin/users/export' + qs(f), 'rentcreeb-users.csv'); });
  };

  function userDetail(id) {
    shell('users', 'User', '', '<a class="btn sm" href="#/users">← All users</a>');
    api('/admin/users/' + encodeURIComponent(id)).then(function (j) {
      var u = j.user, a = j.artisan, au = j.auth || {}, self = u.id === me.id, closed = !!u.deleted_at, full = !isManager(), staff = isAdminRole(u.role);
      shell('users', plainName(u) || 'User', label(u.role).replace(/&amp;/g, '&') + ' · joined ' + when(u.created_at), '<a class="btn sm" href="#/users">← All users</a>');
      var delItem = full && !self && u.role !== 'admin' ? '<button data-ua="delete" class="danger-text">Delete permanently</button>' : '';
      var menuItems = closed ? delItem : [
        full || !staff || self ? '<button data-ua="edit">Edit profile</button>' : '', self || !full ? '' : '<button data-ua="role">Change role</button>', '<button data-ua="message">Send a message</button>', u.email ? '<button data-ua="reset">Send password reset email</button>' : '',
        '<hr>', u.nin_verified ? '<button data-ua="revoke" class="danger-text">Revoke NIN verification</button>' : '<button data-ua="verify">Mark NIN verified</button>', !u.nin_verified ? '<button data-ua="attempts">Reset verification attempts</button>' : '',
        u.phone ? (u.phone_verified ? '<button data-ua="phoneoff">Mark phone unverified</button>' : '<button data-ua="phoneon">Mark phone verified</button>') : '',
        full ? '<hr>' : '', full ? '<button data-ua="credit">Credit wallet</button>' : '', full ? '<button data-ua="debit">Debit wallet</button>' : '', full && ['agent', 'landlord', 'estate_manager'].indexOf(u.role) >= 0 ? '<button data-ua="grant">Give a subscription plan</button>' : '',
        '<hr>', self || (!full && staff) ? '' : u.is_suspended ? '<button data-ua="unsuspend">Lift suspension</button>' : '<button data-ua="suspend" class="danger-text">Suspend account</button>', self || !full ? '' : '<button data-ua="close" class="danger-text">Close account (anonymise)</button>', delItem,
      ].join('');
      var banner = closed ? '<div class="alert grey" style="background:var(--bg)">This account was closed on ' + when(u.deleted_at) + '.</div>' : u.is_suspended ? '<div class="alert bad">Suspended' + (u.suspended_at ? ' ' + when(u.suspended_at) : '') + (u.suspended_reason ? ': ' + esc(u.suspended_reason) : '') + '</div>' : '';
      var w = j.wallet;
      var S = {
        account: section('Account', kv([['Email', esc(u.email || '') + (au.email ? (au.emailConfirmed ? ' ' + badge('confirmed', 'ok') : ' ' + badge('unconfirmed', 'warn')) : '')], ['Phone', esc(u.phone || '')], ['Username', esc(u.username || '')],
          ['Sign-in', esc((au.providers || []).join(', '))], ['Last sign-in', au.lastSignInAt ? when(au.lastSignInAt) + ' <span class="faint">' + ago(au.lastSignInAt) + '</span>' : ''], ['Last seen', j.presence && j.presence.lastSeen ? ago(j.presence.lastSeen) : ''],
          ['Push notifications', j.pushEnabled ? 'On' : 'Off'], ['Gender', label(u.gender || '')], ['Date of birth', u.date_of_birth ? day(u.date_of_birth) : ''], ['Location', esc(u.location || '')], ['Agency', esc(u.agency_name || '')], ['Licence no.', esc(u.license_number || '')],
          ['Rating', u.rating_count ? Number(u.rating_avg).toFixed(1) + ' ★ from ' + u.rating_count : ''], ['Reports filed', esc(j.reportsFiled)], ['User ID', '<span class="faint">' + esc(u.id) + '</span>']])),
        wallet: section('Wallet', '<div class="stat"><span class="n">' + naira(w ? w.available_kobo : 0) + '</span><span class="l">Available balance</span></div>' +
          (j.bankAccount ? '<div class="faint">Payout account: ' + esc(j.bankAccount.bank_name || '') + ' · ' + esc(j.bankAccount.account_number) + ' · ' + esc(j.bankAccount.account_name) + '</div>' : '<div class="faint">No payout account</div>') +
          table(['When', 'Type', 'Amount', 'Description'], j.walletTransactions.slice(0, 8), function (t) { return '<tr><td class="num">' + when(t.created_at) + '</td><td>' + label(t.kind) + '</td><td class="num" style="color:var(' + (t.direction === 'credit' ? '--success' : '--danger') + ')">' + (t.direction === 'credit' ? '+' : '−') + naira(t.amount_kobo) + '</td><td class="faint">' + esc(t.description || '') + '</td></tr>'; }, 'No wallet activity')),
        identity: section('Identity verification', '<div class="row">' + (u.nin_verified ? badge('Verified', 'ok') : badge('Not verified', 'warn')) + '<span class="faint">Attempts used: ' + j.attempts.used + ' of ' + j.attempts.max + '</span></div>' +
            (j.identityPhotos ? (function (ph) {
              var tile = function (url, label) {
                return '<figure style="margin:0;text-align:center">' + (url
                  ? '<a href="' + esc(url) + '" target="_blank" rel="noopener"><img src="' + esc(url) + '" alt="' + esc(label) + '" style="width:132px;height:160px;object-fit:cover;border-radius:12px;border:1px solid #E4E8F5;background:#F5F7FF"></a>'
                  : '<div style="width:132px;height:160px;border-radius:12px;border:1px dashed #CBD2EA;display:flex;align-items:center;justify-content:center;color:#A0A4C1;font-size:12px">Not kept</div>') +
                  '<figcaption class="faint" style="margin-top:6px">' + esc(label) + '</figcaption></figure>';
              };
              return '<div class="row" style="gap:16px;align-items:flex-start;margin:12px 0">' + tile(ph.selfieUrl, 'Selfie') + tile(ph.ninPhotoUrl, 'NIN record photo') +
                '<div class="faint" style="max-width:260px">From the ' + (ph.status === 'success' ? 'verified' : esc(ph.status)) + ' check of ' + when(ph.at) + '. <a href="#/verifications/' + esc(ph.verificationId) + '">Open the check</a>. Links expire after 10 minutes; reload to refresh.</div></div>';
            })(j.identityPhotos) : '') +
            table(['Status', 'Reason', 'Score', 'When'], j.verifications, function (v) { return '<tr class="click" data-go="#/verifications/' + esc(v.id) + '"><td>' + statusBadge(v.status) + '</td><td>' + reasonBadge(v) + (v.hasSelfie || v.hasDocument ? ' 📎' : '') + '</td><td class="num">' + (v.confidence != null ? Math.round(v.confidence) + '%' : '—') + '</td><td class="num">' + when(v.created_at) + '</td></tr>'; }, 'No ID checks yet')),
        artisan: (a ? section('Artisan profile', kv([['Status', statusBadge(a.review_status)], ['Skill', esc(a.skill_category || '')], ['Other skills', esc((a.additional_skills || []).join(', '))], ['Areas', esc((a.service_areas || []).join(', '))], a.review_note ? ['Last note', esc(a.review_note)] : null]) + '<a class="btn sm" href="#/artisans?tab=' + esc(a.review_status) + '">Open in Artisans →</a>') : ''),
        listings: section('Listings (' + j.properties.length + ')', table(['Title', 'Status', 'Price'], j.properties, function (p) { return '<tr class="click" data-go="#/listings/' + esc(p.id) + '"><td>' + esc(p.title) + '<div class="faint">' + esc(p.area || '') + '</div></td><td>' + statusBadge(p.status) + '</td><td class="num">' + naira(p.price_kobo) + '</td></tr>'; }, 'None')),
        bookings: section('Bookings (' + j.bookings.length + ')', table(['Property', 'As', 'Status', 'Date'], j.bookings, function (b) { return '<tr class="click" data-go="#/bookings/' + esc(b.id) + '"><td>' + esc(b.properties && b.properties.title || '—') + '</td><td>' + (b.tenant_id === u.id ? 'tenant' : 'host') + '</td><td>' + statusBadge(b.status) + '</td><td class="num">' + when(b.scheduled_at) + '</td></tr>'; }, 'None')),
        payments: section('Payments (' + j.payments.length + ')', table(['Purpose', 'Amount', 'Status', 'When'], j.payments, function (p) { return '<tr class="click" data-pay="' + esc(p.id) + '"><td>' + label(p.purpose) + '</td><td class="num">' + naira(p.amount_kobo) + '</td><td>' + statusBadge(p.status) + '</td><td class="num">' + when(p.paid_at || p.created_at) + '</td></tr>'; }, 'None')),
        withdrawals: section('Withdrawals', table(['Amount', 'Status', 'When'], j.withdrawals, function (x) { return '<tr><td class="num">' + naira(x.amount_kobo) + '</td><td>' + statusBadge(x.status) + '</td><td class="num">' + when(x.created_at) + '</td></tr>'; }, 'None')),
        subs: (j.subscriptions.length ? section('Subscriptions', table(['Plan', 'Status', 'Expires'], j.subscriptions, function (s) { return '<tr><td>' + esc(s.subscription_plans && s.subscription_plans.name || '') + '</td><td>' + statusBadge(s.status) + '</td><td class="num">' + day(s.expires_at) + '</td></tr>'; })) : ''),
        tenancies: (j.tenancies.length ? section('Tenancies', table(['Property', 'As', 'Status', 'Rent'], j.tenancies, function (t) { return '<tr class="click" data-go="#/tenancies/' + esc(t.id) + '"><td>' + esc(t.properties && t.properties.title || '') + '</td><td>' + (t.landlord_id === u.id ? 'landlord' : 'tenant') + '</td><td>' + statusBadge(t.status) + '</td><td class="num">' + naira(t.rent_kobo) + '</td></tr>'; })) : ''),
        jobs: (j.jobs.length ? section('Jobs', table(['Title', 'As', 'Status'], j.jobs, function (x) { return '<tr class="click" data-go="#/jobs/' + esc(x.id) + '"><td>' + esc(x.title) + '</td><td>' + (x.artisan_id === u.id ? 'artisan' : 'landlord') + '</td><td>' + statusBadge(x.status) + '</td></tr>'; })) : ''),
        tickets: (j.tickets.length ? section('Support tickets', table(['Subject', 'Kind', 'Status', 'When'], j.tickets, function (t) { return '<tr><td>' + esc(t.subject) + '</td><td>' + label(t.kind) + '</td><td>' + statusBadge(t.status) + '</td><td class="num">' + ago(t.created_at) + '</td></tr>'; })) : ''),
        reports: section('Reports against them', table(['Reason', 'Status', 'When'], j.reportsAgainst, function (x) { return '<tr><td>' + esc(x.reason) + '</td><td>' + statusBadge(x.status) + '</td><td class="num">' + when(x.created_at) + '</td></tr>'; }, 'None')),
        reviews: (j.reviewsAbout.length ? section('Reviews about them', table(['Rating', 'Comment', 'When'], j.reviewsAbout, function (x) { return '<tr><td>' + '★'.repeat(x.rating) + (x.hidden ? ' ' + badge('hidden', 'grey') : '') + '</td><td class="faint">' + esc(String(x.comment || '').slice(0, 100)) + '</td><td class="num">' + ago(x.created_at) + '</td></tr>'; })) : ''),
        convs: section('Conversations', '<div id="u-convs"><button class="btn sm" id="u-loadconv">Show their conversations</button></div>'),
      };
      var menuHtml = menuItems ? '<div class="menu"><button class="btn sm">More ▾</button><div class="menu-list">' + menuItems + '</div></div>' : '';
      var quick = closed ? '' : ['<button class="btn sm primary" data-ua="message">' + icon('mail-campaigns', '') + 'Message</button>',
        full || !staff || self ? '<button class="btn sm" data-ua="edit">' + icon('mail-templates', '') + 'Edit</button>' : '',
        u.nin_verified ? '' : '<button class="btn sm" data-ua="verify">' + icon('verifications', '') + 'Verify</button>',
        full ? '<button class="btn sm" data-ua="credit">' + icon('payments', '') + 'Credit wallet</button>' : ''].join('');
      var seen = j.presence && j.presence.online ? '<span style="color:var(--success)">Online now</span>' : j.presence && j.presence.lastSeen ? esc(ago(j.presence.lastSeen)) : '—';
      var figures = [[naira(w ? w.available_kobo : 0), 'Wallet'], [num(j.properties.length), 'Listings'], [num(j.bookings.length), 'Bookings'], [num(j.payments.length), 'Payments'],
        [u.rating_count ? Number(u.rating_avg).toFixed(1) + ' ★' : '—', u.rating_count ? u.rating_count + ' ratings' : 'Rating'], [seen, 'Last seen']];
      var hero = '<div class="card profile-hero"><div class="ph-cover"><span class="ph-id" title="User ID">ID ' + esc(u.id.slice(0, 8)) + '</span></div><div class="ph-body">' +
        '<div class="ph-avatar' + (u.nin_verified ? ' verified' : '') + '">' + avatar(u) + (u.nin_verified ? '<span class="ph-tick" title="NIN verified">✓</span>' : '') + '</div>' +
        '<div class="ph-main"><h2>' + name(u) + '</h2><div class="ph-sub">' + label(u.role) + (u.email ? ' · ' + esc(u.email) : '') + (u.phone ? ' · ' + esc(u.phone) : '') + ' · joined ' + esc(day(u.created_at)) + '</div><div class="chips">' + (closed ? badge('Closed', 'grey') : u.is_suspended ? badge('Suspended', 'bad') : badge('Active', 'ok')) +
        (u.nin_verified ? badge('NIN verified', 'ok') : badge('NIN not verified', 'warn')) + (u.phone_verified ? badge('Phone verified', 'ok') : '') + badge(label(u.role).replace(/&amp;/g, '&'), 'grey') + (j.presence && j.presence.online ? badge('Online now', 'ok') : '') + '</div></div>' +
        '<div class="ph-actions">' + quick + menuHtml + '</div></div>' +
        '<div class="ph-stats">' + figures.map(function (f) { return '<div><b>' + f[0] + '</b><span>' + esc(f[1]) + '</span></div>'; }).join('') + '</div></div>';
      var count = function (n) { return n ? '<b>' + num(n) + '</b>' : ''; };
      var panes = [
        ['overview', 'Overview', '', '<div class="detail-grid"><div class="stack">' + S.account + S.identity + '</div><div class="stack">' + S.wallet + S.artisan + '</div></div>'],
        ['activity', 'Activity', count(j.properties.length + j.bookings.length + j.tenancies.length + j.jobs.length), '<div class="grid cols-2">' + S.listings + S.bookings + S.tenancies + S.jobs + '</div>'],
        ['money', 'Money', count(j.payments.length + j.withdrawals.length), '<div class="grid cols-2">' + S.payments + S.withdrawals + S.subs + '</div>'],
        ['safety', 'Trust & safety', count(j.reportsAgainst.length), '<div class="grid cols-2">' + S.reports + S.reviews + '</div>'],
        ['support', 'Support', count(j.tickets.length), '<div class="grid cols-2">' + S.tickets + S.convs + '</div>'],
        ['notes', 'Notes', count((j.notes || []).length), notesBlock('user', u.id, j.notes)],
      ];
      view('<div class="stack">' + banner + hero + pageTabs('user', panes) + '</div>');
      bindPageTabs('user');      bindGo(); bindMenus(); bindNotes(); bind('[data-pay]', paymentDialog);
      on('u-loadconv', function () {
        api('/admin/conversations' + qs({ userId: u.id })).then(function (c) {
          $('#u-convs').innerHTML = table(['With', 'About', 'Started', ''], c.conversations, function (x) {
            var other = x.a && x.a.id === u.id ? x.b : x.a;
            return '<tr><td>' + userLink(other) + '</td><td>' + label(x.context_type) + '</td><td class="num">' + day(x.created_at) + '</td><td><button class="btn sm" data-conv="' + esc(x.id) + '">Read</button></td></tr>';
          }, 'No conversations');
          bind('[data-conv]', openConversation);
        }).catch(function (e) { toast(e.message, true); });
      });
      var A = {
        edit: function () { form({ title: 'Edit profile', fields: [{ name: 'firstName', label: 'First name', value: u.first_name, required: true }, { name: 'lastName', label: 'Last name', value: u.last_name, required: true },
          { name: 'phone', label: 'Phone', value: u.phone, hint: 'Changing it marks the phone as unverified.' }, { name: 'reason', label: 'Reason (audit log)', type: 'textarea' }], confirm: 'Save' })
          .then(function (v) { if (v) act(api('/admin/users/' + u.id, { method: 'PATCH', body: { firstName: v.firstName, lastName: v.lastName, phone: v.phone || null, reason: v.reason } }), 'Profile updated'); }); },
        role: function () { form({ title: 'Change role', body: 'Admin gives full access to this dashboard. Admin manager gives moderation and support only (no money, mailing, settings or role changes).', fields: [{ name: 'role', label: 'Role', type: 'select', value: u.role, options: ROLES }, { name: 'reason', label: 'Reason (audit log)', type: 'textarea', required: true, min: 3 }], confirm: 'Change role', danger: true })
          .then(function (v) { if (v && v.role !== u.role) act(api('/admin/users/' + u.id, { method: 'PATCH', body: { role: v.role, reason: v.reason } }), 'Role changed'); }); },
        message: function () { form({ title: 'Message ' + plainName(u), body: 'Arrives as an in-app notification and push.', fields: [{ name: 'title', label: 'Title', required: true }, { name: 'body', label: 'Message', type: 'textarea', required: true }, { name: 'email', label: 'Also send by email', type: 'checkbox', value: !!u.email }], confirm: 'Send' })
          .then(function (v) { if (v) act(post('/admin/users/' + u.id + '/notify', { title: v.title, body: v.body, email: !!v.email }), 'Message sent'); }); },
        reset: function () { form({ title: 'Send a password reset email?', body: 'A reset link goes to ' + u.email + '.', confirm: 'Send' }).then(function (v) { if (v) act(post('/admin/users/' + u.id + '/password-reset'), 'Reset email sent'); }); },
        verify: function () { form({ title: 'Mark NIN verified?', body: 'Only after checking their ID document against this account (for example on a video call). Uses their open review if they have one.', fields: [{ name: 'note', label: 'How did you check? (audit log)', type: 'textarea', required: true, min: 3 }], confirm: 'Verify' })
          .then(function (v) { if (v) act(post('/admin/users/' + u.id + '/verify', { note: v.note }), 'User verified'); }); },
        revoke: function () { form({ title: 'Revoke NIN verification', body: 'They lose full access and the NIN is freed so its real owner can verify.', fields: [{ name: 'reason', label: 'Reason (sent to the user)', type: 'textarea', required: true, min: 3 }, { name: 'notifyUser', label: 'Notify the user', type: 'checkbox', value: true }], confirm: 'Revoke', danger: true })
          .then(function (v) { if (v) act(post('/admin/users/' + u.id + '/revoke-verification', { reason: v.reason, notifyUser: !!v.notifyUser }), 'Verification revoked'); }); },
        attempts: function () { act(post('/admin/users/' + u.id + '/reset-attempts'), 'Attempts reset: they can verify again'); },
        phoneon: function () { act(api('/admin/users/' + u.id, { method: 'PATCH', body: { phoneVerified: true, reason: 'Marked by admin' } }), 'Phone marked verified'); },
        phoneoff: function () { act(api('/admin/users/' + u.id, { method: 'PATCH', body: { phoneVerified: false, reason: 'Marked by admin' } }), 'Phone marked unverified'); },
        credit: function () { walletFlow('credit'); }, debit: function () { walletFlow('debit'); },
        grant: function () {
          api('/admin/plans').then(function (p) {
            form({ title: 'Give a subscription plan', body: 'No payment is taken. Their current plan of the same kind (e.g. landlord or shortlet host) is ended.', fields: [{ name: 'planId', label: 'Plan', type: 'select', options: p.plans.map(function (x) { return [x.id, x.name + ' (' + naira(x.price_kobo) + ')']; }) },
              { name: 'days', label: 'Days', type: 'number', value: 30, required: true }, { name: 'reason', label: 'Reason (audit log)', type: 'textarea', required: true, min: 3 }], confirm: 'Give plan' })
              .then(function (v) { if (v) act(post('/admin/subscriptions/grant', { userId: u.id, planId: v.planId, days: v.days, reason: v.reason }), 'Plan given'); });
          }).catch(function (e) { toast(e.message, true); });
        },
        suspend: function () { suspendFlow(u.id); },
        unsuspend: function () { act(post('/admin/users/' + u.id + '/suspend', { suspended: false }), 'Suspension lifted'); },
        delete: function () {
          form({ title: 'Delete this account permanently?', danger: true, confirm: 'Delete permanently',
            body: 'This removes ' + plainName(u) + '\u2019s sign-in, profile, listings, chats, bookings, tenancies, jobs, reviews, documents and photos, including records shared with the other people involved. Payments and escrow records are kept without their name. This cannot be undone. It is refused while they have money in their wallet, RentKeepa or escrow, a pending withdrawal, an active tenancy or a paid booking.',
            fields: [{ name: 'reason', label: 'Reason (audit log)', type: 'textarea', required: true, min: 3, placeholder: 'e.g. Data deletion request, ticket #…' }, { name: 'confirm', label: 'Type DELETE to confirm', required: true }] })
            .then(function (v) {
              if (!v) return; if (v.confirm !== 'DELETE') { toast('Type DELETE to confirm', true); return; }
              post('/admin/users/' + u.id + '/delete', { confirm: 'DELETE', reason: v.reason })
                .then(function () { toast('Account deleted permanently'); location.hash = '#/users'; })
                .catch(function (e) { toast(e.message, true); });
            });
        },
        close: function () {
          form({ title: 'Close this account?', body: 'Their name, email, phone and photo are removed, listings are archived and sign-in is blocked. Payments and bookings stay for other users. This cannot be undone.',
            fields: [{ name: 'reason', label: 'Reason (audit log)', type: 'textarea', required: true, min: 3, placeholder: 'e.g. Data deletion request, ticket #…' },
              { name: 'force', label: 'Close even with a wallet balance or upcoming bookings', type: 'checkbox' }, { name: 'confirm', label: 'Type CLOSE to confirm', required: true }], confirm: 'Close account', danger: true })
            .then(function (v) { if (!v) return; if (v.confirm !== 'CLOSE') { toast('Type CLOSE to confirm', true); return; } act(post('/admin/users/' + u.id + '/close', { confirm: 'CLOSE', reason: v.reason, force: !!v.force }), 'Account closed'); });
        },
      };
      function walletFlow(dir) {
        form({ title: dir === 'credit' ? 'Credit wallet' : 'Debit wallet', body: 'Balance now: ' + naira(w ? w.available_kobo : 0) + '. The user is notified. Use for goodwill refunds or fixing mistakes.',
          fields: [{ name: 'amount', label: 'Amount (₦)', type: 'money', required: true }, { name: 'reason', label: 'Reason (shown to the user and in the audit log)', type: 'textarea', required: true, min: 5 }], confirm: dir === 'credit' ? 'Credit' : 'Debit', danger: dir === 'debit' })
          .then(function (v) { if (v) act(post('/admin/users/' + u.id + '/wallet-adjust', { direction: dir, amountKobo: v.amount, reason: v.reason }), 'Wallet ' + (dir === 'credit' ? 'credited' : 'debited')); });
      }
      bind('[data-ua]', function (k) { $$('.menu.open').forEach(function (x) { x.classList.remove('open'); }); if (A[k]) A[k](); });
    }).catch(fail);
  }

  // ═════════ Finance ═════════
  PAGES.finance = function (r) {
    var days = Number(r.q.days || 30);
    shell('finance', 'Finance', 'Money in, revenue and what RentCreeb is holding for users.');
    api('/admin/finance' + qs({ days: days })).then(function (j) {
      var stat = function (n, l, href) { return (href ? '<a class="card stat" href="' + href + '">' : '<div class="card stat">') + '<span class="n">' + n + '</span><span class="l">' + esc(l) + '</span>' + (href ? '</a>' : '</div>'); };
      view(tabs([['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['365', '12 months']], String(days), function (t) { return '/finance?days=' + t; }) +
        '<h2 class="section-title">Last ' + j.days + ' days</h2><div class="grid cols-4">' + stat(naira(j.grossKobo), 'Successful payments', '#/payments?status=success') + stat(naira(j.revenue.totalKobo), 'RentCreeb revenue (plans + fees)') +
        stat(naira(j.revenue.subscriptionsKobo), 'Subscription revenue', '#/subscriptions') + stat(naira(j.revenue.escrowFeesKobo), 'Fees on released escrow', '#/escrow?tab=released') + stat(j.failedPayments, 'Failed payments', '#/payments?status=failed') + '</div>' +
        '<h2 class="section-title">Held for users right now</h2><div class="grid cols-4">' + stat(naira(j.liabilities.escrowHeldKobo), 'In escrow', '#/escrow') + stat(naira(j.liabilities.walletBalancesKobo), 'In user wallets') + stat(naira(j.liabilities.pendingWithdrawalsKobo), 'Withdrawals in progress', '#/withdrawals?tab=pending') + '</div>' +
        '<div class="grid cols-2" style="margin-top:14px">' + section('Payments per day', chart(j.daily, naira)) +
        section('By purpose', table(['Purpose', 'Amount'], Object.keys(j.byPurpose).sort(function (a, b) { return j.byPurpose[b] - j.byPurpose[a]; }), function (k) { return '<tr><td><a href="#/payments?status=success&purpose=' + esc(k) + '">' + label(k) + '</a></td><td class="num"><b>' + naira(j.byPurpose[k]) + '</b></td></tr>'; }, 'No payments')) + '</div>');
    }).catch(fail);
  };

  // ═════════ Payments ═════════
  var PURPOSES = ['inspection', 'subscription', 'rent', 'rentsave', 'job_escrow', 'job_topup', 'shortlet', 'bill', 'utility', 'wallet_topup', 'commission', 'promotion', 'dev_reservation', 'dev_installment', 'cotenancy', 'nin_verification'];
  var FLAG_TEXT = { card_issued_abroad: 'Card issued abroad', very_high_value: 'Very high amount', high_value: 'High amount', new_account_high_value: 'New account, high amount', brand_new_account: 'Account under an hour old',
    failed_attempts_24h: 'Failed attempts in 24 h', cards_used_7d: 'Cards used in 7 days', card_on_other_accounts: 'Same card on other accounts', payments_last_hour: 'Payments in the last hour', paystack_email_differs: 'Paystack email differs' };
  function flagText(f) { var parts = String(f).split(':'); return (FLAG_TEXT[parts[0]] || label(parts[0])) + (parts[1] ? ': ' + parts[1] : ''); }
  function riskBadge(p) {
    if (p.risk_score == null) return '';
    if (p.review_outcome === 'fraud') return badge('Fraud', 'bad');
    if (p.review_outcome === 'cleared') return badge('Cleared', 'ok');
    return p.risk_score >= 50 ? badge('Risk ' + p.risk_score, 'bad') : p.risk_score > 0 ? badge('Risk ' + p.risk_score, 'warn') : '';
  }
  PAGES.payments = function (r) {
    var page = Number(r.q.page || 1);
    var f = { q: r.q.q, status: r.q.status, purpose: r.q.purpose, from: r.q.from, to: r.q.to, review: r.q.review };
    shell('payments', 'Payments', 'Every Paystack payment, with card, bank, payer IP and a fraud score. Re-check stuck ones with Paystack.', '<a class="btn sm" href="#/payment-events">Webhook log</a> <button class="btn sm" id="p-export">Export CSV</button>');
    var filters = '<form class="row" id="pfilter" style="margin-bottom:14px"><input class="input" name="q" placeholder="Reference, payment or user ID" value="' + esc(r.q.q || '') + '">' +
      '<select class="input" name="review"><option value="">All payments</option>' + [['open', 'Needs review'], ['flagged', 'Any risk flag'], ['fraud', 'Marked fraud']].map(function (x) { return '<option value="' + x[0] + '"' + (r.q.review === x[0] ? ' selected' : '') + '>' + x[1] + '</option>'; }).join('') + '</select>' +
      '<select class="input" name="status"><option value="">Any status</option>' + ['success', 'pending', 'failed', 'refunded'].map(function (x) { return '<option' + (r.q.status === x ? ' selected' : '') + '>' + x + '</option>'; }).join('') + '</select>' +
      '<select class="input" name="purpose"><option value="">Any purpose</option>' + PURPOSES.map(function (x) { return '<option value="' + x + '"' + (r.q.purpose === x ? ' selected' : '') + '>' + label(x) + '</option>'; }).join('') + '</select>' +
      '<input class="input" type="date" name="from" value="' + esc(r.q.from || '') + '" aria-label="From"><input class="input" type="date" name="to" value="' + esc(r.q.to || '') + '" aria-label="To"><button class="btn primary">Filter</button></form>';
    Promise.all([api('/admin/payments' + qs(Object.assign({ page: page, limit: PAGE }, f))), api('/admin/payments/watch').catch(function () { return null; })]).then(function (res) {
      var j = res[0], w = res[1];
      var tiles = w ? '<div class="grid cols-4" style="margin-bottom:14px">' + [
        ['Needs review', w.needsReview, w.needsReview ? 'bad' : 'ok', '#/payments?review=open'],
        ['Pending over 30 min', w.stuckPending, w.stuckPending ? 'warn' : 'ok', '#/payments?status=pending'],
        ['Settlement issues open', w.openSettlementIssues, w.openSettlementIssues ? 'bad' : 'ok', '#/issues'],
        ['Forged webhooks (24 h)', w.badSignatures24h, w.badSignatures24h ? 'bad' : 'ok', '#/payment-events?bad=1'],
        ['Webhooks received (24 h)', Object.keys(w.webhooks24h || {}).reduce(function (t, k) { return t + w.webhooks24h[k]; }, 0) + (w.webhookErrors24h ? ' · ' + w.webhookErrors24h + ' errors' : ''), w.webhookErrors24h ? 'bad' : 'grey', '#/payment-events'],
      ].map(function (t) { return '<a class="card stat' + (t[2] === 'bad' ? ' hot' : '') + '" href="' + t[3] + '"><div class="l">' + esc(t[0]) + '</div><div class="n">' + esc(String(t[1])) + '</div><div>' + badge(t[2] === 'ok' ? 'OK' : t[2] === 'grey' ? (w.lastWebhookAt ? 'last ' + ago(w.lastWebhookAt) : 'none yet') : 'Check', t[2]) + '</div></a>'; }).join('') + '</div>' +
        (w.monitoring ? '' : '<div class="alert warn">Run migration 066 to record card, bank, payer IP, fraud scores and the webhook log.</div>') : '';
      view(tiles + filters + '<div class="card">' + table(['When', 'Payer', 'Purpose', 'Amount', 'Status', 'Card / bank', 'Risk', 'Reference'], j.payments, function (p) {
        var g = p.gateway || {};
        return '<tr class="click" data-pay="' + esc(p.id) + '"><td class="num">' + when(p.paid_at || p.created_at) + '</td><td>' + name(p.user) + '</td><td>' + label(p.purpose) + '</td><td class="num"><b>' + naira(p.amount_kobo) + '</b></td><td>' + statusBadge(p.status) + '</td><td>' +
          esc([g.cardType || p.channel, g.last4 ? '••' + g.last4 : '', g.bank, g.country && g.country !== 'NG' ? g.country : ''].filter(Boolean).join(' · ') || '—') + '</td><td>' + riskBadge(p) + '</td><td class="faint">' + esc(p.reference) + '</td></tr>';
      }, 'No payments match.') + '</div>' + pager(page, j.total, r.raw));
      $('#pfilter').onsubmit = function (e) { e.preventDefault(); var x = e.target; location.hash = '#/payments' + qs({ q: x.q.value.trim(), review: x.review.value, status: x.status.value, purpose: x.purpose.value, from: x.from.value, to: x.to.value }); };
      bind('[data-pay]', paymentDialog);
    }).catch(fail);
    on('p-export', function () { download('/admin/payments/export' + qs(f), 'rentcreeb-payments.csv'); });
  };
  // ═════════ SEO (full admins only) ═════════
  var SEO_TABS = [['health', 'Health'], ['search', 'Search data'], ['guides', 'Guides'], ['pages', 'Page overrides'], ['redirects', 'Redirects'], ['settings', 'Settings']];
  var SEV = { critical: 'bad', warning: 'warn', info: '' };
  function seoNotReady(j) { return j && j.notReady ? '<div class="alert warn">Run migration 067 (067_seo.sql) to use this.</div>' : ''; }
  PAGES.seo = function (r) {
    var tab = r.q.tab || 'health';
    shell('seo', 'SEO', 'How rentcreeb.com appears in Google and other search engines. Every figure is labelled with its source; nothing is estimated.');
    var head = tabs(SEO_TABS, tab, function (t) { return '/seo?tab=' + t; });
    if (tab === 'health') return seoHealth(head);
    if (tab === 'settings') return seoSettings(head);
    if (tab === 'pages') return seoPages(head);
    if (tab === 'redirects') return seoRedirects(head);
    if (tab === 'guides') return r.q.id ? guideEditor(r.q.id, head) : seoGuides(head);
    if (tab === 'search') return seoSearch(head, Number(r.q.days || 28));
    view(head);
  };
  function seoHealth(head) {
    api('/admin/seo/health').then(function (j) {
      var c = j.counts;
      view(head + '<div class="grid cols-4">' +
        '<div class="card stat"><span>Live public listings</span><b>' + num(c.liveListings) + '</b></div>' +
        '<div class="card stat"><span>In search (sitemap)</span><b>' + num(c.indexableListings) + '</b><span class="faint">real, live, availability confirmed</span></div>' +
        '<div class="card stat' + (c.sampleListings ? ' hot' : '') + '"><span>Sample listings on the site</span><b>' + num(c.sampleListings) + '</b><span class="faint">kept out of search</span></div>' +
        '<div class="card stat"><span>Location/category pages indexed</span><b>' + num(c.indexedLandingPages) + ' / ' + num(c.landingPages) + '</b><span class="faint">needs ' + j.settings.indexThreshold + '+ listings</span></div></div>' +
        '<div class="card"><h3>Checks</h3>' + table(['Severity', 'Check', 'What to do'], j.issues, function (i) {
          return '<tr><td>' + badge(i.severity, SEV[i.severity]) + '</td><td>' + label(i.check) + '</td><td>' + esc(i.detail) + (i.ids && i.ids.length ? '<div class="faint">' + i.ids.slice(0, 8).map(function (id) { return '<a href="#/listings/' + esc(id) + '">' + esc(String(id).slice(0, 8)) + '</a>'; }).join(' · ') + (i.ids.length > 8 ? ' …' : '') + '</div>' : '') + '</td></tr>';
        }, 'No problems found.') + '</div>' +
        (j.notFound.length ? '<div class="card"><h3>"Page not found" in the last 30 days</h3><p class="faint">Source: RentCreeb website analytics. Add a redirect only where a real replacement page exists.</p>' + table(['Address', 'Visits', ''], j.notFound, function (n) {
          return '<tr><td>' + esc(n.path) + '</td><td class="num">' + num(n.hits) + '</td><td><button class="btn sm" data-redir="' + esc(n.path) + '">Redirect…</button></td></tr>';
        }) + '</div>' : '') + '<p class="faint">Checked ' + when(j.generatedAt) + '</p>');
      bind('[data-redir]', function (p) { redirectDialog({ from_path: p }); });
    }).catch(fail);
  }
  function seoSettings(head) {
    api('/admin/seo/settings').then(function (j) {
      var s = j.settings;
      view(head + '<div class="card">' + kv([['Index threshold', num(s.indexThreshold) + ' listings'], ['Google verification', esc(s.gscVerification || '—')], ['Bing verification', esc(s.bingVerification || '—')], ['Google Analytics 4', esc(s.ga4Id || 'Off')],
        ['Official profiles', (s.organizationSameAs || []).map(esc).join('<br>') || '—'], ['Extra robots.txt blocks', (s.extraDisallow || []).map(esc).join('<br>') || '—'], ['Homepage title', esc(s.homeTitle || 'Default')], ['Homepage description', esc(s.homeDescription || 'Default')]]) +
        '<button class="btn" id="seo-edit">Edit settings</button></div>');
      on('seo-edit', function () {
        form({ title: 'SEO settings', wide: true, fields: [
          { name: 'indexThreshold', label: 'Listings needed before a location/category page is indexed', type: 'number', value: s.indexThreshold, hint: 'Pages with fewer stay visible to visitors but out of Google, so thin pages do not hurt the site. 3 is a sensible minimum.' },
          { name: 'gscVerification', label: 'Google Search Console verification code', value: s.gscVerification || '', hint: 'Only the content="…" value of the HTML tag Google gives you.' },
          { name: 'bingVerification', label: 'Bing Webmaster verification code', value: s.bingVerification || '' },
          { name: 'ga4Id', label: 'Google Analytics 4 measurement ID (G-…)', value: s.ga4Id || '', hint: 'Loads only for visitors who accept analytics cookies.' },
          { name: 'organizationSameAs', label: 'Official RentCreeb profile links, one per line', type: 'textarea', value: (s.organizationSameAs || []).join('\n'), hint: 'Real accounts only (https://…). Socials set in the Control centre are added automatically.' },
          { name: 'extraDisallow', label: 'Extra robots.txt blocked paths, one per line', type: 'textarea', value: (s.extraDisallow || []).join('\n'), hint: 'Rarely needed. To remove a page from Google, use a page override with "hide from search" instead.' },
          { name: 'homeTitle', label: 'Homepage title (blank = default)', value: s.homeTitle || '' },
          { name: 'homeDescription', label: 'Homepage description (blank = default)', type: 'textarea', value: s.homeDescription || '' }], confirm: 'Save' }).then(function (v) {
          if (!v) return;
          var lines = function (x) { return String(x || '').split('\n').map(function (l) { return l.trim(); }).filter(Boolean); };
          act(api('/admin/seo/settings', { method: 'PUT', body: { indexThreshold: v.indexThreshold, gscVerification: v.gscVerification || null, bingVerification: v.bingVerification || null, ga4Id: v.ga4Id || null,
            organizationSameAs: lines(v.organizationSameAs), extraDisallow: lines(v.extraDisallow), homeTitle: v.homeTitle || null, homeDescription: v.homeDescription || null } }), 'Saved. The website picks this up within a minute.');
        });
      });
    }).catch(fail);
  }
  function seoPages(head) {
    api('/admin/seo/pages').then(function (j) {
      view(head + seoNotReady(j) + '<div class="card"><p class="faint">Replace the automatic title, description, share image or intro of one page, or hide it from search. Write for people: say what the page has, without stuffing keywords.</p>' +
        '<button class="btn" id="seo-page-new">Add override</button>' + table(['Address', 'Title', 'Search', 'Updated', ''], j.pages, function (p) {
          return '<tr><td>' + esc(p.path) + '</td><td>' + esc(p.title || '—') + '</td><td>' + (p.noindex ? badge('Hidden', 'warn') : badge('Shown', 'ok')) + '</td><td class="num">' + when(p.updated_at) + '</td><td><button class="btn sm" data-pedit="' + esc(p.path) + '">Edit</button> <button class="btn sm danger" data-pdel="' + esc(p.path) + '">Remove</button></td></tr>';
        }, 'No overrides: every page uses its automatic metadata.') + '</div>');
      var byPath = {}; j.pages.forEach(function (p) { byPath[p.path] = p; });
      on('seo-page-new', function () { pageDialog({}); });
      bind('[data-pedit]', function (p) { pageDialog(byPath[p]); });
      bind('[data-pdel]', function (p) { if (confirm('Remove the override for ' + p + '?')) act(api('/admin/seo/pages', { method: 'DELETE', body: { path: p } }), 'Override removed'); });
    }).catch(fail);
  }
  function seoRedirects(head) {
    api('/admin/seo/redirects').then(function (j) {
      view(head + seoNotReady(j) + '<div class="card"><p class="faint">Send an old address to its replacement (301 permanent, 302 temporary), or mark a page as gone for good (410). Destinations must be pages on rentcreeb.com.</p>' +
        '<button class="btn" id="seo-redir-new">Add redirect</button>' + table(['From', 'To', 'Type', 'Active', ''], j.redirects, function (x) {
          return '<tr><td>' + esc(x.from_path) + '</td><td>' + (x.status === 410 ? '<span class="faint">Gone</span>' : esc(x.to_path)) + '</td><td>' + x.status + '</td><td>' + (x.active ? badge('On', 'ok') : badge('Off')) + '</td><td><button class="btn sm" data-rtoggle="' + esc(x.id) + '" data-on="' + (x.active ? 1 : 0) + '">' + (x.active ? 'Turn off' : 'Turn on') + '</button> <button class="btn sm danger" data-rdel="' + esc(x.id) + '">Delete</button></td></tr>';
        }, 'No redirects.') + '</div>');
      on('seo-redir-new', function () { redirectDialog({}); });
      bind('[data-rtoggle]', function (id, el) { act(api('/admin/seo/redirects/' + id, { method: 'PATCH', body: { active: el.dataset.on !== '1' } }), 'Updated'); });
      bind('[data-rdel]', function (id) { if (confirm('Delete this redirect?')) act(api('/admin/seo/redirects/' + id, { method: 'DELETE' }), 'Deleted'); });
    }).catch(fail);
  }
  function seoGuides(head) {
    api('/admin/seo/articles').then(function (j) {
      view(head + seoNotReady(j) + '<div class="card"><p class="faint">Guides appear at rentcreeb.com/guides. AI can suggest topics, outlines and wording, but a person must check every fact and mark the guide reviewed before it can be published.</p>' +
        '<button class="btn" id="seo-guide-new">New guide</button> <button class="btn" id="seo-ai-topics">Suggest topics (AI)</button>' + table(['Title', 'Status', 'AI', 'Updated'], j.articles, function (a) {
          return '<tr class="click" data-go="#/seo?tab=guides&id=' + esc(a.id) + '"><td>' + esc(a.title) + '<div class="faint">/guides/' + esc(a.slug) + '</div></td><td>' + statusBadge(a.status) + (a.status === 'scheduled' ? '<div class="faint">' + when(a.publish_at) + '</div>' : '') + '</td><td>' + (a.ai_assisted ? (a.reviewed_by ? badge('Reviewed', 'ok') : badge('Needs review', 'warn')) : '—') + '</td><td class="num">' + when(a.updated_at) + '</td></tr>';
        }, 'No guides yet.') + '</div>');
      bindGo();
      on('seo-guide-new', function () { guideForm({}).then(function (v) { if (v) post('/admin/seo/articles', v).then(function (x) { toast('Draft saved'); location.hash = '#/seo?tab=guides&id=' + x.article.id; }).catch(function (e) { toast(e.message, true); }); }); });
      on('seo-ai-topics', function () { aiDialog('topics', 'What should the guides be about?', 'e.g. renting safely in Lagos for first-time tenants'); });
    }).catch(fail);
  }
  function seoSearch(head, days) {
    view(head + '<p>' + [7, 28, 90].map(function (d) { return '<a class="btn sm' + (d === days ? ' primary' : '') + '" href="#/seo?tab=search&days=' + d + '">' + d + ' days</a>'; }).join(' ') + '</p><div id="seo-gsc" class="card">Loading Google Search Console…</div><div id="seo-org" class="card">Loading…</div>' +
      '<div class="card"><h3>Page speed (Google PageSpeed Insights)</h3><p class="faint">Lab test of one page, plus Chrome real-user data when Google has enough visits. Takes up to a minute.</p><input class="input" id="psi-url" value="https://www.rentcreeb.com/" style="max-width:420px"> <button class="btn" id="psi-go">Test (mobile)</button><div id="psi-out"></div></div>');
    api('/admin/seo/search-console' + qs({ days: days })).then(function (g) {
      var el = $('#seo-gsc'); if (!el) return;
      if (!g.connected) { el.innerHTML = '<h3>Google Search Console</h3><div class="alert warn">Not connected. Impressions, clicks, positions and search terms come only from Google, so nothing is shown until it is set up.</div><ol>' + (g.setup || []).map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>'; return; }
      if (g.error) { el.innerHTML = '<h3>Google Search Console</h3><div class="alert bad">' + esc(g.error) + '</div>'; return; }
      var t = g.totals; var row = function (q) { return '<tr><td>' + esc(String(q.key).replace(/^https?:\/\/[^/]+/, '')) + '</td><td class="num">' + num(q.clicks) + '</td><td class="num">' + num(q.impressions) + '</td><td class="num">' + Number(q.position).toFixed(1) + '</td></tr>'; };
      el.innerHTML = '<h3>Google Search Console</h3><p class="faint">Source: Google Search Console, ' + esc(g.from) + ' to ' + esc(g.to) + ' (Google reports with a 2–3 day delay).</p>' +
        '<div class="grid cols-4"><div class="card stat"><span>Clicks</span><b>' + num(t.clicks) + '</b></div><div class="card stat"><span>Impressions</span><b>' + num(t.impressions) + '</b></div><div class="card stat"><span>Click rate</span><b>' + (t.ctr * 100).toFixed(1) + '%</b></div><div class="card stat"><span>Average position</span><b>' + (t.position ? t.position.toFixed(1) : '—') + '</b></div></div>' +
        '<h3>Search terms</h3>' + table(['Search term', 'Clicks', 'Impressions', 'Position'], g.queries, row, 'No data yet.') +
        '<h3>Pages</h3>' + table(['Page', 'Clicks', 'Impressions', 'Position'], g.pages, row, 'No data yet.') +
        ((g.sitemaps || []).length ? '<h3>Sitemaps</h3>' + table(['Sitemap', 'Last read', 'Errors', 'Warnings'], g.sitemaps, function (s) { return '<tr><td>' + esc(s.path) + '</td><td class="num">' + when(s.lastDownloaded) + '</td><td class="num">' + num(s.errors) + '</td><td class="num">' + num(s.warnings) + '</td></tr>'; }) : '');
    }).catch(function (e) { var el = $('#seo-gsc'); if (el) el.innerHTML = '<div class="err">' + esc(e.message) + '</div>'; });
    api('/admin/seo/organic' + qs({ days: days })).then(function (o) {
      var el = $('#seo-org'); if (!el) return;
      var pages = (o.pages && (o.pages.rows || o.pages)) || [];
      el.innerHTML = '<h3>Visits from search engines</h3><p class="faint">Source: ' + esc(o.source) + ', last ' + o.days + ' days. Visitors who arrived from Google, Bing and other search engines; visitors who refused analytics are not counted.</p>' +
        (Array.isArray(pages) ? table(['Landing page', 'Views', 'Visitors'], pages.slice(0, 25), function (p) { return '<tr><td>' + esc(p.path || p.key || '') + '</td><td class="num">' + num(p.views || p.pageviews) + '</td><td class="num">' + num(p.visitors) + '</td></tr>'; }, 'No search-engine visits in this period.') : '') +
        '<p><a class="btn sm" href="#/web-analytics">Open Website analytics →</a></p>';
    }).catch(function (e) { var el = $('#seo-org'); if (el) el.innerHTML = '<div class="err">' + esc(e.message) + '</div>'; });
    on('psi-go', function () {
      var out = $('#psi-out'); out.innerHTML = '<p class="faint">Testing…</p>';
      post('/admin/seo/pagespeed', { url: $('#psi-url').value.trim(), strategy: 'mobile' }).then(function (p) {
        out.innerHTML = '<p class="faint">Source: ' + esc(p.source) + ' · ' + when(p.fetchedAt) + '</p>' + kv([['Scores', Object.keys(p.scores).map(function (k) { return label(k) + ' <b>' + p.scores[k] + '</b>'; }).join(' · ')],
          ['Lab', 'LCP ' + esc(p.lab.lcp || '—') + ' · CLS ' + esc(p.lab.cls || '—') + ' · TBT ' + esc(p.lab.tbt || '—')],
          ['Real users (Chrome)', p.field ? 'LCP ' + num(p.field.lcpMs) + ' ms · INP ' + num(p.field.inpMs) + ' ms · CLS ' + (p.field.cls != null ? p.field.cls.toFixed(2) : '—') : 'Not enough Chrome visits for Google to report']]);
      }).catch(function (e) { out.innerHTML = '<div class="err">' + esc(e.message) + '</div>'; });
    });
  }
  function pageDialog(p) {
    form({ title: p.path ? 'Override ' + p.path : 'New page override', wide: true, fields: [
      { name: 'path', label: 'Page address (e.g. /for-rent/lagos)', value: p.path || '', required: true },
      { name: 'title', label: 'Title (blank = automatic; about 30–60 characters reads best)', value: p.title || '' },
      { name: 'description', label: 'Description (blank = automatic; 50–160 characters)', type: 'textarea', value: p.description || '' },
      { name: 'ogImage', label: 'Share image (https://…, 1200×630)', value: p.og_image || '' },
      { name: 'intro', label: 'Intro shown under the heading (location and category pages)', type: 'textarea', value: p.intro || '', hint: 'Useful local facts only. No invented prices, claims or reviews.' },
      { name: 'noindex', label: 'Hide this page from search engines', type: 'checkbox', value: !!p.noindex }], confirm: 'Save' }).then(function (v) {
      if (v) act(api('/admin/seo/pages', { method: 'PUT', body: { path: v.path, title: v.title || null, description: v.description || null, ogImage: v.ogImage || null, intro: v.intro || null, noindex: !!v.noindex } }), 'Saved. Live on the website within a minute.');
    });
  }
  function redirectDialog(x) {
    form({ title: 'Redirect', fields: [
      { name: 'fromPath', label: 'Old address', value: x.from_path || '', required: true, placeholder: '/old-page' },
      { name: 'status', label: 'Type', type: 'select', value: '301', options: [['301', '301: moved permanently'], ['302', '302: temporary'], ['410', '410: gone for good (no replacement)']] },
      { name: 'toPath', label: 'New address (not needed for 410)', value: '', placeholder: '/new-page' },
      { name: 'note', label: 'Why (for the audit log)', value: '' }], confirm: 'Save' }).then(function (v) {
      if (v) act(post('/admin/seo/redirects', { fromPath: v.fromPath, toPath: v.status === '410' ? null : (v.toPath || null), status: Number(v.status), note: v.note }), 'Redirect added');
    });
  }
  function guideForm(a) {
    return form({ title: a.id ? 'Edit guide' : 'New guide', wide: true, fields: [
      { name: 'title', label: 'Title (shown on the page)', value: a.title || '', required: true, min: 5 },
      { name: 'slug', label: 'Address: /guides/… (blank = from the title)', value: a.slug || '' },
      { name: 'seoTitle', label: 'Search title (blank = the title; up to 60 characters)', value: a.seo_title || '' },
      { name: 'description', label: 'Search description (needed to publish; 120–160 characters)', type: 'textarea', value: a.description || '' },
      { name: 'excerpt', label: 'Summary for the guides list', type: 'textarea', value: a.excerpt || '' },
      { name: 'bodyMd', label: 'Body (Markdown: ## headings, - lists, **bold**, [links](/for-rent))', type: 'textarea', value: a.body_md || '' },
      { name: 'coverUrl', label: 'Cover image (upload in Files & images, then paste its https link)', value: a.cover_url || '' },
      { name: 'coverAlt', label: 'Cover description for screen readers', value: a.cover_alt || '' },
      { name: 'category', label: 'Category', value: a.category || 'guides' },
      { name: 'tags', label: 'Tags, comma separated', value: (a.tags || []).join(', ') },
      { name: 'relatedPaths', label: 'Related RentCreeb pages, one per line (e.g. /for-rent/lagos)', type: 'textarea', value: (a.related_paths || []).join('\n') },
      { name: 'authorName', label: 'Author shown', value: a.author_name || 'RentCreeb team' },
      { name: 'aiAssisted', label: 'AI helped write this (it then needs a human review before publishing)', type: 'checkbox', value: !!a.ai_assisted },
      { name: 'noindex', label: 'Hide from search engines', type: 'checkbox', value: !!a.noindex }], confirm: 'Save draft' }).then(function (v) {
      if (!v) return null;
      return { title: v.title, slug: v.slug || undefined, seoTitle: v.seoTitle || null, description: v.description || null, excerpt: v.excerpt || null, bodyMd: v.bodyMd || '',
        coverUrl: v.coverUrl || null, coverAlt: v.coverAlt || null, category: v.category || 'guides', authorName: v.authorName || 'RentCreeb team', aiAssisted: !!v.aiAssisted, noindex: !!v.noindex,
        tags: String(v.tags || '').split(',').map(function (t) { return t.trim(); }).filter(Boolean),
        relatedPaths: String(v.relatedPaths || '').split('\n').map(function (t) { return t.trim(); }).filter(Boolean) };
    });
  }
  function guideEditor(id, head) {
    api('/admin/seo/articles/' + id).then(function (j) {
      var a = j.article; var needsReview = a.ai_assisted && !a.reviewed_by; var st = a.seo_title || a.title;
      view(head + '<p><a href="#/seo?tab=guides">← All guides</a></p><div class="card"><h3>' + esc(a.title) + '</h3>' +
        (needsReview ? '<div class="alert warn">AI-assisted: check every fact, figure and law it mentions, remove any [CHECK: …] notes, then mark it checked.</div>' : '') +
        kv([['Status', statusBadge(a.status) + (a.status === 'scheduled' ? ' ' + when(a.publish_at) : '')], ['Address', '/guides/' + esc(a.slug)],
          ['Search title', esc(st) + ' <span class="faint">(' + st.length + ' characters)</span>'], ['Description', a.description ? esc(a.description) + ' <span class="faint">(' + a.description.length + ' characters)</span>' : '—'],
          ['Length', num((a.body_md || '').split(/\s+/).filter(Boolean).length) + ' words'], ['Updated', when(a.updated_at)]]) +
        '<p><button class="btn" id="g-edit">Edit</button> <button class="btn" id="g-ai-meta">Suggest title & description (AI)</button> <button class="btn" id="g-ai-improve">Suggest improvements (AI)</button>' +
        (needsReview ? ' <button class="btn" id="g-reviewed">I have checked it</button>' : '') +
        (a.status !== 'published' ? ' <button class="btn primary" id="g-publish">Publish now</button> <button class="btn" id="g-schedule">Schedule…</button>' : ' <button class="btn" id="g-unpublish">Unpublish</button>') +
        (a.status !== 'archived' ? ' <button class="btn danger" id="g-archive">Archive</button>' : '') + '</p></div>' +
        '<div class="card"><h3>Body</h3><pre style="white-space:pre-wrap">' + esc(a.body_md || '') + '</pre></div>');
      var status = function (action, at, msg) { act(post('/admin/seo/articles/' + id + '/status', { action: action, at: at }), msg); };
      on('g-edit', function () { guideForm(a).then(function (v) { if (v) act(api('/admin/seo/articles/' + id, { method: 'PATCH', body: v }), 'Saved'); }); });
      on('g-reviewed', function () { status('reviewed', undefined, 'Marked checked'); });
      on('g-publish', function () { if (confirm('Publish this guide on rentcreeb.com now?')) status('publish', undefined, 'Published'); });
      on('g-unpublish', function () { status('unpublish', undefined, 'Back to draft'); });
      on('g-archive', function () { if (confirm('Archive this guide? Its address will show "page not found".')) status('archive', undefined, 'Archived'); });
      on('g-schedule', function () { form({ title: 'Schedule', fields: [{ name: 'at', label: 'Publish at', type: 'datetime-local', required: true }], confirm: 'Schedule' }).then(function (v) { if (v) status('schedule', new Date(v.at).toISOString(), 'Scheduled'); }); });
      on('g-ai-meta', function () { aiDialog('meta', null, null, (a.title + '\n\n' + (a.body_md || '')).slice(0, 20000)); });
      on('g-ai-improve', function () { aiDialog('improve', null, null, (a.title + '\n\n' + (a.body_md || '')).slice(0, 20000)); });
    }).catch(fail);
  }
  function aiDialog(task, prompt, placeholder, input) {
    var run = function (text) {
      toast('Asking the AI…');
      post('/admin/seo/ai', { task: task, input: text }).then(function (x) {
        form({ title: 'AI suggestions', wide: true, html: '<div class="alert warn">' + esc(x.note) + '</div><pre style="white-space:pre-wrap">' + esc(typeof x.suggestion === 'string' ? x.suggestion : JSON.stringify(x.suggestion, null, 2)) + '</pre>', confirm: false });
      }).catch(function (e) { toast(e.message, true); });
    };
    if (input) return run(input);
    form({ title: 'AI suggestions', fields: [{ name: 'input', label: prompt, type: 'textarea', required: true, min: 3, placeholder: placeholder }], confirm: 'Suggest' }).then(function (v) { if (v) run(v.input); });
  }

  PAGES['payment-events'] = function (r) {
    var page = Number(r.q.page || 1);
    shell('payments', 'Paystack webhook log', 'Every call to the webhook. Rejected = the signature did not match: someone other than Paystack tried to fake a payment. Card codes are never stored.', '<a class="btn sm" href="#/payments">← Payments</a>');
    api('/admin/payment-events' + qs({ page: page, limit: PAGE, bad: r.q.bad, reference: r.q.reference })).then(function (j) {
      view(tabs([['all', 'All'], ['bad', 'Rejected only']], r.q.bad ? 'bad' : 'all', function (t) { return '/payment-events' + (t === 'bad' ? '?bad=1' : ''); }) +
        (j.monitoring ? '' : '<div class="alert warn">Run migration 066 to keep the webhook log.</div>') +
        '<div class="card">' + table(['Received', 'Event', 'Signature', 'Result', 'Reference', 'From'], j.events, function (e) {
          return '<tr><td class="num">' + when(e.received_at) + '</td><td>' + esc(e.event) + '</td><td>' + (e.signature_ok ? badge('Valid', 'ok') : badge('Rejected', 'bad')) + '</td><td>' + esc(e.outcome || '') + (e.error ? '<div class="faint">' + esc(e.error) + '</div>' : '') + '</td><td>' + (e.reference ? '<a href="#/payments?q=' + encodeURIComponent(e.reference) + '">' + esc(e.reference) + '</a>' : '—') + '</td><td class="faint">' + esc(e.ip || '') + '</td></tr>';
        }, 'No webhook calls yet.') + '</div>' + pager(page, j.total, r.raw));
    }).catch(fail);
  };
  function paymentDialog(id) {
    api('/admin/payments/' + id).then(function (j) {
      var p = j.payment; var g = p.gateway || {}; var s30 = j.payer30d || {};
      var links = [p.booking_id ? '<a href="#/bookings/' + esc(p.booking_id) + '">Booking</a>' : '', p.job_id ? '<a href="#/jobs/' + esc(p.job_id) + '">Job</a>' : '', p.tenancy_id ? '<a href="#/tenancies/' + esc(p.tenancy_id) + '">Tenancy</a>' : ''].filter(Boolean).join(' · ');
      var flagged = p.risk_score >= 50 && !p.reviewed_at;
      var html = (flagged ? '<div class="alert bad">Needs review (risk ' + p.risk_score + '/100). The payer cannot withdraw from their wallet until you clear it.</div>' : '') +
        kv([['Amount', '<b>' + naira(p.amount_kobo) + '</b>' + (p.fees_kobo != null ? ' <span class="faint">Paystack fee ' + naira(p.fees_kobo) + '</span>' : '')], ['Status', statusBadge(p.status)], ['Purpose', label(p.purpose)],
          ['Payer', userLink(p.user) + ' <span class="faint">' + esc(p.user && (p.user.email || p.user.phone) || '') + '</span>'],
          ['Reference', '<span class="faint">' + esc(p.reference) + '</span>' + (g.paystackId ? ' <span class="faint">Paystack #' + esc(g.paystackId) + '</span>' : '')], ['Channel', esc(p.channel || '')],
          g.cardType || g.bank ? ['Card', esc([g.brand || g.cardType, g.bin ? g.bin + '•••' : '', g.last4 ? '••' + g.last4 : '', g.expiry ? 'exp ' + g.expiry : ''].filter(Boolean).join(' '))] : null,
          g.bank ? ['Bank', esc(g.bank) + (g.country ? ' · ' + esc(g.country) : '') + (g.accountName ? ' · ' + esc(g.accountName) : '')] : null,
          g.ip ? ['Payer IP', esc(g.ip)] : null, g.customerEmail ? ['Paystack email', esc(g.customerEmail)] : null, g.gatewayResponse ? ['Gateway said', esc(g.gatewayResponse)] : null,
          ['Created', when(p.created_at)], ['Paid', when(p.paid_at)], ['Linked to', links],
          p.risk_score != null ? ['Risk', riskBadge(p) + ' ' + ((p.risk_flags || []).map(flagText).map(esc).join(', ') || '<span class="faint">No flags</span>')] : null,
          p.reviewed_at ? ['Reviewed', label(p.review_outcome) + ' · ' + when(p.reviewed_at) + (p.review_note ? '<div class="faint">' + esc(p.review_note) + '</div>' : '')] : null,
          ['Payer, last 30 days', num(s30.payments || 0) + ' payments · ' + num(s30.succeeded || 0) + ' paid · ' + num(s30.failed || 0) + ' failed · ' + naira(s30.paidKobo || 0) + ' in total']]) +
        (j.escrows.length ? '<h3>Escrow</h3>' + table(['Kind', 'Amount', 'Fee', 'Status'], j.escrows, function (e) { return '<tr><td>' + label(e.kind) + '</td><td class="num">' + naira(e.amount_kobo) + '</td><td class="num">' + naira(e.fee_kobo) + '</td><td>' + statusBadge(e.status) + '</td></tr>'; }) : '') +
        ((j.events || []).length ? '<h3>Paystack webhooks</h3>' + table(['Received', 'Event', 'Signature', 'Result'], j.events, function (e) { return '<tr><td class="num">' + when(e.received_at) + '</td><td>' + esc(e.event) + '</td><td>' + (e.signature_ok ? badge('Valid', 'ok') : badge('Rejected', 'bad')) + '</td><td>' + esc(e.outcome || '') + '</td></tr>'; }) : '') +
        ((j.walletRecent || []).length ? '<h3>Payer\'s recent wallet activity</h3>' + table(['When', 'In / out', 'Amount', 'What'], j.walletRecent, function (t) { return '<tr><td class="num">' + when(t.created_at) + '</td><td>' + (t.direction === 'credit' ? 'In' : 'Out') + '</td><td class="num">' + naira(t.amount_kobo) + '</td><td>' + esc(t.description || label(t.kind)) + '</td></tr>'; }) : '') +
        (p.status === 'pending' ? '<div class="alert warn">Still pending. If the person says they paid, re-check with Paystack: it is safe to do more than once.</div>' : '');
      var fields = flagged ? [{ name: 'outcome', label: 'Decision', type: 'select', value: 'cleared', options: [['cleared', 'Genuine: clear it (withdrawals resume)'], ['fraud', 'Fraud: keep withdrawals paused']] }, { name: 'note', label: 'What you checked', type: 'textarea', required: true, min: 5, placeholder: 'e.g. Called the payer, card matches their name' }] : undefined;
      form({ title: 'Payment', html: html, wide: true, fields: fields, confirm: flagged ? 'Save decision' : p.status === 'pending' ? 'Re-check with Paystack' : false }).then(function (v) {
        if (!v) return;
        if (flagged) return act(post('/admin/payments/' + p.id + '/review', { outcome: v.outcome, note: v.note }), v.outcome === 'fraud' ? 'Marked as fraud. Refund it from the Paystack dashboard and consider suspending the account.' : 'Cleared');
        act(post('/admin/payments/' + p.id + '/recheck'), null).then(function (x) { toast('Paystack says: ' + x.status + (x.before !== x.status ? ' (was ' + x.before + ')' : ' (no change)')); });
      });
    }).catch(function (e) { toast(e.message, true); });
  }

  // ═════════ Bookings ═════════
  var BSTATUS = ['pending_payment', 'paid', 'confirmed', 'completed', 'cancelled', 'refunded', 'expired', 'declined'];
  PAGES.bookings = function (r) {
    if (r.path[1]) return bookingDetail(r.path[1]);
    var tab = r.q.tab || 'all'; var page = Number(r.q.page || 1);
    shell('bookings', 'Bookings', 'Property inspections booked and paid for in the app.');
    api('/admin/bookings' + qs({ status: tab === 'all' ? '' : tab, q: r.q.q, page: page, limit: PAGE })).then(function (j) {
      view(tabs([['all', 'All']].concat(BSTATUS.map(function (s) { return [s, String(s).replace('_', ' ')]; })), tab, function (t) { return '/bookings?tab=' + t; }) +
        '<div class="card">' + table(['Property', 'Tenant', 'Host', 'Inspection', 'Amount', 'Status'], j.bookings, function (b) {
          return '<tr class="click" data-go="#/bookings/' + esc(b.id) + '"><td>' + esc(b.properties && b.properties.title || '—') + '<div class="faint">' + esc(b.properties && b.properties.area || '') + '</div></td><td>' + name(b.tenant) + '</td><td>' + name(b.host) + '</td><td class="num">' + when(b.scheduled_at) + '</td><td class="num">' + naira(b.amount_kobo) + '</td><td>' + statusBadge(b.status) + '</td></tr>';
        }, 'No bookings.') + '</div>' + pager(page, j.total, r.raw));
      bindGo();
    }).catch(fail);
  };
  function bookingDetail(id) {
    shell('bookings', 'Booking', '', '<a class="btn sm" href="#/bookings">← Bookings</a>');
    api('/admin/bookings/' + encodeURIComponent(id)).then(function (j) {
      var b = j.booking; var held = j.escrows.filter(function (e) { return e.status === 'held'; })[0];
      shell('bookings', 'Booking: ' + (b.properties && b.properties.title || ''), 'Inspection ' + when(b.scheduled_at), '<a class="btn sm" href="#/bookings">← Bookings</a>');
      var canCancel = !isManager() && ['pending_payment', 'paid', 'confirmed'].indexOf(b.status) >= 0, canComplete = !isManager() && ['paid', 'confirmed'].indexOf(b.status) >= 0;
      view('<div class="stack"><div class="card row between"><div class="row">' + statusBadge(b.status) + (held ? badge(naira(held.amount_kobo) + ' held in escrow', 'warn') : '') + '</div><div class="row">' +
        (j.conversationId ? '<button class="btn" data-conv="' + esc(j.conversationId) + '">Read their chat</button>' : '') +
        (canComplete ? '<button class="btn ok" id="b-complete">Mark done & pay host</button>' : '') + (canCancel ? '<button class="btn ghost-danger" id="b-cancel">Cancel' + (b.status !== 'pending_payment' ? ' & refund' : '') + '</button>' : '') + '</div></div>' +
        '<div class="grid cols-2">' + section('Details', kv([['Property', b.properties ? '<a href="#/listings/' + esc(b.properties.id) + '">' + esc(b.properties.title) + '</a>' : ''], ['Tenant', userLink(b.tenant) + ' <span class="faint">' + esc(b.tenant && b.tenant.phone || '') + '</span>'],
          ['Host', userLink(b.host) + ' <span class="faint">' + esc(b.host && b.host.phone || '') + '</span>'], ['Inspection', when(b.scheduled_at)], ['Amount', naira(b.amount_kobo)], ['Platform fee', naira(b.fee_kobo)], ['Refunded', b.refund_kobo ? naira(b.refund_kobo) : ''],
          ['Booked', when(b.created_at)], ['Confirmed', when(b.confirmed_at)], ['Completed', when(b.completed_at)], ['Cancel reason', esc(b.cancelled_reason || '')]])) +
        '<div class="stack">' + section('Payments', table(['Reference', 'Amount', 'Status'], j.payments, function (p) { return '<tr class="click" data-pay="' + esc(p.id) + '"><td class="faint">' + esc(p.reference) + '</td><td class="num">' + naira(p.amount_kobo) + '</td><td>' + statusBadge(p.status) + '</td></tr>'; }, 'No payment')) +
        section('Escrow', table(['Amount', 'Fee', 'Status', 'Since'], j.escrows, function (e) { return '<tr><td class="num">' + naira(e.amount_kobo) + '</td><td class="num">' + naira(e.fee_kobo) + '</td><td>' + statusBadge(e.status) + '</td><td class="num">' + when(e.released_at || e.created_at) + '</td></tr>'; }, 'No escrow')) +
        (j.reports.length ? section('Reports', table(['Reason', 'Status'], j.reports, function (x) { return '<tr class="click" data-go="#/reports?tab=all"><td>' + esc(x.reason) + '</td><td>' + statusBadge(x.status) + '</td></tr>'; })) : '') + '</div></div>' +
        notesBlock('booking', b.id, j.notes) + '</div>');
      bindGo(); bindNotes(); bind('[data-conv]', openConversation); bind('[data-pay]', paymentDialog);
      on('b-cancel', function () {
        var fields = [{ name: 'reason', label: 'Reason (sent to tenant and host)', type: 'textarea', required: true, min: 3 }];
        if (b.status !== 'pending_payment') fields.push({ name: 'refund', label: 'Refund to tenant (₦)', type: 'money', value: (Number(held ? held.amount_kobo : b.amount_kobo) / 100).toString(), hint: 'Full amount by default. Refunds go back through Paystack.' });
        form({ title: 'Cancel this booking', fields: fields, confirm: 'Cancel booking', danger: true }).then(function (v) { if (v) act(post('/admin/bookings/' + b.id + '/cancel', { reason: v.reason, refundKobo: v.refund == null ? undefined : v.refund }), 'Booking cancelled'); });
      });
      on('b-complete', function () { reason('Mark inspection done?', 'Why are you completing it? (audit log)', { body: 'Releases the inspection fee from escrow to the host’s wallet.', placeholder: 'e.g. Tenant confirmed by phone that the inspection happened', confirm: 'Complete & pay host' })
        .then(function (v) { if (v) act(post('/admin/bookings/' + b.id + '/complete', { reason: v.reason }), 'Booking completed'); }); });
    }).catch(fail);
  }

  // ═════════ Escrow ═════════
  PAGES.escrow = function (r) {
    var tab = r.q.tab || 'held'; var page = Number(r.q.page || 1);
    shell('escrow', 'Protected payments', 'Money held between payer and payee until an inspection, repair or stay is done (users see these as protected payments). Settle disputes here.');
    api('/admin/escrows' + qs({ status: tab, kind: r.q.kind, page: page, limit: PAGE })).then(function (j) {
      view(tabs([['held', 'Held'], ['released', 'Released'], ['refunded', 'Refunded']], tab, function (t) { return '/escrow?tab=' + t; }) +
        '<div class="card">' + table(['Since', 'Kind', 'Payer', 'Payee', 'Amount', 'Fee', 'For', ''], j.escrows, function (e) {
          var link = e.booking_id ? '<a href="#/bookings/' + esc(e.booking_id) + '">booking</a>' : e.job_id ? '<a href="#/jobs/' + esc(e.job_id) + '">job</a>' : '';
          var acts = e.status === 'held' ? '<div class="row"><button class="btn ok sm" data-erel="' + esc(e.id) + '" data-amt="' + esc(e.amount_kobo - e.fee_kobo) + '">Release</button><button class="btn ghost-danger sm" data-eref="' + esc(e.id) + '" data-amt="' + esc(e.amount_kobo) + '">Refund</button></div>' : statusBadge(e.status);
          return '<tr><td class="num">' + when(e.created_at) + '<div class="faint">' + ago(e.created_at) + '</div></td><td>' + label(e.kind) + '</td><td>' + userLink(e.payer) + '</td><td>' + userLink(e.payee) + '</td><td class="num"><b>' + naira(e.amount_kobo) + '</b></td><td class="num">' + naira(e.fee_kobo) + '</td><td>' + link + '</td><td>' + acts + '</td></tr>';
        }, 'Nothing here.') + '</div>' + pager(page, j.total, r.raw));
      bind('[data-erel]', function (id, el) { reason('Release to payee?', 'Reason (audit log)', { body: naira(el.dataset.amt) + ' (after fee) goes to the payee’s wallet.', confirm: 'Release' }).then(function (v) { if (v) act(post('/admin/escrows/' + id + '/release', { reason: v.reason }), 'Escrow released'); }); });
      bind('[data-eref]', function (id, el) {
        form({ title: 'Refund the payer', body: 'Refunds go back through Paystack to their card or bank.', fields: [{ name: 'amount', label: 'Amount (₦)', type: 'money', value: (Number(el.dataset.amt) / 100).toString(), required: true }, { name: 'reason', label: 'Reason (sent to the payer)', type: 'textarea', required: true, min: 3 }], confirm: 'Refund', danger: true })
          .then(function (v) { if (v) act(post('/admin/escrows/' + id + '/refund', { amountKobo: v.amount, reason: v.reason }), 'Refund started'); });
      });
    }).catch(fail);
  };

  // ═════════ Withdrawals ═════════
  PAGES.withdrawals = function (r) {
    var tab = r.q.tab || 'pending'; var page = Number(r.q.page || 1);
    shell('withdrawals', 'Withdrawals', 'Payouts from user wallets to their banks. Resolve ones stuck at pending.');
    api('/admin/withdrawals' + qs({ status: tab === 'all' ? '' : tab, page: page, limit: PAGE })).then(function (j) {
      view(tabs([['pending', 'Pending'], ['success', 'Sent'], ['failed', 'Failed'], ['reversed', 'Reversed'], ['all', 'All']], tab, function (t) { return '/withdrawals?tab=' + t; }) +
        '<div class="card">' + table(['Requested', 'User', 'Amount', 'Bank', 'Reference', 'Status'], j.withdrawals, function (w) {
          var acts = w.status === 'pending' ? '<div class="row">' + statusBadge(w.status) + '<button class="btn sm" data-wok="' + esc(w.id) + '">Mark sent</button><button class="btn ghost-danger sm" data-wno="' + esc(w.id) + '">Failed: refund wallet</button></div>' : statusBadge(w.status);
          return '<tr><td class="num">' + when(w.created_at) + '<div class="faint">' + ago(w.created_at) + '</div></td><td>' + userLink(w.user) + '</td><td class="num"><b>' + naira(w.amount_kobo) + '</b></td><td>' + (w.bank ? esc(w.bank.bank_name || '') + '<div class="faint">' + esc(w.bank.account_number + ' · ' + w.bank.account_name) + '</div>' : '—') + '</td><td class="faint">' + esc(w.reference) + '</td><td>' + acts + '</td></tr>';
        }, 'Nothing here.') + '</div>' + pager(page, j.total, r.raw) + '<p class="faint">Check the transfer in the Paystack dashboard before resolving by hand. “Failed” puts the money back in the user’s wallet.</p>');
      bind('[data-wok]', function (id) { reason('Mark as sent?', 'How did you confirm it? (audit log)', { placeholder: 'e.g. Paystack shows transfer successful', confirm: 'Mark sent' }).then(function (v) { if (v) act(post('/admin/withdrawals/' + id + '/resolve', { outcome: 'success', reason: v.reason }), 'Marked as sent'); }); });
      bind('[data-wno]', function (id) { reason('Mark as failed?', 'Reason (sent to the user)', { body: 'The amount goes back into their wallet.', confirm: 'Mark failed', danger: true }).then(function (v) { if (v) act(post('/admin/withdrawals/' + id + '/resolve', { outcome: 'failed', reason: v.reason }), 'Marked failed, wallet refunded'); }); });
    }).catch(fail);
  };

  // ═════════ Subscriptions & plans ═════════
  PAGES.subscriptions = function (r) {
    var tab = r.q.tab || 'active'; var page = Number(r.q.page || 1);
    shell('subscriptions', 'Subscriptions & plans', 'Plans for every role (agents, landlords, property managers, developers, investors, shortlet hosts, artisans): who is on what, and what each plan costs.', '<button class="btn sm primary" id="plan-new">New plan</button>');
    Promise.all([api('/admin/plans'), api('/admin/subscriptions' + qs({ status: tab === 'all' ? '' : tab, page: page, limit: PAGE }))]).then(function (res) {
      var plans = res[0].plans, j = res[1];
      var AUD = { agent: 'Agents', landlord: 'Landlords', manager: 'Property managers', developer: 'Developers', investor: 'Investors', host: 'Shortlet hosts', artisan: 'Artisans', tenant: 'Tenants' };
      var capText = function (p) {
        var l = p.limits || {}; var out = [];
        if (l.listings != null || (p.audience === 'agent' && p.listing_limit != null)) out.push((l.listings != null ? l.listings : p.listing_limit) + ' listings');
        if (l.properties != null) out.push(l.properties + ' properties');
        if (l.units != null) out.push(l.units + ' units' + (l.extraUnitKobo ? ' (+' + naira(l.extraUnitKobo) + '/unit)' : ''));
        if (l.projects != null) out.push(l.projects + ' projects');
        if (l.seats != null) out.push(l.seats + ' seats');
        if (p.commission_pct != null) out.push(p.commission_pct + '% commission');
        return out.length ? out.join(' · ') : (p.contact_sales ? 'Custom' : 'No limits');
      };
      view(section('Plans', table(['Plan', 'For', 'Monthly', 'Yearly', 'Includes', 'Active subscribers', 'Status', ''], plans, function (p) {
        var yearly = p.yearly_price_kobo != null ? p.yearly_price_kobo : p.price_kobo * 10;
        return '<tr><td><b>' + esc(p.name) + '</b>' + (p.code ? '<div class="faint">' + esc(p.code) + '</div>' : '') + '</td><td>' + esc(AUD[p.audience] || p.audience || 'Agents') + '</td><td class="num">' + (p.contact_sales ? 'Custom' : Number(p.price_kobo) === 0 ? 'Free' : naira(p.price_kobo)) +
          '</td><td class="num">' + (p.contact_sales || Number(p.price_kobo) === 0 ? '–' : naira(yearly)) + '</td><td>' + esc(capText(p)) + '</td><td class="num">' + esc(p.activeSubscribers) + '</td><td>' + (p.active ? badge('On sale', 'ok') : badge('Hidden', 'grey')) + '</td><td><button class="btn sm" data-plan="' + esc(p.id) + '">Edit</button></td></tr>';
      })) + '<h2 class="section-title">Subscriptions</h2>' + tabs([['active', 'Active'], ['pending', 'Pending'], ['expired', 'Expired'], ['cancelled', 'Cancelled'], ['all', 'All']], tab, function (t) { return '/subscriptions?tab=' + t; }) +
        '<div class="card">' + table(['Subscriber', 'Plan', 'Status', 'Started', 'Expires', ''], j.subscriptions, function (s) {
          var acts = ['active', 'pending', 'expired'].indexOf(s.status) >= 0 ? '<div class="row"><button class="btn sm" data-sext="' + esc(s.id) + '">Extend</button>' + (s.status !== 'expired' ? '<button class="btn ghost-danger sm" data-scan="' + esc(s.id) + '">Cancel</button>' : '') + '</div>' : '';
          return '<tr><td>' + userLink(s.agent) + '<div class="faint">' + label(s.agent && s.agent.role) + '</div></td><td>' + esc(s.subscription_plans && s.subscription_plans.name || '') + '<div class="faint">' + esc(s.billing_cycle || '') + '</div></td><td>' + statusBadge(s.status) + '</td><td class="num">' + day(s.starts_at) + '</td><td class="num">' + day(s.expires_at) + '</td><td>' + acts + '</td></tr>';
        }, 'Nothing here.') + '</div>' + pager(page, j.total, r.raw));
      var planForm = function (p) {
        p = p || {}; var l = p.limits || {};
        var num = function (v) { return v == null ? '' : String(v); };
        form({ title: p.id ? 'Edit ' + p.name : 'New plan', body: p.id ? 'Price changes apply to new purchases and renewals. Blank limits = unlimited.' : 'Blank limits = unlimited.', fields: [
          { name: 'name', label: 'Name', value: p.name, required: true },
          { name: 'audience', label: 'For', type: 'select', value: p.audience || 'agent', options: Object.keys(AUD).map(function (k) { return [k, AUD[k]]; }) },
          { name: 'description', label: 'Short description', value: p.description || '' },
          { name: 'price', label: 'Monthly price (₦, 0 = free)', type: 'money', value: p.price_kobo != null ? String(p.price_kobo / 100) : '', required: true },
          { name: 'yearly', label: 'Yearly price (₦, blank = 10 × monthly)', type: 'money', value: p.yearly_price_kobo != null ? String(p.yearly_price_kobo / 100) : '' },
          { name: 'intervalDays', label: 'Monthly period (days)', type: 'number', value: p.interval_days || 30, required: true },
          { name: 'listings', label: 'Active listings (agents)', type: 'number', value: num(l.listings != null ? l.listings : p.listing_limit) },
          { name: 'properties', label: 'Properties (landlords)', type: 'number', value: num(l.properties) },
          { name: 'units', label: 'Units (landlord free plan, property managers)', type: 'number', value: num(l.units) },
          { name: 'extraUnit', label: 'Extra unit price (₦ per unit per month, managers)', type: 'money', value: l.extraUnitKobo ? String(l.extraUnitKobo / 100) : '' },
          { name: 'projects', label: 'Published projects (developers)', type: 'number', value: num(l.projects) },
          { name: 'seats', label: 'Team seats', type: 'number', value: num(l.seats) },
          { name: 'promoCredits', label: 'Listing boosts included every month', type: 'number', value: num(l.promoCredits) },
          { name: 'commission', label: 'Booking commission % (shortlet hosts)', type: 'number', value: num(p.commission_pct) },
          { name: 'features', label: 'What it includes (one per line)', type: 'textarea', value: (p.features || []).join('\n') },
          { name: 'analytics', label: 'Analytics', type: 'select', value: p.analytics || 'basic', options: [['basic', 'Basic'], ['full', 'Full']] },
          { name: 'priority', label: 'Priority support', type: 'checkbox', value: !!p.priority_support },
          { name: 'contactSales', label: 'Enterprise: "Talk to us" instead of checkout', type: 'checkbox', value: !!p.contact_sales },
          { name: 'active', label: 'On sale in the app and website', type: 'checkbox', value: p.active !== false }], confirm: 'Save' })
          .then(function (v) {
            if (!v) return;
            var n = function (x) { return x === '' || x == null || isNaN(Number(x)) ? undefined : Number(x); };
            var limits = {}; var put = function (k, x) { if (x != null) limits[k] = x; };
            put('listings', n(v.listings)); put('properties', n(v.properties)); put('units', n(v.units)); put('projects', n(v.projects)); put('seats', n(v.seats)); put('promoCredits', n(v.promoCredits));
            if (n(v.extraUnit)) limits.extraUnitKobo = n(v.extraUnit); // money fields arrive in kobo
            var body = { name: v.name, audience: v.audience, description: v.description || null, priceKobo: v.price, yearlyPriceKobo: v.yearly == null || v.yearly === '' ? null : v.yearly,
              intervalDays: v.intervalDays, listingLimit: limits.listings == null ? null : limits.listings, limits: limits,
              features: String(v.features || '').split('\n').map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 12),
              commissionPct: n(v.commission) == null ? null : n(v.commission), analytics: v.analytics, prioritySupport: !!v.priority, contactSales: !!v.contactSales, active: !!v.active };
            act(p.id ? api('/admin/plans/' + p.id, { method: 'PATCH', body: body }) : post('/admin/plans', body), 'Plan saved');
          });
      };
      on('plan-new', function () { planForm(); });
      bind('[data-plan]', function (id) { planForm(plans.filter(function (p) { return p.id === id; })[0]); });
      bind('[data-sext]', function (id) { form({ title: 'Extend subscription', fields: [{ name: 'days', label: 'Days to add', type: 'number', value: 30, required: true }, { name: 'reason', label: 'Reason (audit log)', type: 'textarea', required: true, min: 3 }], confirm: 'Extend' })
        .then(function (v) { if (v) act(post('/admin/subscriptions/' + id + '/extend', { days: v.days, reason: v.reason }), 'Subscription extended'); }); });
      bind('[data-scan]', function (id) { reason('Cancel subscription', 'Reason (sent to the subscriber)', { body: 'Their plan stops now. No refund is made automatically.', confirm: 'Cancel plan', danger: true }).then(function (v) { if (v) act(post('/admin/subscriptions/' + id + '/cancel', { reason: v.reason }), 'Subscription cancelled'); }); });
    }).catch(fail);
  };

  // ═════════ Promotions (migration 047) ═════════
  PAGES.promotions = function (r) {
    var tab = r.q.tab || 'active'; var page = Number(r.q.page || 1);
    shell('promotions', 'Promotions', 'Boosts, featured and premium listings, homepage spotlight, area top, developer campaigns and featured artisans. Every placement is labelled Sponsored.');
    Promise.all([api('/admin/promotion-products'), api('/admin/promotions' + qs({ status: tab === 'all' ? '' : tab, page: page, limit: PAGE }))]).then(function (res) {
      var products = res[0].products, j = res[1];
      var FOR = { listing: 'Listings', project: 'Developer projects', artisan: 'Artisans' };
      view(section('Products', table(['Product', 'For', 'Price', 'Runs', 'Status', ''], products, function (p) {
        return '<tr><td><b>' + esc(p.name) + '</b><div class="faint">' + esc(p.description || '') + '</div></td><td>' + esc(FOR[p.target] || p.target) + '</td><td class="num">' + (p.contact_sales ? 'Custom' : naira(p.price_kobo)) +
          '</td><td>' + (p.kind === 'credits' ? esc(p.credits) + ' boosts' : esc(p.duration_days) + ' days') + (p.on_homepage ? ' · homepage' : '') + '</td><td>' + (p.active ? badge('On sale', 'ok') : badge('Hidden', 'grey')) +
          '</td><td><button class="btn sm" data-pp="' + esc(p.id) + '">Edit</button></td></tr>';
      })) + '<h2 class="section-title">Bought</h2>' + tabs([['active', 'Active'], ['pending', 'Awaiting payment'], ['expired', 'Ended'], ['cancelled', 'Cancelled'], ['all', 'All']], tab, function (t) { return '/promotions?tab=' + t; }) +
        '<div class="card">' + table(['Buyer', 'Promotion', 'Paid with', 'Runs', 'Status', ''], j.promotions, function (x) {
          var pr = x.promotion_products || {};
          return '<tr><td>' + userLink(x.buyer) + '</td><td>' + esc(pr.name || '') + (x.area ? '<div class="faint">' + esc(x.area) + '</div>' : '') + '</td><td>' + esc(x.paid_with) + (x.price_kobo ? ' · ' + naira(x.price_kobo) : '') +
            '</td><td class="num">' + day(x.starts_at) + ' → ' + day(x.ends_at) + '</td><td>' + statusBadge(x.status) + '</td><td>' + (x.status === 'active' || x.status === 'pending' ? '<button class="btn ghost-danger sm" data-pstop="' + esc(x.id) + '">Stop</button>' : '') + '</td></tr>';
        }, 'Nothing here.') + '</div>' + pager(page, j.total, r.raw));
      bind('[data-pp]', function (id) {
        var p = products.filter(function (x) { return x.id === id; })[0];
        form({ title: 'Edit ' + p.name, fields: [{ name: 'name', label: 'Name', value: p.name, required: true }, { name: 'description', label: 'Description', value: p.description || '' },
          { name: 'price', label: 'Price (₦)', type: 'money', value: String(p.price_kobo / 100), required: true },
          { name: 'days', label: 'Runs for (days)', type: 'number', value: p.duration_days }, { name: 'credits', label: 'Boosts in the pack (packs only)', type: 'number', value: p.credits },
          { name: 'rank', label: 'Rank (higher shows first)', type: 'number', value: p.rank }, { name: 'home', label: 'Shown on the homepage', type: 'checkbox', value: !!p.on_homepage },
          { name: 'sales', label: '"Talk to us" instead of checkout', type: 'checkbox', value: !!p.contact_sales }, { name: 'active', label: 'On sale', type: 'checkbox', value: !!p.active }], confirm: 'Save' })
          .then(function (v) { if (v) act(api('/admin/promotion-products/' + id, { method: 'PATCH', body: { name: v.name, description: v.description || null, priceKobo: v.price, durationDays: v.days, credits: v.credits, rank: v.rank, onHomepage: !!v.home, contactSales: !!v.sales, active: !!v.active } }), 'Saved'); });
      });
      bind('[data-pstop]', function (id) { reason('Stop promotion', 'Reason (sent to the buyer)', { body: 'It stops now. No refund is made automatically.', confirm: 'Stop', danger: true }).then(function (v) { if (v) act(post('/admin/promotions/' + id + '/cancel', { reason: v.reason }), 'Promotion stopped'); }); });
    }).catch(fail);
  };

  // ═════════ Trust reviews (migration 048) ═════════
  // ═════════ Fees & commissions ═════════
  // Every way RentCreeb earns: the rates edited here, plus plans, ads and the ID check fee, which have their own pages.
  PAGES.fees = function () {
    shell('fees', 'Fees & commissions', 'RentCreeb\u2019s share of every income source. Changes apply to new transactions only.');
    api('/admin/fees').then(function (j) {
      // Each fee is a percentage of something or a flat amount (f.text: "12% of the stay" / "₦5,000 per booking").
      var def = function (f) { return f['default'].text; };
      var row = function (f) {
        return '<tr><td><b>' + esc(f.label) + '</b><br><span class="faint">' + esc(f.about) + '</span></td>' +
          '<td><b>' + esc(f.text) + '</b>' + (f.value ? '' : ' ' + badge('Off', 'grey')) + (f.modes.length > 1 ? '<br><span class="faint">' + (f.mode === 'pct' ? 'Percentage' : 'Flat amount') + '</span>' : '') + '</td>' +
          '<td>' + (f.source !== 'Default' ? badge(f.source, 'ok') + (f.custom ? '<br><span class="faint">Default: ' + esc(def(f)) + '</span>' : '') : '<span class="faint">Default</span>') + '</td>' +
          '<td class="num"><button class="btn sm" data-fee="' + esc(f.key) + '">Edit</button>' + (f.custom && f.source === 'Changed by admin' ? ' <button class="btn sm ghost" data-reset="' + esc(f.key) + '">Reset</button>' : '') + '</td></tr>';
      };
      var pct = j.fees.filter(function (f) { return f.group === 'commission'; }), flat = j.fees.filter(function (f) { return f.group !== 'commission'; });
      var cols = ['Income source', 'RentCreeb takes', 'Source', ''];
      var hostPlans = j.plans.filter(function (p) { return p.audience === 'host'; });
      var byAud = {}; j.plans.filter(function (p) { return p.active; }).forEach(function (p) { (byAud[p.audience] = byAud[p.audience] || []).push(p); });
      var range = function (ps) {
        var paid = ps.filter(function (p) { return Number(p.price_kobo) > 0; }).map(function (p) { return Number(p.price_kobo); });
        return paid.length ? naira(Math.min.apply(null, paid)) + (paid.length > 1 ? ' – ' + naira(Math.max.apply(null, paid)) : '') + ' / month' : 'Free only';
      };
      view('<div class="stack">' +
        '<div class="alert info">A new rate applies from the next payment. Bookings, jobs and deals already paid keep the rate they started with. Every change is recorded in the audit log.</div>' +
        section('Commissions', table(cols, pct, row)) +
        section('Other fees', table(cols, flat, row)) +
        '<h2 class="section-title">Set on other pages</h2><div class="grid cols-2">' +
        section('ID check fee', kv([['RentCreeb fee per check', j.idCheckFeeKobo == null ? '<span class="faint">unavailable</span>' : '<b>' + esc(naira(j.idCheckFeeKobo)) + '</b> on top of the provider\u2019s price']]) +
          '<div class="row" style="justify-content:flex-end"><a class="btn" href="#/controls?tab=pricing">Edit in Control centre</a></div>') +
        section('Shortlet host plans', table(['Host plan', 'Commission', 'Price'], hostPlans, function (p) {
          return '<tr><td>' + esc(p.name) + (p.active ? '' : ' ' + badge('Inactive', 'grey')) + '</td><td class="num">' + (p.commission_pct == null ? '<span class="faint">default</span>' : '<b>' + esc(p.commission_pct) + '%</b>') + '</td><td class="num">' + (Number(p.price_kobo) ? esc(naira(p.price_kobo)) : 'Free') + '</td></tr>';
        }, 'No host plans') + '<div class="row" style="justify-content:flex-end"><a class="btn" href="#/subscriptions">Edit host plans</a></div>') +
        section('Subscription plans', table(['Audience', 'Active plans', 'Price'], Object.keys(byAud), function (a) {
          return '<tr><td>' + esc(label(a)) + '</td><td class="num">' + byAud[a].length + '</td><td class="num">' + esc(range(byAud[a])) + '</td></tr>';
        }, 'No plans') + '<div class="row" style="justify-content:flex-end"><a class="btn" href="#/subscriptions">Edit plans</a></div>') +
        section('Ads & promotions', table(['Product', 'Price', 'Length'], j.products, function (p) {
          return '<tr><td>' + esc(p.name) + ' <span class="faint">' + esc(label(p.target)) + '</span>' + (p.active ? '' : ' ' + badge('Inactive', 'grey')) + '</td><td class="num">' + (p.contact_sales ? 'Contact sales' : '<b>' + esc(naira(p.price_kobo)) + '</b>') + '</td><td class="num">' + (p.credits ? p.credits + ' credits' : p.duration_days ? p.duration_days + ' days' : '—') + '</td></tr>';
        }, 'No products') + '<div class="row" style="justify-content:flex-end"><a class="btn" href="#/promotions">Edit ads</a></div>') +
        '</div></div>');
      var byKey = {}; j.fees.forEach(function (f) { byKey[f.key] = f; });
      var save = function (values, msg) { return act(api('/admin/fees', { method: 'PUT', body: { values: values } }), msg).then(function () { PAGES.fees(); }).catch(function () {}); };
      bind('[data-fee]', function (k) {
        var f = byKey[k];
        var both = f.modes.length > 1;
        var fields = [];
        if (both) fields.push({ name: 'mode', label: 'Type', type: 'select', value: f.mode, options: [['pct', 'Percentage (' + f.pctOf + ')'], ['flat', 'Flat amount (' + f.flatPer + ')']] });
        fields.push({ name: 'v', label: both ? 'Amount: % for a percentage, ₦ for a flat amount' : 'Amount (₦ ' + f.flatPer + ')', type: 'number', value: String(f.value), required: true,
          hint: (both ? 'Percentage: 0 to ' + f.pctMax + '%. Flat: ₦0 to ₦' + Number(f.flatMax).toLocaleString('en-NG') + '. ' : 'Up to ₦' + Number(f.flatMax).toLocaleString('en-NG') + '. ') + 'Default: ' + def(f) + '. Enter 0 to switch it off.' });
        form({ title: f.label, body: f.about, fields: fields, confirm: 'Save' }).then(function (v) {
          if (!v) return;
          var mode = both ? v.mode : f.modes[0];
          var n = Number(v.v), max = mode === 'pct' ? f.pctMax : f.flatMax;
          if (!isFinite(n) || n < 0 || n > max) return toast(mode === 'pct' ? 'Enter a percentage from 0 to ' + max : 'Enter an amount from ₦0 to ₦' + Number(max).toLocaleString('en-NG'), true);
          var o = {}; o[k] = { mode: mode, value: n }; save(o, f.label + ' saved');
        });
      });
      bind('[data-reset]', function (k) {
        var f = byKey[k]; var o = {}; o[k] = null;
        save(o, f.label + ' back to the default (' + def(f) + ')');
      });
    }).catch(fail);
  };

  PAGES.trust = function () {
    shell('trust', 'Trust reviews', 'Business verification and listing authority waiting for a decision, and recording property inspections. Badges say only what was checked.', '<button class="btn sm primary" id="inspect-new">Record an inspection</button>');
    api('/admin/trust/queue').then(function (j) {
      var BASIS = { owner: 'Owner', agent_mandate: 'Agent with owner’s mandate', manager_contract: 'Manager under contract' };
      view(section('Business verification', table(['Person', 'Role', 'Business', 'Their note', ''], j.business, function (p) {
          return '<tr><td>' + userLink(p) + '</td><td>' + esc(label(p.role)) + '</td><td>' + esc(p.agency_name || '–') + '</td><td>' + esc(p.business_note || '') + '</td><td><div class="row"><a class="btn sm" href="#/users/' + esc(p.id) + '">Documents</a><button class="btn sm primary" data-biz="' + esc(p.id) + '" data-d="verified">Verify</button><button class="btn ghost-danger sm" data-biz="' + esc(p.id) + '" data-d="rejected">Reject</button></div></td></tr>';
        }, 'Nothing waiting.')) +
        section('Listing authority', table(['Listing', 'Lister', 'Basis', 'Their note', ''], j.authority, function (p) {
          return '<tr><td><a href="#/properties/' + esc(p.id) + '">' + esc(p.title) + '</a><div class="faint">' + esc(p.area || '') + '</div></td><td>' + userLink(p.owner) + '</td><td>' + esc(BASIS[p.authority_basis] || p.authority_basis || '') + '</td><td>' + esc(p.authority_note || '') +
            '</td><td><div class="row"><a class="btn sm" href="#/properties/' + esc(p.id) + '">Documents</a><button class="btn sm primary" data-auth="' + esc(p.id) + '" data-d="reviewed">Mark reviewed</button><button class="btn ghost-danger sm" data-auth="' + esc(p.id) + '" data-d="rejected">Reject</button></div></td></tr>';
        }, 'Nothing waiting.')));
      var decide = function (url, d, what) {
        form({ title: d === 'rejected' ? 'Reject ' + what : 'Approve ' + what, body: d === 'rejected' ? 'Sent to them.' : 'Say exactly what you checked; it is shown with the badge.', fields: [{ name: 'note', label: d === 'rejected' ? 'Reason' : 'What was checked (e.g. "CAC RC 1234567, director matches ID")', type: 'textarea', required: true, min: 3 }], confirm: 'Save', danger: d === 'rejected' })
          .then(function (v) { if (v) act(post(url, { decision: d, note: v.note }), 'Saved'); });
      };
      bind('[data-biz]', function (id, el) { decide('/admin/trust/business/' + id, el.getAttribute('data-d'), 'business verification'); });
      bind('[data-auth]', function (id, el) { decide('/admin/trust/listings/' + id + '/authority', el.getAttribute('data-d'), 'listing authority'); });
    }).catch(fail);
    on('inspect-new', function () {
      form({ title: 'Record a property inspection', body: 'Date, scope and findings are shown together on the listing.', fields: [
        { name: 'id', label: 'Listing ID', required: true }, { name: 'date', label: 'Inspection date (YYYY-MM-DD)', required: true },
        { name: 'scope', label: 'Scope (what was checked)', type: 'textarea', required: true, min: 5 }, { name: 'findings', label: 'Findings', type: 'textarea' },
        { name: 'clear', label: 'Remove the inspection from this listing instead', type: 'checkbox' }], confirm: 'Save' })
        .then(function (v) { if (v) act(post('/admin/trust/listings/' + String(v.id).trim() + '/inspection', { date: v.date, scope: v.scope, findings: v.findings || undefined, clear: !!v.clear }), 'Inspection saved'); });
    });
  };

  // ═════════ Partners & referrals (migration 050) ═════════
  PAGES.partners = function () {
    shell('partners', 'Partners & referrals', 'Vetted partner services shown to users (moving, cleaning, internet, insurance, legal…) and referral rewards. Only add partners you have checked and contracted.', '<button class="btn sm primary" id="partner-new">Add partner</button>');
    var CATS = [['moving', 'Moving'], ['cleaning', 'Cleaning'], ['internet', 'Internet'], ['insurance', 'Insurance'], ['legal', 'Legal'], ['valuation', 'Valuation'], ['furniture', 'Furniture'], ['security', 'Security'], ['materials', 'Materials & hardware (artisans)'], ['finance', 'Finance (artisans)'], ['training', 'Training (artisans)'], ['health', 'Health cover (artisans)'], ['mortgage', 'Mortgage'], ['other', 'Other']];
    Promise.all([api('/admin/partners'), api('/admin/referrals')]).then(function (res) {
      var partners = res[0].partners, refs = res[1].referrals;
      view(section('Partners', table(['Partner', 'Category', 'Cities', 'Offer', 'Enquiries (90 days)', 'Status', ''], partners, function (p) {
          return '<tr><td><b>' + esc(p.name) + '</b><div class="faint">' + esc(p.email || p.phone || '') + '</div></td><td>' + esc(p.category) + '</td><td>' + esc((p.cities || []).join(', ') || 'Everywhere') + '</td><td>' + esc(p.offer || '') + '</td><td class="num">' + esc(p.leads90d) + '</td><td>' + (p.active ? badge('Shown', 'ok') : badge('Hidden', 'grey')) + '</td><td><button class="btn sm" data-partner="' + esc(p.id) + '">Edit</button></td></tr>';
        }, 'No partners yet.')) +
        section('Referrals', table(['Referrer', 'Joined', 'Status', 'Credits', 'When'], refs, function (x) {
          return '<tr><td>' + userLink(x.referrer) + '</td><td>' + userLink(x.referee) + '</td><td>' + statusBadge(x.status) + '</td><td class="num">' + esc(x.reward_credits) + '</td><td class="num">' + day(x.created_at) + '</td></tr>';
        }, 'No referrals yet.')));
      var pform = function (p) {
        p = p || {};
        form({ title: p.id ? 'Edit ' + p.name : 'Add partner', fields: [
          { name: 'name', label: 'Name', value: p.name, required: true }, { name: 'category', label: 'Category', type: 'select', value: p.category || 'moving', options: CATS },
          { name: 'description', label: 'What they do', type: 'textarea', value: p.description || '' }, { name: 'offer', label: 'Offer for RentCreeb users', value: p.offer || '' },
          { name: 'website', label: 'Website (https://…)', value: p.website || '' }, { name: 'email', label: 'Email for enquiries', value: p.email || '' }, { name: 'phone', label: 'Phone', value: p.phone || '' },
          { name: 'logoUrl', label: 'Logo URL', value: p.logo_url || '' }, { name: 'cities', label: 'Cities (comma separated, blank = everywhere)', value: (p.cities || []).join(', ') },
          { name: 'artisansOnly', label: 'Artisans only (suppliers, finance, training)', type: 'checkbox', value: p.audience === 'artisans' },
          { name: 'active', label: 'Show to users', type: 'checkbox', value: p.active !== false }], confirm: 'Save' })
          .then(function (v) {
            if (!v) return;
            var body = { name: v.name, category: v.category, description: v.description || null, offer: v.offer || null, website: v.website || null, email: v.email || null, phone: v.phone || null, logoUrl: v.logoUrl || null,
              cities: String(v.cities || '').split(',').map(function (c) { return c.trim(); }).filter(Boolean), active: !!v.active, audience: v.artisansOnly ? 'artisans' : 'everyone' };
            act(p.id ? api('/admin/partners/' + p.id, { method: 'PATCH', body: body }) : post('/admin/partners', body), 'Partner saved');
          });
      };
      on('partner-new', function () { pform(); });
      bind('[data-partner]', function (id) { pform(partners.filter(function (x) { return x.id === id; })[0]); });
    }).catch(fail);
  };

  // ═════════ KPI dashboard (master plan §23) ═════════

  // ───────── Artisan marketplace (migration 051) ─────────
  var DISPUTE_LABEL = { poor_workmanship: 'Poor workmanship', incomplete_work: 'Incomplete work', property_damage: 'Property damage', unauthorised_charges: 'Unauthorised charges', no_show: 'No-show', delays: 'Delays',
    wrong_materials: 'Wrong materials', misrepresentation: 'Misrepresentation', payment: 'Payment', conduct: 'Conduct', safety: 'Safety incident', fraud: 'Suspected fraud', other: 'Other' };
  /** Everyday artisan moderation: credentials (professional verification), disputes, flagged job reviews. */
  PAGES['artisan-queue'] = function (r) {
    var tab = r.q.tab || 'credentials';
    shell('artisan-queue', 'Artisan reviews', 'Verify credentials (this clears artisans for safety-critical work), decide disputes on the evidence, and moderate reported reviews. Every decision is audited.');
    var head = tabs([['credentials', 'Credentials'], ['disputes', 'Disputes'], ['reviews', 'Reported reviews']], tab, function (t) { return '/artisan-queue?tab=' + t; });
    if (tab === 'credentials') return api('/admin/artisan-credentials?status=' + (r.q.status || 'pending')).then(function (j) {
      var list = j.credentials || [];
      view(head + tabs([['pending', 'Waiting'], ['verified', 'Verified'], ['rejected', 'Sent back'], ['expired', 'Expired']], r.q.status || 'pending', function (t) { return '/artisan-queue?tab=credentials&status=' + t; }) +
        section('Credentials', table(['Artisan', 'Credential', 'Covers', 'Expires', 'Status', ''], list, function (c) {
          return '<tr><td>' + userLink(c.artisan) + '</td><td><b>' + esc(c.title) + '</b><div class="faint">' + esc(c.kind) + (c.issuer ? ' · ' + esc(c.issuer) : '') + (c.number ? ' · ' + esc(c.number) : '') + '</div></td><td>' + esc((c.category_codes || []).join(', ') || '—') +
            '</td><td class="num">' + esc(c.expires_on || '—') + '</td><td>' + statusBadge(c.status) + '</td><td class="row">' + (c.storage_path !== null ? '<button class="btn sm" data-cview="' + esc(c.id) + '">View</button>' : '') +
            (c.status === 'pending' ? '<button class="btn sm ok" data-cok="' + esc(c.id) + '">Verify</button><button class="btn sm ghost-danger" data-cno="' + esc(c.id) + '">Send back</button>' : '') + '</td></tr>';
        }, 'Nothing waiting.')));
      bind('[data-cview]', function (id) { api('/admin/artisan-credentials/' + id + '/url').then(function (x) { window.open(x.url, '_blank', 'noopener'); }).catch(fail); });
      bind('[data-cok]', function (id) {
        var c = list.filter(function (x) { return x.id === id; })[0] || {};
        form({ title: 'Verify credential', body: 'Only verify a document you have checked with the issuer or registry. Listing services here clears the artisan to quote on that safety-critical work.', fields: [
          { name: 'cats', label: 'Safety-critical services it covers (codes, comma separated; blank = none)', value: (c.category_codes || []).join(', ') }], confirm: 'Verify' })
          .then(function (v) { if (v) act(post('/admin/artisan-credentials/' + id + '/decision', { approve: true, categoryCodes: String(v.cats || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean) }), 'Credential verified'); });
      });
      bind('[data-cno]', function (id) { reason('Send credential back', 'What needs fixing? (sent to the artisan)').then(function (m) { if (m) act(post('/admin/artisan-credentials/' + id + '/decision', { approve: false, reason: m.reason }), 'Sent back'); }); });
    }).catch(fail);
    if (tab === 'disputes') return api('/admin/disputes?status=' + (r.q.status || 'active')).then(function (j) {
      var list = j.disputes || [];
      view(head + tabs([['active', 'Open'], ['resolved', 'Decided'], ['all', 'All']], r.q.status || 'active', function (t) { return '/artisan-queue?tab=disputes&status=' + t; }) +
        (list.length ? list.map(function (d) {
          var ev = (d.job_dispute_evidence || []).map(function (e) { return e.url ? '<a target="_blank" rel="noopener" href="' + esc(safeUrl(e.url) || '#') + '">' + esc(e.kind) + '</a>' : esc(e.note || e.kind); }).join(' · ');
          var held = d.escrow && d.escrow.status === 'held';
          return '<div class="card stack"><div class="row between"><div><h3>' + esc(DISPUTE_LABEL[d.category] || d.category) + ' · ' + esc((d.jobs || {}).title || '') + '</h3><div class="faint">Opened by ' + userLink(d.opener) + ' · ' + ago(d.created_at) +
            (d.overdue ? ' · ' + badge('response overdue', 'bad') : '') + '</div></div><div class="row">' + statusBadge(d.status) + (d.escrow ? badge((held ? 'Held ' : 'Payment ' + d.escrow.status + ' ') + naira(d.escrow.amount_kobo), held ? 'warn' : 'grey') : badge('No protected payment', 'grey')) + '</div></div>' +
            kv([['Complaint', esc(d.description)], ['Response', esc(d.response || '— (none yet)')], ['Mediation asked', d.mediation_requested ? 'Yes' : 'No'], ['Evidence', ev || '—'], d.appeal_reason ? ['Appeal', esc(d.appeal_reason)] : null, d.resolution ? ['Decision', esc(d.resolution) + ' · ' + esc(d.resolution_note || '') + (d.refund_kobo ? ' · refunded ' + naira(d.refund_kobo) : '')] : null]) +
            (['resolved', 'closed'].indexOf(d.status) < 0 ? '<div class="row"><a class="btn sm" href="#/jobs?q=' + esc(d.job_id) + '">Open job</a><button class="btn sm" data-dclose="' + esc(d.id) + '">Close without decision</button><button class="btn sm ok" data-dres="' + esc(d.id) + '">Decide</button></div>' : '') + '</div>';
        }).join('') : section('Disputes', '<p class="faint">No disputes here.</p>')));
      bind('[data-dres]', function (id) {
        var d = list.filter(function (x) { return x.id === id; })[0] || {};
        form({ title: 'Decide dispute', body: 'Completion releases the held payment to the artisan; partial refund returns the amount to the payer and releases the rest; full refund returns everything and cancels the job; correction sends the job back to the artisan. Money already released is handled by finance.',
          fields: [{ name: 'resolution', label: 'Outcome', type: 'select', value: 'completion', options: [['completion', 'Completion (pay artisan)'], ['correction', 'Correction (artisan fixes it)'], ['partial_refund', 'Partial refund'], ['full_refund', 'Full refund'], ['other', 'Other (no money movement)']] },
            { name: 'refund', label: 'Refund amount in naira (partial refund only)', type: 'number' }, { name: 'note', label: 'Decision and reasons (sent to both sides)', type: 'textarea', required: true, min: 5 }], confirm: 'Decide', danger: true })
          .then(function (v) { if (v) act(post('/admin/disputes/' + id + '/resolve', { resolution: v.resolution, note: v.note, refundKobo: v.refund ? Math.round(Number(v.refund) * 100) : undefined }), 'Dispute decided'); });
        void d;
      });
      bind('[data-dclose]', function (id) { reason('Close dispute', 'Why is it closed without a decision?').then(function (m) { if (m) act(post('/admin/disputes/' + id + '/close', { note: m.reason }), 'Closed'); }); });
    }).catch(fail);
    return api('/admin/reviews/flagged').then(function (j) {
      var list = j.reviews || [];
      view(head + section('Reported job reviews', table(['Review', 'By', 'About', 'Reason given', ''], list, function (x) {
        return '<tr><td>' + esc('★'.repeat(x.rating)) + ' ' + esc(x.comment || '') + '<div class="faint">' + esc((x.jobs || {}).title || '') + '</div></td><td>' + name(x.reviewer || {}) + '</td><td>' + name(x.reviewee || {}) + '</td><td>' + esc(x.flag_reason || '') +
          '</td><td class="row"><button class="btn sm" data-rkeep="' + esc(x.id) + '">Keep</button><button class="btn sm ghost-danger" data-rhide="' + esc(x.id) + '">Hide</button></td></tr>';
      }, 'No reported reviews.')));
      bind('[data-rkeep]', function (id) { reason('Keep review', 'Why does it stay up?').then(function (m) { if (m) act(post('/admin/job-reviews/' + id + '/moderate', { hide: false, reason: m.reason }), 'Kept'); }); });
      bind('[data-rhide]', function (id) { reason('Hide review', 'Which policy does it break?').then(function (m) { if (m) act(post('/admin/job-reviews/' + id + '/moderate', { hide: true, reason: m.reason }), 'Hidden'); }); });
    }).catch(fail);
  };

  /** Marketplace settings and health: artisan KPIs, service categories (incl. safety-critical), awards, Academy. */
  PAGES['artisan-market'] = function (r) {
    var tab = r.q.tab || 'kpis';
    shell('artisan-market', 'Artisan marketplace', 'Supply, demand and quality for artisans; which services count as safety-critical; earned awards; and Artisan Academy courses.');
    var head = tabs([['kpis', 'KPIs'], ['categories', 'Service categories'], ['awards', 'Awards'], ['academy', 'Academy']], tab, function (t) { return '/artisan-market?tab=' + t; });
    if (tab === 'kpis') { var days = Number(r.q.days || 30); return api('/admin/artisan-kpis?days=' + days).then(function (k) {
      var n = function (v) { return v == null ? '–' : esc(Number(v).toLocaleString('en-NG')); }; var pct = function (v) { return v == null ? '–' : esc(v) + '%'; };
      var stat = function (val, l) { return '<div class="card stat"><span class="n">' + val + '</span><span class="l">' + esc(l) + '</span></div>'; };
      var block = function (title, cells) { return '<h2 class="section-title">' + esc(title) + '</h2><div class="grid cols-4">' + cells.map(function (c) { return stat(c[0], c[1]); }).join('') + '</div>'; };
      var list = function (xs) { return (xs || []).map(function (x) { return esc(x.key) + ' ' + esc(x.count); }).join(' · ') || '–'; };
      view(head + tabs([['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['365', '12 months']], String(days), function (t) { return '/artisan-market?tab=kpis&days=' + t; }) +
        block('Supply', [[n(k.supply.total), 'Artisan accounts'], [n(k.supply.verified), 'Approved'], [n(k.supply.active), 'Active in period'], [n(k.supply.available), 'Available now'], [n(k.supply.newRegistrations), 'New registrations'],
          [pct(k.supply.activationRate), 'Activation (first job done)'], [n(k.supply.professionallyVerified), 'Professionally verified'], [n(k.supply.suspended), 'Suspended']]) +
        '<p class="faint">By account type: ' + list(k.supply.byAccountType) + ' · by level: ' + list(k.supply.byLevel) + '</p>' +
        block('Demand', [[n(k.demand.jobRequests), 'Job requests'], [n(k.demand.customerRequests), 'From customers (not landlords)'], [pct(k.demand.acceptanceRate), 'Hired rate'], [pct(k.demand.completionRate), 'Completion rate'],
          [k.demand.medianResponseMinutes == null ? '–' : esc(k.demand.medianResponseMinutes) + ' min', 'Median response']]) +
        '<p class="faint">Top categories: ' + list(k.demand.byCategory) + '<br>Top areas: ' + list(k.demand.byArea) + '</p>' +
        block('Money', [[naira(k.money.gmvKobo), 'Artisan GMV (released)'], [naira(k.money.commissionKobo), 'Commission earned'], [naira(k.money.avgJobKobo), 'Average job'], [n(k.money.subscriptions), 'Paid artisan plans'], [naira(k.money.subscriptionMrrKobo), 'Artisan plan MRR']]) +
        block('Quality', [[n(k.quality.disputes), 'Disputes'], [pct(k.quality.disputeRate), 'Dispute rate'], [pct(k.quality.repeatCustomerRate), 'Repeat customers']]) +
        '<p class="faint">Disputes by reason: ' + list(k.quality.disputesByCategory) + '</p>');
    }).catch(fail); }
    if (tab === 'categories') return api('/admin/service-categories').then(function (j) {
      var rows = j.categories || [];
      view(head + section('Service categories', '<p class="faint">Safety-critical services need a verified credential before an artisan can quote. Turning a service off hides it from new listings and requests.</p>' + table(['Code', 'Name', 'Safety-critical', 'Shown', ''], rows, function (c) {
        return '<tr><td><code>' + esc(c.code) + '</code></td><td>' + (c.parent_code ? '&nbsp;&nbsp;↳ ' : '<b>') + esc(c.name) + (c.parent_code ? '' : '</b>') + '</td><td>' + (c.high_risk ? badge('Yes', 'warn') : '—') + '</td><td>' + (c.active ? 'Yes' : badge('Hidden', 'grey')) +
          '</td><td class="row"><button class="btn sm" data-crisk="' + esc(c.code) + '">' + (c.high_risk ? 'Not safety-critical' : 'Make safety-critical') + '</button><button class="btn sm" data-cshow="' + esc(c.code) + '">' + (c.active ? 'Hide' : 'Show') + '</button></td></tr>';
      }, 'No categories (run migration 051).') + '<div class="row"><button class="btn ok" id="cat-new">Add a service</button></div>'));
      var find = function (code) { return rows.filter(function (x) { return x.code === code; })[0] || {}; };
      bind('[data-crisk]', function (code) { act(api('/admin/service-categories/' + encodeURIComponent(code), { method: 'PATCH', body: { highRisk: !find(code).high_risk } }), 'Updated'); });
      bind('[data-cshow]', function (code) { act(api('/admin/service-categories/' + encodeURIComponent(code), { method: 'PATCH', body: { active: !find(code).active } }), 'Updated'); });
      on('cat-new', function () { form({ title: 'Add a service', fields: [{ name: 'code', label: 'Code (main.service, lowercase, e.g. plumbing.pumps)', required: true }, { name: 'parentCode', label: 'Main category code (blank for a new main category)' },
        { name: 'name', label: 'Name', required: true }, { name: 'highRisk', label: 'Safety-critical', type: 'checkbox' }], confirm: 'Add' })
        .then(function (v) { if (v) act(post('/admin/service-categories', { code: v.code, parentCode: v.parentCode || null, name: v.name, highRisk: !!v.highRisk }), 'Added'); }); });
    }).catch(fail);
    if (tab === 'awards') return api('/admin/artisan-awards').then(function (j) {
      var AW = [['artisan_of_the_month', 'Artisan of the Month'], ['best_customer_service', 'Best Customer Service'], ['best_workmanship', 'Best Workmanship'], ['most_reliable', 'Most Reliable'], ['rising_artisan', 'Rising Artisan'], ['best_business', 'Best Artisan Business'], ['community_impact', 'Community Impact']];
      view(head + section('Awards', '<p class="faint">Give awards on published, transparent criteria (e.g. highest rating with 20+ jobs this month). Awards are never sold.</p>' + table(['Artisan', 'Award', 'Period', 'Why', ''], j.awards || [], function (w) {
        return '<tr><td>' + userLink(w.artisan) + '</td><td>' + esc((AW.filter(function (a) { return a[0] === w.award; })[0] || [0, w.award])[1]) + '</td><td>' + esc(w.period) + '</td><td>' + esc(w.note || '') + '</td><td>' + (w.revoked_at ? badge('Revoked', 'grey') : '<button class="btn sm ghost-danger" data-wrev="' + esc(w.id) + '">Revoke</button>') + '</td></tr>';
      }, 'No awards yet.') + '<div class="row"><button class="btn ok" id="award-new">Give an award</button></div>'));
      on('award-new', function () { form({ title: 'Give an award', fields: [{ name: 'artisanId', label: 'Artisan user ID', required: true }, { name: 'award', label: 'Award', type: 'select', value: 'artisan_of_the_month', options: AW },
        { name: 'period', label: 'Period (YYYY-MM or YYYY)', required: true, value: new Date().toISOString().slice(0, 7) }, { name: 'note', label: 'Why (shown to the artisan, kept in the audit log)', type: 'textarea', required: true, min: 5 }], confirm: 'Give award' })
        .then(function (v) { if (v) act(post('/admin/artisan-awards', { artisanId: v.artisanId.trim(), award: v.award, period: v.period.trim(), note: v.note }), 'Award given'); }); });
      bind('[data-wrev]', function (id) { reason('Revoke award', 'Why?').then(function (m) { if (m) act(post('/admin/artisan-awards/' + id + '/revoke', { reason: m.reason }), 'Revoked'); }); });
    }).catch(fail);
    return api('/admin/academy').then(function (j) {
      var rows = j.courses || [];
      view(head + section('Artisan Academy', '<p class="faint">Course certificates show completion of RentCreeb training only; they are never presented as trade or statutory qualifications.</p>' + table(['Course', 'Module', 'Minutes', 'Completions', 'Shown', ''], rows, function (c) {
        return '<tr><td><b>' + esc(c.title) + '</b><div class="faint">' + esc(c.summary) + '</div></td><td>' + esc(c.module) + '</td><td class="num">' + esc(c.minutes) + '</td><td class="num">' + esc(c.completions) + '</td><td>' + (c.published ? 'Yes' : badge('Draft', 'grey')) +
          '</td><td><button class="btn sm" data-course="' + esc(c.id) + '">Edit</button></td></tr>';
      }, 'No courses.') + '<div class="row"><button class="btn ok" id="course-new">Add course</button></div>'));
      var MODS = [['customer_service', 'Customer service'], ['business', 'Business'], ['technical', 'Technical'], ['safety', 'Safety'], ['digital', 'Digital'], ['quotation', 'Quoting'], ['finance', 'Finance'], ['marketing', 'Marketing'], ['quality', 'Quality'], ['compliance', 'Compliance']];
      var cform = function (c) { c = c || {}; form({ title: c.id ? 'Edit course' : 'Add course', fields: [
        { name: 'slug', label: 'Slug (lowercase-with-dashes)', value: c.slug || '', required: true }, { name: 'module', label: 'Module', type: 'select', value: c.module || 'business', options: MODS },
        { name: 'title', label: 'Title', value: c.title || '', required: true }, { name: 'summary', label: 'Summary', value: c.summary || '', required: true }, { name: 'body', label: 'Lesson (one point per line)', type: 'textarea', value: c.body || '', required: true },
        { name: 'videoUrl', label: 'Video URL (optional)', value: c.video_url || '' }, { name: 'minutes', label: 'Minutes', type: 'number', value: c.minutes || 5 },
        { name: 'quiz', label: 'Quiz JSON: [{"q":"…","options":["a","b"],"answer":0}]', type: 'textarea', value: JSON.stringify(c.quiz || []) }, { name: 'published', label: 'Show to artisans', type: 'checkbox', value: c.published !== false }], confirm: 'Save' })
        .then(function (v) { if (!v) return; var quiz; try { quiz = JSON.parse(v.quiz || '[]'); } catch (e) { return toast('Quiz must be valid JSON', 'bad'); }
          var body = { slug: v.slug, module: v.module, title: v.title, summary: v.summary, body: v.body, videoUrl: v.videoUrl || null, minutes: Number(v.minutes) || 5, quiz: quiz, published: !!v.published };
          act(c.id ? api('/admin/academy/' + c.id, { method: 'PATCH', body: body }) : post('/admin/academy', body), 'Course saved'); }); };
      on('course-new', function () { cform(); });
      bind('[data-course]', function (id) { cform(rows.filter(function (x) { return x.id === id; })[0]); });
    }).catch(fail);
  };


  // ───────── Agent OS (migration 052) ─────────
  /** Everyday agent moderation (managers too): professional profiles, credentials, duplicate listings, owner-acceptance proofs, collaboration disputes. */
  PAGES['agent-queue'] = function (r) {
    var tab = r.q.tab || 'profiles';
    shell('agent-queue', 'Agent reviews', 'A verified agent is not a verified property: listing authority is reviewed per listing (Trust reviews). Here: agents’ professional profiles, credentials, possible duplicate listings and uploaded owner acceptances.');
    var head = tabs([['profiles', 'Professional profiles'], ['credentials', 'Credentials'], ['duplicates', 'Duplicate listings'], ['proofs', 'Owner acceptances'], ['collabs', 'Collaboration disputes']], tab, function (t) { return '/agent-queue?tab=' + t; });
    if (tab === 'profiles') return api('/admin/agents?status=' + (r.q.status || 'submitted')).then(function (j) {
      var list = j.agents || [];
      view(head + tabs([['submitted', 'Waiting'], ['verified', 'Verified'], ['rejected', 'Sent back'], ['suspended', 'Restricted / suspended'], ['all', 'All']], r.q.status || 'submitted', function (t) { return '/agent-queue?tab=profiles&status=' + t; }) +
        (list.length ? list.map(function (a) {
          var p = a.p || {};
          return '<div class="card stack"><div class="row between"><div><h3>' + userLink(p) + '</h3><div class="faint">' + esc(a.account_type) + ' · ' + esc(a.title || '') + '</div></div><div class="row">' + (p.nin_verified ? badge('NIN verified', 'ok') : badge('NIN not verified', 'bad')) + statusBadge(a.professional_status) + (a.account_status !== 'active' ? badge(a.account_status, 'bad') : '') + '</div></div>' +
            kv([['Experience', esc(a.years_experience == null ? '—' : a.years_experience + ' years')], ['Specialisations', esc((a.specializations || []).join(', ') || '—')], ['Areas', esc((a.service_areas || []).join(', ') || '—')],
              ['Previous agencies', esc(a.previous_agencies || '—')], ['Qualifications', esc(a.qualifications || '—')], ['Associations', esc(a.associations || '—')], ['Level', esc(a.level)]]) +
            '<div class="row">' + (a.professional_status === 'submitted' ? '<button class="btn ghost-danger" data-pno="' + esc(a.user_id) + '">Send back</button><button class="btn ok" data-pok="' + esc(a.user_id) + '">Verify profile</button>' : '') +
            '<button class="btn" data-astat="' + esc(a.user_id) + '">Account status</button></div></div>';
        }).join('') : section('Agents', '<p class="faint">Nothing here.</p>')));
      bind('[data-pok]', function (id) { act(post('/admin/agents/' + id + '/professional', { approve: true }), 'Profile verified'); });
      bind('[data-pno]', function (id) { reason('Send profile back', 'What needs fixing? (sent to the agent)').then(function (m) { if (m) act(post('/admin/agents/' + id + '/professional', { approve: false, reason: m.reason }), 'Sent back'); }); });
      bind('[data-astat]', function (id) {
        form({ title: 'Agent account status', body: 'Restricted, under-review or suspended agents keep access to their records, leads and earned commissions. Everything is audited.', fields: [
          { name: 'status', label: 'Status', type: 'select', value: 'active', options: [['active', 'Active'], ['restricted', 'Restricted'], ['under_review', 'Under review'], ['suspended', 'Suspended']] },
          { name: 'reason', label: 'Reason (sent to the agent, kept in the audit log)', type: 'textarea', required: true, min: 3 }], confirm: 'Save' })
          .then(function (v) { if (v) act(post('/admin/agents/' + id + '/status', { status: v.status, reason: v.reason }), 'Status saved'); });
      });
    }).catch(fail);
    if (tab === 'credentials') return api('/admin/agent-credentials?status=' + (r.q.status || 'pending')).then(function (j) {
      var list = j.credentials || [];
      view(head + section('Credentials', '<p class="faint">Only verify a licence or membership you have confirmed with the issuer. Unverified ones never show publicly.</p>' + table(['Agent', 'Credential', 'Expires', 'Status', ''], list, function (c) {
        return '<tr><td>' + userLink(c.agent) + '</td><td><b>' + esc(c.title) + '</b><div class="faint">' + esc(c.kind) + (c.issuer ? ' · ' + esc(c.issuer) : '') + (c.number ? ' · ' + esc(c.number) : '') + '</div></td><td class="num">' + esc(c.expires_on || '—') + '</td><td>' + statusBadge(c.status) +
          '</td><td class="row">' + (c.storage_path ? '<button class="btn sm" data-gview="' + esc(c.id) + '">View</button>' : '') + (c.status === 'pending' ? '<button class="btn sm ok" data-gok="' + esc(c.id) + '">Verify</button><button class="btn sm ghost-danger" data-gno="' + esc(c.id) + '">Send back</button>' : '') + '</td></tr>';
      }, 'Nothing waiting.')));
      bind('[data-gview]', function (id) { api('/admin/agent-credentials/' + id + '/url').then(function (x) { window.open(x.url, '_blank', 'noopener'); }).catch(fail); });
      bind('[data-gok]', function (id) { act(post('/admin/agent-credentials/' + id + '/decision', { approve: true }), 'Verified'); });
      bind('[data-gno]', function (id) { reason('Send back', 'What needs fixing?').then(function (m) { if (m) act(post('/admin/agent-credentials/' + id + '/decision', { approve: false, reason: m.reason }), 'Sent back'); }); });
    }).catch(fail);
    if (tab === 'duplicates') return api('/admin/property-duplicates').then(function (j) {
      var list = j.duplicates || [];
      view(head + section('Possible duplicates', '<p class="faint">Flagged by address, location, landlord contact and description. Nothing is merged automatically.</p>' + table(['Listing', 'Possible duplicate', 'Score', 'Why', ''], list, function (d) {
        var a = d.a || {}, b = d.b || {};
        return '<tr><td><a href="#/properties/' + esc(a.id) + '">' + esc(a.title) + '</a><div class="faint">' + esc(a.address || '') + '</div></td><td><a href="#/properties/' + esc(b.id) + '">' + esc(b.title) + '</a><div class="faint">' + esc(b.address || '') + (a.owner_id === b.owner_id ? ' · same owner' : '') + '</div></td><td class="num">' + esc(d.score) +
          '</td><td>' + esc((d.reasons || []).join(', ')) + '</td><td class="row"><button class="btn sm" data-ddis="' + esc(d.id) + '">Not a duplicate</button><button class="btn sm ghost-danger" data-dcon="' + esc(d.id) + '">Duplicate</button></td></tr>';
      }, 'No open duplicates.')));
      bind('[data-ddis]', function (id) { act(post('/admin/property-duplicates/' + id + '/dismiss', {}), 'Dismissed'); });
      bind('[data-dcon]', function (id) { act(post('/admin/property-duplicates/' + id + '/confirm', {}), 'Marked duplicate'); });
    }).catch(fail);
    if (tab === 'proofs') return api('/admin/offer-proofs').then(function (j) {
      var list = j.offers || [];
      view(head + section('Owner acceptances uploaded by agents', '<p class="faint">The owner isn’t on RentCreeb, so the agent uploaded their signed acceptance. Rejecting puts the deal into dispute.</p>' + table(['Property', 'Agent', 'Offer', 'Uploaded', ''], list, function (o) {
        return '<tr><td>' + esc((o.properties || {}).title || '') + '</td><td>' + userLink(o.agent) + '</td><td class="num">' + naira(o.amount_kobo) + ' · ' + esc(o.kind) + '</td><td class="num">' + ago(o.decided_at) +
          '</td><td class="row"><button class="btn sm" data-oview="' + esc(o.id) + '">View</button><button class="btn sm ok" data-ook="' + esc(o.id) + '">Looks right</button><button class="btn sm ghost-danger" data-ono="' + esc(o.id) + '">Reject</button></td></tr>';
      }, 'Nothing waiting.')));
      bind('[data-oview]', function (id) { api('/admin/offer-proofs/' + id + '/url').then(function (x) { window.open(x.url, '_blank', 'noopener'); }).catch(fail); });
      bind('[data-ook]', function (id) { act(post('/admin/offer-proofs/' + id + '/reviewed', {}), 'Marked reviewed'); });
      bind('[data-ono]', function (id) { reason('Reject owner acceptance', 'What is wrong with it?').then(function (m) { if (m) act(post('/admin/offer-proofs/' + id + '/rejected', { note: m.reason }), 'Rejected'); }); });
    }).catch(fail);
    return api('/admin/collaborations?status=disputed').then(function (j) {
      var list = j.collaborations || [];
      view(head + section('Collaboration disputes', table(['Agents', 'Type', 'Property', 'Terms', 'Reason', ''], list, function (c) {
        return '<tr><td>' + userLink(c.initiator) + ' & ' + userLink(c.partner) + '</td><td>' + esc(String(c.kind).replace(/_/g, ' ')) + '</td><td>' + esc((c.properties || {}).title || '—') + '</td><td class="faint">' + esc((c.initiator_pct != null ? c.initiator_pct + '/' + c.partner_pct + '% · ' : '') + (c.terms || '')) +
          '</td><td>' + esc(c.cancelled_reason || '') + '</td><td>' + (canSee('agent-market') ? '<button class="btn sm ok" data-cres="' + esc(c.id) + '">Decide</button>' : '') + '</td></tr>';
      }, 'No collaboration disputes.')));
      bind('[data-cres]', function (id) { form({ title: 'Decide collaboration dispute', fields: [{ name: 'status', label: 'Outcome', type: 'select', value: 'accepted', options: [['accepted', 'Agreement stands'], ['completed', 'Completed as agreed'], ['cancelled', 'Cancelled']] }, { name: 'note', label: 'Decision (sent to both agents)', type: 'textarea', required: true, min: 5 }], confirm: 'Decide' })
        .then(function (v) { if (v) act(post('/admin/collaborations/' + id + '/resolve', { status: v.status, note: v.note }), 'Decided'); }); });
    }).catch(fail);
  };

  /** Complaint cases and record challenges (Tenant OS, migration 053). Managers can work cases; evidence is full-admin only and audited. */
  PAGES['tenant-cases'] = function (r) {
    var tab = r.q.tab || 'cases';
    shell('tenant-cases', 'Complaints', 'Every complaint gets a case reference. Ask for information with a visible note, keep investigation notes internal, and write the resolution the complainant will see. They can appeal once.');
    var head = tabs([['cases', 'Cases'], ['challenges', 'Record challenges']], tab, function (t) { return '/tenant-cases?tab=' + t; });
    if (tab === 'challenges') return api('/admin/record-challenges?status=' + (r.q.status || 'open')).then(function (j) {
      var list = j.challenges || [];
      view(head + tabs([['open', 'Open'], ['corrected', 'Corrected'], ['upheld', 'Upheld'], ['rejected', 'Rejected'], ['all', 'All']], r.q.status || 'open', function (t) { return '/tenant-cases?tab=challenges&status=' + t; }) +
        section('Challenges to rental records', '<p class="faint">A tenant says a record about them is wrong (late payment, deduction, reference). Check the evidence, then correct it or explain why it stands.</p>' +
        table(['Person', 'Record', 'Reason', 'Opened', 'Status', ''], list, function (c) {
          return '<tr><td>' + userLink(c.p) + '</td><td>' + esc(String(c.record_type).replace(/_/g, ' ')) + (c.record_id ? '<div class="faint">' + esc(String(c.record_id).slice(0, 8)) + '</div>' : '') + '</td><td>' + esc(c.reason) +
            (c.resolution ? '<div class="faint">→ ' + esc(c.resolution) + '</div>' : '') + '</td><td class="num">' + ago(c.created_at) + '</td><td>' + statusBadge(c.status) + '</td><td>' +
            (c.status === 'open' && canSee('tenant-ops') ? '<button class="btn sm ok" data-chres="' + esc(c.id) + '">Decide</button>' : '') + '</td></tr>';
        }, 'No challenges.')));
      bind('[data-chres]', function (id) {
        form({ title: 'Decide record challenge', fields: [{ name: 'status', label: 'Outcome', type: 'select', value: 'corrected', options: [['corrected', 'Record corrected'], ['upheld', 'Challenge upheld (record removed)'], ['rejected', 'Record stands']] },
          { name: 'resolution', label: 'Explanation (sent to the person)', type: 'textarea', required: true, min: 5 }], confirm: 'Save' })
          .then(function (v) { if (v) act(post('/admin/record-challenges/' + id + '/resolve', { status: v.status, resolution: v.resolution }), 'Saved'); });
      });
    }).catch(fail);
    if (r.q.id) return Promise.all([api('/admin/cases/' + r.q.id)]).then(function (x) {
      var c = x[0].case, ev = x[0].events || [];
      view(head + '<p><a href="#/tenant-cases">← All cases</a></p><div class="card stack"><div class="row between"><div><h3>' + esc(c.ref) + ' · ' + esc(c.title) + '</h3><div class="faint">' + esc(String(c.category).replace(/_/g, ' ')) +
        (c.subject_type ? ' · ' + esc(c.subject_type) + ' ' + esc(String(c.subject_id || '').slice(0, 8)) : '') + '</div></div><div class="row">' + (c.urgent ? badge('Urgent', 'bad') : '') + statusBadge(c.status) + '</div></div>' +
        kv([['Complainant', userLink(c.complainant)], ['About', c.against ? userLink(c.against) : '—'], ['Opened', ago(c.created_at)], ['Evidence', esc(c.evidenceCount || 0) + ' file(s)'], ['Appeal', esc(c.appeal_reason || '—')], ['Resolution', esc(c.resolution || '—')]]) +
        '<p>' + esc(c.description) + '</p><div class="row">' + (c.evidenceCount && canSee('tenant-ops') ? '<button class="btn" data-cev="' + esc(c.id) + '">Open evidence (audited)</button>' : '') +
        '<button class="btn" data-cme="' + esc(c.id) + '">Assign to me</button><button class="btn" data-cnote="' + esc(c.id) + '">Add note</button><button class="btn" data-cask="' + esc(c.id) + '">Ask for information</button>' +
        '<button class="btn ok" data-cres="' + esc(c.id) + '">Resolve</button><button class="btn ghost-danger" data-cclose="' + esc(c.id) + '">Close</button></div></div>' +
        section('Timeline', table(['When', 'Who', 'What', ''], ev, function (e) {
          return '<tr><td class="num">' + ago(e.created_at) + '</td><td>' + esc(e.actor ? (e.actor.first_name || '') + ' ' + (e.actor.last_name || '') + ' (' + e.actor.role + ')' : 'System') + '</td><td><b>' + esc(e.kind) + '</b> ' + esc(e.body || '') + '</td><td>' + (e.internal ? badge('Internal', 'warn') : '') + '</td></tr>';
        }, 'Nothing yet.')));
      var upd = function (id, body, msg) { act(post('/admin/cases/' + id + '/update', body), msg); };
      bind('[data-cev]', function (id) { api('/admin/cases/' + id + '/evidence').then(function (j) { (j.urls || []).forEach(function (u) { window.open(u, '_blank', 'noopener'); }); }).catch(fail); });
      bind('[data-cme]', function (id) { upd(id, { assignToMe: true, status: 'investigating' }, 'Assigned to you'); });
      bind('[data-cnote]', function (id) { form({ title: 'Add note', fields: [{ name: 'note', label: 'Note', type: 'textarea', required: true }, { name: 'internal', label: 'Visible to', type: 'select', value: 'true', options: [['true', 'Staff only'], ['false', 'Complainant too']] }], confirm: 'Add' })
        .then(function (v) { if (v) upd(id, { note: v.note, internal: v.internal === 'true' }, 'Note added'); }); });
      bind('[data-cask]', function (id) { reason('Ask for information', 'What do you need from them? (they see this)').then(function (m) { if (m) upd(id, { status: 'awaiting_info', note: m.reason, internal: false }, 'Asked'); }); });
      bind('[data-cres]', function (id) { reason('Resolve case', 'Resolution (sent to the complainant)').then(function (m) { if (m) upd(id, { status: 'resolved', resolution: m.reason }, 'Resolved'); }); });
      bind('[data-cclose]', function (id) { upd(id, { status: 'closed' }, 'Closed'); });
    }).catch(fail);
    return api('/admin/cases?status=' + (r.q.status || 'active') + (r.q.category ? '&category=' + r.q.category : '')).then(function (j) {
      var list = j.cases || [];
      view(head + tabs([['active', 'Open'], ['resolved', 'Resolved'], ['closed', 'Closed'], ['all', 'All']], r.q.status || 'active', function (t) { return '/tenant-cases?status=' + t; }) +
        section('Cases', table(['Ref', 'Complaint', 'From', 'About', 'Opened', 'Status', ''], list, function (c) {
          return '<tr><td class="num">' + esc(c.ref) + (c.urgent ? ' ' + badge('Urgent', 'bad') : '') + '</td><td><b>' + esc(c.title) + '</b><div class="faint">' + esc(String(c.category).replace(/_/g, ' ')) + '</div></td><td>' + userLink(c.complainant) +
            '</td><td>' + (c.against ? userLink(c.against) : '—') + '</td><td class="num">' + ago(c.created_at) + '</td><td>' + statusBadge(c.status) + (c.assignee ? '<div class="faint">' + esc(c.assignee.first_name || '') + '</div>' : '') +
            '</td><td><a class="btn sm" href="#/tenant-cases?id=' + esc(c.id) + '">Open</a></td></tr>';
        }, 'No cases.')));
    }).catch(fail);
  };

  /** Tenant ecosystem: KPIs, deposit disputes (money outcomes) and application oversight (metadata only). Full admins. */
  PAGES['tenant-ops'] = function (r) {
    var tab = r.q.tab || 'kpis';
    shell('tenant-ops', 'Tenant OS', 'Tenant acquisition, discovery, rentals and support. Deposit disputes are decided here; tenants’ application documents are never shown to staff.');
    var head = tabs([['kpis', 'KPIs'], ['deposits', 'Deposit disputes'], ['applications', 'Applications']], tab, function (t) { return '/tenant-ops?tab=' + t; });
    if (tab === 'deposits') return api('/admin/deposit-disputes?status=' + (r.q.status || 'disputed')).then(function (j) {
      var list = j.disputes || [];
      view(head + tabs([['disputed', 'Disputed'], ['all', 'All']], r.q.status || 'disputed', function (t) { return '/tenant-ops?tab=deposits&status=' + t; }) +
        (list.length ? list.map(function (x) {
          var ded = (x.deductions || []).map(function (d) { return esc(d.reason) + ': ' + naira(d.amountKobo) + ' (' + (d.evidence || []).length + ' file(s))'; }).join('<br>');
          return '<div class="card stack"><div class="row between"><div><h3>' + esc(((x.tenancies || {}).properties || {}).title || 'Tenancy') + ' · deposit ' + naira(x.deposit_kobo) + '</h3><div class="faint">Tenant ' + userLink(x.tenant) + ' · Landlord ' + userLink(x.landlord) + '</div></div>' + statusBadge(x.status) + '</div>' +
            kv([['Deductions', ded || '—'], ['Proposed refund', naira(x.refund_kobo)], ['Tenant says', esc(x.dispute_reason || '—')], ['Resolution', esc(x.resolution || '—')]]) +
            '<div class="row"><button class="btn" data-dev="' + esc(x.id) + '">Open evidence (audited)</button>' + (x.status === 'disputed' ? '<button class="btn ok" data-dres="' + esc(x.id) + '" data-dep="' + esc(x.deposit_kobo) + '">Decide</button>' : '') + '</div></div>';
        }).join('') : section('Deposit disputes', '<p class="faint">Nothing disputed.</p>')));
      bind('[data-dev]', function (id) { api('/admin/deposit-disputes/' + id + '/evidence').then(function (j) { (j.deductions || []).forEach(function (d) { (d.evidence || []).forEach(function (u) { window.open(u, '_blank', 'noopener'); }); }); }).catch(fail); });
      bind('[data-dres]', function (id, el) {
        var dep = Number(el.getAttribute('data-dep')) / 100;
        form({ title: 'Decide deposit dispute', body: 'RentCreeb doesn’t hold the deposit. Your decision sets what the landlord should refund; they then record the refund.', fields: [
          { name: 'refund', label: 'Refund to tenant (₦, max ' + dep.toLocaleString('en-NG') + ')', type: 'number', required: true }, { name: 'resolution', label: 'Reasons (sent to both)', type: 'textarea', required: true, min: 5 }], confirm: 'Decide' })
          .then(function (v) { if (v) act(post('/admin/deposit-disputes/' + id + '/resolve', { refundKobo: Math.round(Number(v.refund) * 100), resolution: v.resolution }), 'Decided'); });
      });
    }).catch(fail);
    if (tab === 'applications') return api('/admin/rental-applications' + (r.q.status ? '?status=' + r.q.status : '')).then(function (j) {
      var list = j.applications || [];
      view(head + section('Rental applications', '<p class="faint">' + esc(j.note || '') + '</p>' + table(['Property', 'Applicant', 'Owner', 'Submitted', 'Status', 'Decision note'], list, function (a) {
        return '<tr><td>' + esc((a.properties || {}).title || '') + '</td><td>' + userLink(a.tenant) + '</td><td>' + userLink(a.owner) + '</td><td class="num">' + ago(a.submitted_at || a.created_at) + '</td><td>' + statusBadge(a.status) + '</td><td class="faint">' + esc(a.decision_note || '') + '</td></tr>';
      }, 'No applications yet.')));
    }).catch(fail);
    return api('/admin/tenant-kpis').then(function (k) {
      var n = function (v) { return v == null ? '–' : esc(Number(v).toLocaleString('en-NG')); }; var pct = function (v) { return v == null ? '–' : esc(v) + '%'; };
      var stat = function (val, l) { return '<div class="card stat"><span class="n">' + val + '</span><span class="l">' + esc(l) + '</span></div>'; };
      var block = function (title, cells) { return '<h2 class="section-title">' + esc(title) + '</h2><div class="grid cols-4">' + cells.map(function (c) { return stat(c[0], c[1]); }).join('') + '</div>'; };
      view(head + '<p class="faint">Last ' + esc(k.window) + '. A dash means the data isn’t available yet (migration not run).</p>' +
        block('Acquisition', [[n(k.acquisition.tenants), 'Tenant accounts'], [n(k.acquisition.newTenants), 'New'], [n(k.acquisition.verifiedTenants), 'Identity verified'], [pct(k.acquisition.verificationRate), 'Verification rate']]) +
        block('Discovery', [[n(k.discovery.inspections), 'Inspections held'], [pct(k.discovery.inspectionAttendanceRate), 'Completed'], [n(k.discovery.applications), 'Applications'], [pct(k.discovery.approvalRate), 'Approved'], [n(k.discovery.applicationsToTenancy), 'Became tenancies']]) +
        block('Renting', [[n(k.rental.activeTenancies), 'Active tenancies'], [n(k.rental.rentPaymentsPaid), 'Rent payments'], [n(k.rental.rentOverdue), 'Overdue rent items'], [pct(k.rental.renewalRate), 'Renewals accepted']]) +
        block('Engagement and support', [[n(k.engagement.maintenanceRequests), 'Maintenance requests'], [pct(k.engagement.maintenanceCompletionRate), 'Completed'], [n(k.engagement.rentkeepaGoals), 'RentKeepa goals'], [n(k.support.casesOpened), 'Cases opened'], [n(k.support.casesOpen), 'Cases open']]));
    }).catch(fail);
  };

  /** Property OS review queues (migration 054): authorisation requests, manager profiles, developer project documents. */
  PAGES['property-queue'] = function (r) {
    var tab = r.q.tab || 'auth';
    shell('property-queue', 'Property reviews', 'A verified landlord, manager or developer is not a verified property or project: authority is reviewed per property and per project. Reviewing documents is not a legal certification of title.');
    var head = tabs([['auth', 'Authorisation requests'], ['managers', 'Manager profiles'], ['projects', 'Developer projects']], tab, function (t) { return '/property-queue?tab=' + t; });
    if (tab === 'managers') return api('/admin/manager-profiles?status=' + (r.q.status || 'submitted')).then(function (j) {
      view(head + section('Manager profiles', table(['Manager', 'Type', 'Experience', 'Areas', 'References', ''], j.managers || [], function (m) {
        var p = m.p || {};
        return '<tr><td>' + userLink(p) + '<div class="row">' + (p.nin_verified ? badge('NIN', 'ok') : badge('No NIN', 'warn')) + (p.business_status === 'verified' ? badge('Business', 'ok') : '') + '</div></td><td>' + esc(m.account_type) + '</td><td>' + esc(m.years_experience == null ? '—' : m.years_experience + ' yrs') +
          '</td><td>' + esc((m.areas || []).join(', ')) + '</td><td class="faint">' + esc(m.client_references || '—') + '</td><td class="row">' + (m.professional_status === 'submitted' ? '<button class="btn sm ok" data-mok="' + esc(m.user_id) + '">Verify</button><button class="btn sm ghost-danger" data-mno="' + esc(m.user_id) + '">Send back</button>' : statusBadge(m.professional_status)) + '</td></tr>';
      }, 'Nothing waiting.')));
      bind('[data-mok]', function (id) { act(post('/admin/manager-profiles/' + id + '/decide', { approve: true }), 'Verified'); });
      bind('[data-mno]', function (id) { reason('Send back', 'What needs fixing?').then(function (m) { if (m) act(post('/admin/manager-profiles/' + id + '/decide', { approve: false, note: m.reason }), 'Sent back'); }); });
    }).catch(fail);
    if (tab === 'projects') return api('/admin/dev-projects?status=' + (r.q.status || 'submitted')).then(function (j) {
      var list = j.projects || [];
      view(head + tabs([['submitted', 'Waiting'], ['authorized', 'Rights reviewed'], ['verified', 'Documents reviewed'], ['rejected', 'Sent back'], ['all', 'All']], r.q.status || 'submitted', function (t) { return '/property-queue?tab=projects&status=' + t; }) +
        (list.length ? list.map(function (p) {
          var docs = (p.dev_project_documents || []).map(function (d) {
            return '<tr><td>' + esc(d.title) + '<div class="faint">' + esc(d.kind) + '</div></td><td>' + statusBadge(d.status) + '</td><td class="row">' + (canSee('property-ops') ? '<button class="btn sm" data-dview="' + esc(d.id) + '">Open (audited)</button><button class="btn sm ok" data-drev="' + esc(d.id) + '">Reviewed</button><button class="btn sm" data-dauth="' + esc(d.id) + '">Authority approved</button><button class="btn sm ghost-danger" data-dfix="' + esc(d.id) + '">Needs correction</button>' : '') + '</td></tr>';
          }).join('');
          return '<div class="card stack"><div class="row between"><div><h3>' + esc(p.name) + '</h3><div class="faint">' + esc([p.area, p.city].filter(Boolean).join(', ')) + ' · ' + esc(p.lifecycle) + ' · ' + userLink(p.developer) + '</div></div><div class="row">' + statusBadge(p.verification_status) + (p.frozen_reservations ? badge('Reservations frozen', 'bad') : '') + '</div></div>' +
            '<table class="tbl"><tbody>' + (docs || '<tr><td class="faint">No documents uploaded.</td></tr>') + '</tbody></table>' +
            (canSee('property-ops') ? '<div class="row"><button class="btn ok" data-pauth="' + esc(p.id) + '">Marketing rights reviewed</button><button class="btn ok" data-pver="' + esc(p.id) + '">Documents reviewed</button><button class="btn ghost-danger" data-prej="' + esc(p.id) + '">Send back</button><button class="btn" data-pfrz="' + esc(p.id) + '" data-frozen="' + (p.frozen_reservations ? '1' : '0') + '">' + (p.frozen_reservations ? 'Reopen reservations' : 'Freeze new reservations') + '</button></div>' : '') + '</div>';
        }).join('') : section('Projects', '<p class="faint">Nothing waiting.</p>')));
      bind('[data-dview]', function (id) { api('/admin/dev-documents/' + id + '/url').then(function (x) { window.open(x.url, '_blank', 'noopener'); }).catch(fail); });
      bind('[data-drev]', function (id) { act(post('/admin/dev-documents/' + id + '/status', { status: 'reviewed' }), 'Marked reviewed'); });
      bind('[data-dauth]', function (id) { act(post('/admin/dev-documents/' + id + '/status', { status: 'authority_approved' }), 'Marked authority approved'); });
      bind('[data-dfix]', function (id) { reason('Needs correction', 'What is wrong?').then(function (m) { if (m) act(post('/admin/dev-documents/' + id + '/status', { status: 'needs_correction', note: m.reason }), 'Sent back'); }); });
      bind('[data-pauth]', function (id) { act(post('/admin/dev-projects/' + id + '/verification', { status: 'authorized' }), 'Marketing rights reviewed'); });
      bind('[data-pver]', function (id) { act(post('/admin/dev-projects/' + id + '/verification', { status: 'verified' }), 'Documents reviewed'); });
      bind('[data-prej]', function (id) { reason('Send project back', 'What needs fixing?').then(function (m) { if (m) act(post('/admin/dev-projects/' + id + '/verification', { status: 'rejected', note: m.reason }), 'Sent back'); }); });
      bind('[data-pfrz]', function (id, el) { var frozen = el.getAttribute('data-frozen') === '1'; reason(frozen ? 'Reopen reservations' : 'Freeze new reservations', 'Reason (sent to the developer; existing buyers are not affected)').then(function (m) { if (m) act(post('/admin/dev-projects/' + id + '/freeze', { frozen: !frozen, reason: m.reason }), 'Saved'); }); });
    }).catch(fail);
    return api('/admin/property-authorizations?status=' + (r.q.status || 'pending')).then(function (j) {
      view(head + section('Authorisation requests', '<p class="faint">A manager or agent asked for authority. Owners on RentCreeb answer themselves; review the signed authorisation when they are not.</p>' + table(['Property', 'Requested by', 'Role', 'Owner', 'Asked', ''], j.authorizations || [], function (a) {
        return '<tr><td>' + esc((a.properties || {}).title || '') + '<div class="faint">' + esc((a.properties || {}).address || '') + '</div></td><td>' + userLink(a.grantee) + ((a.grantee || {}).nin_verified ? ' ' + badge('NIN', 'ok') : '') + '</td><td>' + esc(a.role) + '<div class="faint">' + esc((a.permissions || []).join(', ')) + '</div></td><td>' + userLink(a.owner) +
          '</td><td class="num">' + ago(a.created_at) + '</td><td class="row">' + (a.evidence_path && canSee('property-ops') ? '<button class="btn sm" data-aev="' + esc(a.id) + '">Evidence (audited)</button>' : '') + (a.status === 'pending' && canSee('property-ops') ? '<button class="btn sm ok" data-aok="' + esc(a.id) + '">Approve</button><button class="btn sm ghost-danger" data-ano="' + esc(a.id) + '">Decline</button>' : statusBadge(a.status)) + '</td></tr>';
      }, 'Nothing waiting.')));
      bind('[data-aev]', function (id) { api('/admin/property-authorizations/' + id + '/evidence').then(function (x) { window.open(x.url, '_blank', 'noopener'); }).catch(fail); });
      bind('[data-aok]', function (id) { act(post('/admin/property-authorizations/' + id + '/decide', { approve: true }), 'Approved'); });
      bind('[data-ano]', function (id) { reason('Decline', 'Why? (sent to both)').then(function (m) { if (m) act(post('/admin/property-authorizations/' + id + '/decide', { approve: false, note: m.reason }), 'Declined'); }); });
    }).catch(fail);
  };

  /** Landlord / manager / developer ecosystem: KPIs and reservation disputes (money). Full admins. */
  // ───────── Website analytics (migration 056) ─────────
  var WA_SITE = 'https://www.rentcreeb.com';
  var WA_TABS = [['overview', 'Overview'], ['realtime', 'Real-time'], ['pages', 'Pages'], ['sources', 'Sources'], ['audience', 'Audience'], ['events', 'Events'], ['funnel', 'Funnel'], ['vitals', 'Performance'], ['errors', 'Errors']];
  var WA_RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days'], ['12m', '12 months']];
  var WA_FILTER_LABEL = { path: 'Page', device: 'Device', browser: 'Browser', os: 'OS', country: 'Country', region: 'Region', city: 'City', channel: 'Channel', source: 'Source', campaign: 'Campaign', role: 'Role', lang: 'Language' };
  var WA_EVENT_NAMES = { sign_up: 'Signed up', login: 'Signed in', social_auth_start: 'Started Google / social sign-in', waitlist_join: 'Joined the waitlist', contact_submit: 'Sent the contact form', enquiry_sent: 'Messaged about a property',
    checkout_started: 'Started a payment', inspection_booked: 'Inspection booked (paid)', listing_submitted: 'Submitted a listing', listing_draft_saved: 'Saved a listing draft', call_click: 'Tapped a phone number', whatsapp_click: 'Tapped WhatsApp',
    email_click: 'Tapped an email address', outbound_click: 'Left to another site', not_found: 'Hit a broken link' };
  var WA_CSV = {};
  function waRange(q) {
    var now = new Date(), d0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    var day = function (s) { var p = String(s).split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); };
    var r = q.range || '30d', from, to = now;
    if (r === 'custom' && /^\d{4}-\d{2}-\d{2}$/.test(q.from || '') && /^\d{4}-\d{2}-\d{2}$/.test(q.to || '')) { from = day(q.from); to = new Date(day(q.to).getTime() + 864e5); if (to > now) to = now; }
    else if (r === 'today') from = d0;
    else if (r === 'yesterday') { from = new Date(d0.getTime() - 864e5); to = d0; }
    else if (r === '7d') from = new Date(now.getTime() - 7 * 864e5);
    else if (r === '90d') from = new Date(now.getTime() - 90 * 864e5);
    else if (r === '12m') from = new Date(now.getTime() - 365 * 864e5);
    else { r = '30d'; from = new Date(now.getTime() - 30 * 864e5); }
    return { key: r, from: from, to: to };
  }
  function waFilters(q) { try { var f = JSON.parse(q.f || '{}'); return f && typeof f === 'object' ? f : {}; } catch (e) { return {}; } }
  function waHash(q, patch) { var n = {}; Object.keys(q).forEach(function (k) { n[k] = q[k]; }); Object.keys(patch).forEach(function (k) { n[k] = patch[k]; }); return '/web-analytics' + qs(n); }
  function waNum(v) { return Number(v || 0).toLocaleString('en-NG'); }
  function waDur(sec) { sec = Math.round(Number(sec || 0)); if (sec < 60) return sec + 's'; var m = Math.floor(sec / 60); return m < 60 ? m + 'm ' + (sec % 60) + 's' : Math.floor(m / 60) + 'h ' + (m % 60) + 'm'; }
  function waPct(v) { return v == null ? '—' : Number(v).toLocaleString('en-NG', { maximumFractionDigits: 1 }) + '%'; }
  function waDelta(cur, prev, inverse) {
    cur = Number(cur || 0); prev = Number(prev || 0);
    if (!prev) return cur ? '<span class="wa-delta up">new</span>' : '';
    var ch = ((cur - prev) / prev) * 100; if (Math.abs(ch) < 0.5) return '<span class="wa-delta">±0%</span>';
    var good = inverse ? ch < 0 : ch > 0;
    return '<span class="wa-delta ' + (good ? 'up' : 'down') + '">' + (ch > 0 ? '▲ ' : '▼ ') + Math.abs(ch).toFixed(Math.abs(ch) > 99 ? 0 : 1) + '%</span>';
  }
  /** Bars for any series of {label, value}; hover shows the value. */
  function waBars(series, title, fmt) {
    if (!series || !series.length) return '';
    var f = fmt || waNum; var max = Math.max.apply(null, series.map(function (d) { return d.value; }).concat([1]));
    var w = 600, h = 110, gap = series.length > 60 ? 1 : 3, bw = (w - gap * (series.length - 1)) / series.length;
    var total = series.reduce(function (t, d) { return t + d.value; }, 0);
    var bars = series.map(function (d, i) {
      var bh = Math.max(d.value ? 2 : 0, Math.round((d.value / max) * (h - 4)));
      return '<rect class="bar" x="' + (i * (bw + gap)).toFixed(1) + '" y="' + (h - bh) + '" width="' + Math.max(bw, 0.5).toFixed(1) + '" height="' + bh + '" rx="1.5"><title>' + esc(d.label + ': ' + f(d.value)) + '</title></rect>';
    }).join('');
    return '<div class="chart-box"><div class="chart-sum"><b>' + esc(f(total)) + '</b><span>' + esc(title) + ' · peak ' + esc(f(max === 1 && !total ? 0 : max)) + '</span></div>' +
      '<svg class="chart" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" role="img" aria-label="' + esc(title) + '">' + bars + '</svg>' +
      '<div class="chart-axis"><span>' + esc(series[0].label) + '</span><span>' + esc(series[series.length - 1].label) + '</span></div></div>';
  }
  function waLabel(t) {
    if (/T\d\d$/.test(t)) { var p = t.split('T'); return new Date(p[0] + 'T12:00:00').toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }) + ' ' + p[1] + ':00'; }
    return new Date(t + 'T12:00:00').toLocaleDateString('en-NG', { day: 'numeric', month: 'short' });
  }
  /** A table that can be exported (CSV) and whose first column filters the whole page. */
  function waTable(id, title, cols, rows, cells, filterKey, empty) {
    WA_CSV[id] = { cols: cols, rows: (rows || []).map(function (r) { return cells(r).map(function (c) { return c.csv != null ? c.csv : String(c.text == null ? '' : c.text); }); }) };
    var body = table(cols, rows || [], function (r) {
      return '<tr>' + cells(r).map(function (c, i) {
        var inner = c.html != null ? c.html : esc(c.text == null ? '' : c.text);
        if (i === 0 && filterKey && c.filter != null) inner = '<a href="#" class="wa-f" data-k="' + esc(filterKey) + '" data-v="' + esc(c.filter) + '" title="Filter the whole page by this">' + inner + '</a>';
        return '<td' + (i > 0 ? ' class="num"' : '') + '>' + inner + '</td>';
      }).join('') + '</tr>';
    }, empty || 'No data for this period.');
    return section(title, body, rows && rows.length ? '<button class="btn sm ghost" data-csv="' + esc(id) + '">CSV</button>' : '');
  }
  function waBreak(id, title, list, key) {
    var tot = (list || []).reduce(function (t, x) { return t + Number(x.visitors || 0); }, 0) || 1;
    return waTable(id, title, [title, 'Visitors', 'Share', 'Page views'], list, function (x) {
      var share = 100 * Number(x.visitors || 0) / tot;
      return [{ text: x.key, filter: x.key }, { text: waNum(x.visitors), csv: x.visitors }, { html: '<span class="wa-share"><i style="width:' + share.toFixed(1) + '%"></i></span> ' + share.toFixed(1) + '%', csv: share.toFixed(1) }, { text: waNum(x.pageviews), csv: x.pageviews }];
    }, key);
  }
  function waCsvDownload(id) {
    var t = WA_CSV[id]; if (!t) return;
    var cell = function (v) { v = String(v == null ? '' : v); if (/^[=+\-@]/.test(v)) v = "'" + v; return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    var csv = '﻿' + [t.cols].concat(t.rows).map(function (r) { return r.map(cell).join(','); }).join('\r\n');
    var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = 'rentcreeb-' + id + '.csv'; document.body.appendChild(a); a.click(); a.remove();
  }
  function waGet(kind, rg, f, extra) {
    var p = { from: rg.from.toISOString(), to: rg.to.toISOString(), filters: JSON.stringify(f) }; Object.keys(extra || {}).forEach(function (k) { p[k] = extra[k]; });
    return api('/admin/web-analytics/' + kind + qs(p));
  }
  function waHeat(list) {
    var max = Math.max.apply(null, (list || []).map(function (x) { return x[2]; }).concat([1]));
    var cell = {}; (list || []).forEach(function (x) { cell[x[0] + '-' + x[1]] = x[2]; });
    var days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], hours = []; for (var h = 0; h < 24; h++) hours.push(h);
    return '<div class="wa-heat"><span></span>' + hours.map(function (hh) { return '<span class="h">' + (hh % 3 === 0 ? hh : '') + '</span>'; }).join('') +
      days.map(function (dn, i) { return '<span class="d">' + dn + '</span>' + hours.map(function (hh) { var n = cell[(i + 1) + '-' + hh] || 0; return '<i style="opacity:' + (n ? (0.15 + 0.85 * n / max).toFixed(2) : 0.06) + '" title="' + dn + ' ' + hh + ':00 · ' + n + ' page views"></i>'; }).join(''); }).join('') + '</div>';
  }

  PAGES['web-analytics'] = function (r) {
    var q = r.q, tab = q.tab || 'overview', rg = waRange(q), f = waFilters(q);
    WA_CSV = {};
    shell('web-analytics', 'Website analytics', 'First-party analytics for rentcreeb.com: no third-party trackers and no IP addresses stored. Visitors whose browser asks not to be tracked are not counted.');
    var chips = Object.keys(f).map(function (k) {
      var nf = {}; Object.keys(f).forEach(function (x) { if (x !== k) nf[x] = f[x]; });
      return '<a class="wa-chip on" href="#' + waHash(q, { f: JSON.stringify(nf) }) + '" title="Remove this filter">' + esc((WA_FILTER_LABEL[k] || k) + ': ' + f[k]) + ' ✕</a>';
    }).join('');
    var head = tabs(WA_TABS, tab, function (t) { return waHash(q, { tab: t }); }) +
      (tab === 'realtime' ? '' : '<div class="row wa-bar">' + WA_RANGES.map(function (x) { return '<a class="wa-chip' + (rg.key === x[0] ? ' on' : '') + '" href="#' + waHash(q, { range: x[0], from: '', to: '' }) + '">' + esc(x[1]) + '</a>'; }).join('') +
        '<form class="row wa-custom" id="waCustom"><input type="date" name="from" value="' + esc(q.from || '') + '"/><span class="faint">to</span><input type="date" name="to" value="' + esc(q.to || '') + '"/><button class="btn sm">Apply</button></form></div>') +
      (chips ? '<div class="row wa-bar"><span class="faint">Filtered by</span>' + chips + '<a class="faint" href="#' + waHash(q, { f: '' }) + '">Clear all</a></div>' : '');
    var after = function () {
      bind('[data-csv]', function (id) { waCsvDownload(id); });
      $$('.wa-f').forEach(function (a) {
        a.onclick = function (e) { e.preventDefault(); var nf = {}; Object.keys(f).forEach(function (x) { nf[x] = f[x]; }); nf[a.getAttribute('data-k')] = a.getAttribute('data-v'); location.hash = '#' + waHash(q, { f: JSON.stringify(nf) }); };
      });
      var cf = $('#waCustom'); if (cf) cf.onsubmit = function (e) { e.preventDefault(); if (cf.from.value && cf.to.value) location.hash = '#' + waHash(q, { range: 'custom', from: cf.from.value, to: cf.to.value }); };
    };
    var notReady = function (j) { if (j && j.data && j.data.notReady) { view(head + section('Not switched on yet', '<p class="faint">Run migration 056_web_analytics.sql, then deploy the backend and the website. Data appears as soon as people visit.</p>')); return true; } return false; };
    var done = function (html) { view(head + html); after(); };

    if (tab === 'overview') return Promise.all([waGet('overview', rg, f), waGet('pages', rg, f), waGet('sources', rg, f), waGet('audience', rg, f)]).then(function (res) {
      if (notReady(res[0])) return;
      var o = res[0].data || {}, p = res[0].previous || {}, pages = (res[1].data || {}).pages || [], src = res[2].data || {}, au = res[3].data || {};
      var tiles = [
        [waNum(o.visitors), 'Visitors', waDelta(o.visitors, p.visitors)], [waNum(o.sessions), 'Sessions', waDelta(o.sessions, p.sessions)], [waNum(o.pageviews), 'Page views', waDelta(o.pageviews, p.pageviews)],
        [waNum(o.pagesPerSession), 'Pages / session', waDelta(o.pagesPerSession, p.pagesPerSession)], [waDur(o.avgSessionSec), 'Avg session', waDelta(o.avgSessionSec, p.avgSessionSec)],
        [waPct(o.bounceRate), 'Bounce rate', waDelta(o.bounceRate, p.bounceRate, true)], [waNum(o.newVisitors), 'New visitors', waDelta(o.newVisitors, p.newVisitors)],
        [waNum(o.signedInVisitors), 'Signed-in visitors', waDelta(o.signedInVisitors, p.signedInVisitors)], [waDur(o.avgTimeOnPageSec), 'Avg time on page', waDelta(o.avgTimeOnPageSec, p.avgTimeOnPageSec)],
        [waNum(o.events), 'Events', waDelta(o.events, p.events)]];
      var pv = (o.series || []).map(function (s) { return { label: waLabel(s.t), value: s.pageviews }; });
      var vi = (o.series || []).map(function (s) { return { label: waLabel(s.t), value: s.visitors }; });
      done('<div class="grid cols-4">' + tiles.map(function (t) { return '<div class="card stat kpi"><span class="l">' + esc(t[1]) + '</span><span class="n">' + t[0] + '</span><div>' + t[2] + ' <span class="faint">vs previous period</span></div></div>'; }).join('') + '</div>' +
        '<div class="grid cols-2">' + section('Page views', waBars(pv, 'page views')) + section('Visitors', waBars(vi, 'visitors')) + '</div>' +
        '<div class="grid cols-2">' +
          waTable('top-pages', 'Top pages', ['Page', 'Views', 'Visitors'], pages.slice(0, 10), function (x) { return [{ text: x.path, filter: x.path }, { text: waNum(x.views), csv: x.views }, { text: waNum(x.visitors), csv: x.visitors }]; }, 'path') +
          waTable('channels', 'Channels', ['Channel', 'Sessions', 'Conversion'], src.channels, function (x) { return [{ text: x.key, filter: x.key }, { text: waNum(x.sessions), csv: x.sessions }, { text: waPct(x.conversionRate), csv: x.conversionRate }]; }, 'channel') +
          waBreak('devices', 'Devices', au.devices, 'device') + waBreak('countries', 'Countries', (au.countries || []).slice(0, 10), 'country') +
        '</div>');
    }).catch(fail);

    if (tab === 'realtime') {
      var load = function () {
        return waGet('realtime', rg, f).then(function (j) {
          if (notReady(j)) return;
          var d = j.data || {};
          done('<div class="grid cols-4"><div class="card stat kpi"><span class="l">Active now (last 5 minutes)</span><span class="n">' + waNum(d.activeVisitors) + '</span><div class="faint">' + waNum(d.activeSignedIn) + ' signed in · refreshes every 15 seconds</div></div></div>' +
            section('Page views per minute (last 30 minutes)', waBars((d.perMinute || []).map(function (m) { return { label: m.t, value: m.pageviews }; }), 'page views')) +
            '<div class="grid cols-2">' + waTable('rt-pages', 'Pages being viewed', ['Page', 'Visitors'], d.pagesNow, function (x) { return [{ text: x.path }, { text: waNum(x.visitors), csv: x.visitors }]; }, null, 'Nobody on the site right now.') +
              waTable('rt-countries', 'Where from', ['Country', 'Visitors'], d.countries, function (x) { return [{ text: x.key }, { text: waNum(x.visitors), csv: x.visitors }]; }, null, 'Nobody on the site right now.') + '</div>' +
            waTable('rt-recent', 'Latest activity', ['When', 'What', 'Page', 'From', 'Device'], d.recent, function (x) {
              return [{ text: ago(x.ts), csv: x.ts }, { html: x.type === 'pageview' ? 'Page view' : x.type === 'error' ? badge('Error', 'danger') + ' ' + esc(x.name || '') : badge(WA_EVENT_NAMES[x.name] || x.name || x.type, 'ok'), csv: x.type + ' ' + (x.name || '') },
                { text: x.path }, { text: [x.city, x.country].filter(Boolean).join(', ') + (x.channel ? ' · ' + x.channel : '') + (x.signedIn ? ' · signed in' : '') }, { text: x.device || '' }];
            }, null, 'No activity in the last 30 minutes.'));
        }).catch(fail);
      };
      pageTimer = setInterval(function () { if (document.visibilityState === 'visible') load(); }, 15000);
      return load();
    }

    if (tab === 'pages') return waGet('pages', rg, f).then(function (j) {
      if (notReady(j)) return; var d = j.data || {};
      done(waTable('pages', 'Pages', ['Page', 'Views', 'Visitors', 'Entries', 'Exits', 'Exit rate', 'Bounce (entries)', 'Avg time', 'Scroll'], d.pages, function (x) {
          return [{ html: esc(x.path) + ' <a href="' + esc(WA_SITE + x.path) + '" target="_blank" rel="noopener" class="faint" title="Open on the website">↗</a>' + (x.title ? '<div class="faint">' + esc(x.title) + '</div>' : ''), csv: x.path, filter: x.path },
            { text: waNum(x.views), csv: x.views }, { text: waNum(x.visitors), csv: x.visitors }, { text: waNum(x.entries), csv: x.entries }, { text: waNum(x.exits), csv: x.exits },
            { text: waPct(x.exitRate), csv: x.exitRate }, { text: waPct(x.bounceRate), csv: x.bounceRate }, { text: waDur(x.avgTimeSec), csv: x.avgTimeSec }, { text: x.avgScroll ? x.avgScroll + '%' : '—', csv: x.avgScroll }];
        }, 'path') +
        waTable('not-found', 'Broken links (404)', ['Address', 'Hits'], d.notFound, function (x) { return [{ text: x.path }, { text: waNum(x.hits), csv: x.hits }]; }, null, 'No broken links hit in this period.'));
    }).catch(fail);

    if (tab === 'sources') return waGet('sources', rg, f).then(function (j) {
      if (notReady(j)) return; var d = j.data || {};
      done(waTable('channels', 'Channels', ['Channel', 'Sessions', 'Visitors', 'Bounce', 'Sign-ups', 'Bookings / payments', 'Conversion'], d.channels, function (x) {
          return [{ text: x.key, filter: x.key }, { text: waNum(x.sessions), csv: x.sessions }, { text: waNum(x.visitors), csv: x.visitors }, { text: waPct(x.bounceRate), csv: x.bounceRate }, { text: waNum(x.signUps), csv: x.signUps }, { text: waNum(x.conversions), csv: x.conversions }, { text: waPct(x.conversionRate), csv: x.conversionRate }];
        }, 'channel') +
        '<div class="grid cols-2">' + waTable('referrers', 'Referring sites', ['Site', 'Sessions', 'Sign-ups'], d.referrers, function (x) { return [{ text: x.key, filter: x.key }, { text: waNum(x.sessions), csv: x.sessions }, { text: waNum(x.signUps), csv: x.signUps }]; }, 'source') +
        waTable('campaigns', 'Campaigns (UTM)', ['Campaign', 'Source / medium', 'Sessions', 'Sign-ups', 'Conversions'], d.campaigns, function (x) {
          return [{ text: x.campaign || '(none)', filter: x.campaign || null }, { text: [x.source, x.medium].filter(Boolean).join(' / ') }, { text: waNum(x.sessions), csv: x.sessions }, { text: waNum(x.signUps), csv: x.signUps }, { text: waNum(x.conversions), csv: x.conversions }];
        }, 'campaign', 'No tagged campaigns. Add ?utm_source=…&utm_campaign=… to the links you share.') + '</div>' +
        section('Tagging links', '<p class="faint">Add <code>utm_source</code>, <code>utm_medium</code> and <code>utm_campaign</code> to links in ads, emails, WhatsApp broadcasts and flyers, for example <code>' + esc(WA_SITE) + '/for-rent?utm_source=whatsapp&amp;utm_medium=social&amp;utm_campaign=dec-promo</code>, to see them here.</p>'));
    }).catch(fail);

    if (tab === 'audience') return waGet('audience', rg, f).then(function (j) {
      if (notReady(j)) return; var d = j.data || {}; var nv = d.newVsReturning || {};
      done('<div class="grid cols-4"><div class="card stat kpi"><span class="l">New visitors</span><span class="n">' + waNum(nv.new) + '</span></div><div class="card stat kpi"><span class="l">Returning visitors</span><span class="n">' + waNum(nv.returning) + '</span></div></div>' +
        section('When people visit (Lagos time)', waHeat(d.heatmap)) +
        '<div class="grid cols-2">' + waBreak('devices', 'Devices', d.devices, 'device') + waBreak('browsers', 'Browsers', d.browsers, 'browser') + waBreak('os', 'Operating systems', d.os, 'os') +
        waTable('screens', 'Screen sizes', ['Screen', 'Visitors'], d.screens, function (x) { return [{ text: x.key }, { text: waNum(x.visitors), csv: x.visitors }]; }) +
        waBreak('countries', 'Countries', d.countries, 'country') + waBreak('regions', 'Regions / states', d.regions, 'region') + waBreak('cities', 'Cities', d.cities, 'city') + waBreak('languages', 'Languages', d.languages, 'lang') +
        waTable('roles', 'Who (signed-in role)', ['Role', 'Visitors', 'Page views'], d.roles, function (x) { return [{ text: x.key === 'guest' ? 'Not signed in' : String(x.key).replace(/_/g, ' '), filter: x.key }, { text: waNum(x.visitors), csv: x.visitors }, { text: waNum(x.pageviews), csv: x.pageviews }]; }, 'role') +
        waTable('top-users', 'Most active signed-in people', ['Person', 'Role', 'Page views', 'Last seen'], d.topUsers, function (x) {
          return [{ html: userLink({ id: x.userId, first_name: x.name || x.email || 'User' }), csv: x.name || x.email }, { text: String(x.role || '').replace(/_/g, ' ') }, { text: waNum(x.pageviews), csv: x.pageviews }, { text: ago(x.lastSeen), csv: x.lastSeen }];
        }) + '</div>');
    }).catch(fail);

    if (tab === 'events') return waGet('events', rg, f).then(function (j) {
      if (notReady(j)) return; var d = j.data || {};
      done(waTable('events', 'Events', ['Event', 'Count', 'Visitors', 'Sessions'], d.events, function (x) { return [{ html: esc(WA_EVENT_NAMES[x.name] || x.name) + ' <span class="faint">' + esc(x.name) + '</span>', csv: x.name }, { text: waNum(x.count), csv: x.count }, { text: waNum(x.visitors), csv: x.visitors }, { text: waNum(x.sessions), csv: x.sessions }]; }) +
        '<div class="grid cols-2">' + waTable('searches', 'What people search for', ['Search', 'Page', 'Searches', 'Visitors'], d.searches, function (x) { return [{ text: x.term }, { text: '/' + x.page }, { text: waNum(x.count), csv: x.count }, { text: waNum(x.visitors), csv: x.visitors }]; }, null, 'No searches in this period.') +
        waTable('listings', 'Most viewed listings and projects', ['Page', 'Views', 'Visitors'], d.listings, function (x) { return [{ html: esc(x.path) + ' <a href="' + esc(WA_SITE + x.path) + '" target="_blank" rel="noopener" class="faint">↗</a>', csv: x.path, filter: x.path }, { text: waNum(x.views), csv: x.views }, { text: waNum(x.visitors), csv: x.visitors }]; }, 'path') +
        waTable('labels', 'Event details', ['Event', 'Detail', 'Count'], d.labels, function (x) { return [{ text: WA_EVENT_NAMES[x.name] || x.name }, { text: x.label }, { text: waNum(x.count), csv: x.count }]; }) +
        waTable('scroll', 'How far people scroll', ['Depth', 'Page views'], d.scroll, function (x) { return [{ text: x.key }, { text: waNum(x.pages), csv: x.pages }]; }) + '</div>');
    }).catch(fail);

    if (tab === 'funnel') {
      var steps = null; try { steps = q.steps ? JSON.parse(q.steps) : null; } catch (e) { steps = null; }
      var ff = {}; Object.keys(f).forEach(function (k) { ff[k] = f[k]; }); if (steps) ff.steps = steps;
      return waGet('funnel', rg, ff).then(function (j) {
        if (notReady(j)) return; var st = (j.data || {}).steps || []; var first = st.length ? st[0].sessions || 0 : 0;
        var bars = st.map(function (s, i) {
          var pctAll = first ? 100 * s.sessions / first : 0; var prev = i ? st[i - 1].sessions : 0; var stepPct = i && prev ? 100 * s.sessions / prev : null;
          return '<div class="wa-step"><div class="row between"><b>' + (i + 1) + '. ' + esc(s.label) + '</b><span>' + waNum(s.sessions) + ' sessions · ' + pctAll.toFixed(1) + '% of all' + (stepPct != null ? ' · ' + stepPct.toFixed(1) + '% from the step before' : '') + '</span></div><span class="wa-share big"><i style="width:' + pctAll.toFixed(1) + '%"></i></span></div>';
        }).join('');
        var text = (steps || []).map(function (s) { return [s.label || '', s.type, s.value].join(' | '); }).join('\n');
        done(section(steps ? 'Your funnel' : 'Visit → listing → sign-up → booking', bars || '<div class="empty">No sessions in this period.</div>') +
          section('Build your own funnel', '<p class="faint">One step per line: <code>label | path | /page*</code> or <code>label | event | event_name</code>. End a path with * for “starts with”; separate alternatives with |. Steps only count in order within a visit.</p>' +
            '<form id="waFunnel" class="stack"><textarea name="steps" rows="5" placeholder="Rent search | path | /for-rent*&#10;Viewed a listing | path | /property/*&#10;Messaged | event | enquiry_sent&#10;Paid | event | inspection_booked">' + esc(text) + '</textarea><div class="row"><button class="btn sm">Show funnel</button>' + (steps ? '<a class="btn sm ghost" href="#' + waHash(q, { steps: '' }) + '">Back to default</a>' : '') + '</div></form>'));
        var fm = $('#waFunnel'); if (fm) fm.onsubmit = function (e) {
          e.preventDefault();
          var list = fm.steps.value.split('\n').map(function (l) { var p = l.split('|').map(function (x) { return x.trim(); }); if (p.length < 3) return null; return { label: p[0] || p.slice(2).join('|'), type: p[1] === 'event' ? 'event' : 'path', value: p.slice(2).join('|') }; }).filter(Boolean);
          if (list.length < 2) return toast('Add at least two steps', 'err');
          location.hash = '#' + waHash(q, { steps: JSON.stringify(list.slice(0, 8)) });
        };
      }).catch(fail);
    }

    if (tab === 'vitals') return waGet('vitals', rg, f).then(function (j) {
      if (notReady(j)) return; var d = j.data || {};
      var INFO = { LCP: ['Largest Contentful Paint', 'ms', 'How fast the main content shows'], INP: ['Interaction to Next Paint', 'ms', 'How fast the page responds to taps'], CLS: ['Cumulative Layout Shift', '', 'How much the page jumps around'],
        FCP: ['First Contentful Paint', 'ms', 'When anything first shows'], TTFB: ['Time to First Byte', 'ms', 'How fast the server answers'] };
      var cards = (d.metrics || []).map(function (m) {
        var i = INFO[m.name] || [m.name, '', '']; var tot = m.samples || 1; var tone = m.p75 <= m.goodThreshold ? 'ok' : m.p75 <= m.poorThreshold ? 'warn' : 'danger';
        return '<div class="card stat kpi"><span class="l">' + esc(i[0]) + '</span><span class="n">' + esc(m.name === 'CLS' ? Number(m.p75).toFixed(3) : waNum(Math.round(m.p75)) + ' ' + i[1]) + ' ' + badge(tone === 'ok' ? 'Good' : tone === 'warn' ? 'Needs work' : 'Poor', tone) + '</span>' +
          '<div class="wa-vital"><i class="g" style="width:' + (100 * m.good / tot).toFixed(1) + '%"></i><i class="n" style="width:' + (100 * m.needsImprovement / tot).toFixed(1) + '%"></i><i class="p" style="width:' + (100 * m.poor / tot).toFixed(1) + '%"></i></div>' +
          '<span class="faint">' + esc(i[2]) + ' · 75th percentile of ' + waNum(m.samples) + ' visits</span></div>';
      }).join('');
      done('<div class="grid cols-4">' + (cards || '<div class="empty">No measurements yet.</div>') + '</div>' +
        waTable('vitals-pages', 'By page (75th percentile)', ['Page', 'Samples', 'LCP (ms)', 'INP (ms)', 'CLS', 'TTFB (ms)'], d.byPage, function (x) { return [{ text: x.path, filter: x.path }, { text: waNum(x.samples), csv: x.samples }, { text: x.LCP == null ? '—' : waNum(x.LCP), csv: x.LCP }, { text: x.INP == null ? '—' : waNum(x.INP), csv: x.INP }, { text: x.CLS == null ? '—' : x.CLS, csv: x.CLS }, { text: x.TTFB == null ? '—' : waNum(x.TTFB), csv: x.TTFB }]; }, 'path') +
        waTable('vitals-devices', 'By device (75th percentile)', ['Device', 'Samples', 'LCP (ms)', 'INP (ms)', 'CLS'], d.byDevice, function (x) { return [{ text: x.device, filter: x.device }, { text: waNum(x.samples), csv: x.samples }, { text: x.LCP == null ? '—' : waNum(x.LCP), csv: x.LCP }, { text: x.INP == null ? '—' : waNum(x.INP), csv: x.INP }, { text: x.CLS == null ? '—' : x.CLS, csv: x.CLS }]; }, 'device') +
        section('What good looks like', '<p class="faint">Google’s targets for 75% of visits: LCP under 2.5 s, INP under 200 ms, CLS under 0.1. These are measured on real visitors’ phones and computers.</p>'));
    }).catch(fail);

    if (tab === 'errors') return waGet('errors', rg, f).then(function (j) {
      if (notReady(j)) return; var d = j.data || {};
      done(waTable('errors', 'JavaScript errors (' + waNum(d.total) + ')', ['Error', 'Count', 'Sessions', 'Pages', 'Browsers', 'Last seen'], d.errors, function (x) {
        return [{ html: '<code>' + esc(x.message) + '</code>' + (x.source ? '<div class="faint">' + esc(x.source) + '</div>' : ''), csv: x.message }, { text: waNum(x.count), csv: x.count }, { text: waNum(x.sessions), csv: x.sessions },
          { text: (x.paths || []).join(', ') }, { text: (x.browsers || []).join(', ') }, { text: ago(x.lastSeen), csv: x.lastSeen }];
      }, null, 'No errors recorded in this period.'));
    }).catch(fail);
    return done('<div class="empty">Unknown report.</div>');
  };
  PAGES['business-tools'] = function (r) {
    var tab = r.q.tab || 'campaigns';
    shell('business-tools', 'Business tools', 'Campaigns people send to their own tenants, leads, buyers and customers; bulk imports; the work assistant; accounting exports. SMS is paid from the sender’s wallet.');
    var head = tabs([['campaigns', 'Campaigns'], ['usage', 'Usage']], tab, function (t) { return '/business-tools?tab=' + t; });
    if (tab === 'usage') return api('/admin/business-tools/usage').then(function (j) {
      var obj = function (o) { var k = Object.keys(o || {}); return k.length ? k.map(function (x) { return esc(x) + ': <b>' + esc(o[x]) + '</b>'; }).join(' · ') : '<span class="faint">None</span>'; };
      view(head + section('Last 30 days', kv([['Imports by kind', obj(j.importsByKind)], ['Assistant suggestions', obj(j.assistantActions.byKind)], ['Suggestion outcomes', obj(j.assistantActions.byStatus)],
        ['Accounting exports', obj(j.exportsByFormat)], ['Connected books', obj(j.connections)], ['Live sync switched on', 'Xero ' + (j.syncAvailable.xero ? badge('on', 'ok') : badge('off')) + ' · QuickBooks ' + (j.syncAvailable.quickbooks ? badge('on', 'ok') : badge('off'))]])) +
        section('Recent imports', table(['Person', 'Kind', 'Rows', 'Status', 'When'], j.imports || [], function (x) { return '<tr><td>' + userLink(x.user) + '</td><td>' + esc(x.kind) + '</td><td class="num">' + esc(x.created_rows) + '</td><td>' + statusBadge(x.status) + '</td><td class="num">' + ago(x.created_at) + '</td></tr>'; }, 'No imports.')));
    }).catch(fail);
    return api('/admin/user-campaigns?status=' + (r.q.status || 'all')).then(function (j) {
      var st = j.stats || {};
      view(head + section('Last 30 days', kv([['Emails delivered', esc(st.emails30d || 0)], ['SMS delivered', esc(st.sms30d || 0)], ['SMS paid (net of refunds)', naira(st.smsRevenue30dKobo || 0)], ['Opt-outs', esc(st.optOuts30d || 0)]])) +
        tabs([['all', 'All'], ['sending', 'Sending'], ['scheduled', 'Scheduled'], ['sent', 'Sent'], ['cancelled', 'Stopped / cancelled']], r.q.status || 'all', function (t) { return '/business-tools?tab=campaigns&status=' + t; }) +
        section('Campaigns', table(['Sender', 'Channel', 'Audience', 'Message', 'Status', 'Reach', 'Paid', ''], j.campaigns || [], function (c) {
          return '<tr><td>' + userLink(c.sender) + '</td><td>' + esc(c.channel) + '</td><td>' + esc((c.audience || {}).source || '') + '</td><td>' + (c.subject ? '<b>' + esc(c.subject) + '</b><br>' : '') + '<span class="faint">' + esc(String(c.body || '').slice(0, 140)) + '</span></td><td>' + statusBadge(c.status) +
            '</td><td class="num">' + esc(c.sent_count) + '/' + esc(c.recipient_count) + (c.failed_count ? ' <span class="faint">(' + esc(c.failed_count) + ' failed)</span>' : '') + '</td><td class="num">' + (c.charged_kobo ? naira(c.charged_kobo - (c.refunded_kobo || 0)) : '—') +
            '</td><td>' + (['draft', 'scheduled', 'sending'].indexOf(c.status) >= 0 && !isManager() ? '<button class="btn sm ghost-danger" data-cstop="' + esc(c.id) + '">Stop</button>' : '') + '</td></tr>';
        }, 'No campaigns yet.')));
      bind('[data-cstop]', function (id) { reason('Stop campaign', 'Why? (sent to the sender; unsent SMS is credited back to their wallet)').then(function (m) { if (m) act(post('/admin/user-campaigns/' + id + '/stop', { reason: m.reason }), 'Stopped'); }); });
    }).catch(fail);
  };
  /** Co-Tenancy (migration 058): consent reviews, listing moderation, application patterns, money, disputes, replacements. */
  // ═════════ All issues ═════════
  /** Everything users have raised in the app that still needs someone: support, complaints, disputes, reports, escalations. */
  PAGES.issues = function (r) {
    var src = r.q.source || ''; var urgent = r.q.urgent === 'true';
    shell('issues', 'All issues', 'Every open issue raised in the app, in one place: support requests, complaints, maintenance tickets that are escalated or late, disputes and reports. Open one to handle it on its own page.');
    return api('/admin/issues' + qs({ source: src || undefined, urgent: urgent ? 'true' : undefined })).then(function (j) {
      var counts = j.counts || {}; var all = Object.keys(counts).reduce(function (s, k) { return s + counts[k]; }, 0);
      var chips = [['', 'All', src ? all : j.total]].concat((j.sources || []).filter(function (s) { return counts[s.key] || s.key === src; }).map(function (s) { return [s.key, s.label, counts[s.key] || 0]; }));
      var head = '<div class="row" style="flex-wrap:wrap;gap:6px;margin-bottom:12px">' + chips.map(function (c) {
        return '<a class="btn sm' + (c[0] === src ? ' ok' : '') + '" href="#/issues' + qs({ source: c[0] || undefined, urgent: urgent ? 'true' : undefined }) + '">' + esc(c[1]) + ' <b>' + esc(String(c[2])) + '</b></a>';
      }).join('') + '<a class="btn sm' + (urgent ? ' danger' : '') + '" href="#/issues' + qs({ source: src || undefined, urgent: urgent ? undefined : 'true' }) + '">' + (urgent ? 'Showing urgent only' : 'Urgent only') + '</a></div>';
      var list = j.issues || [];
      var who = function (p) { return p && p.id ? '<a href="#/users/' + esc(p.id) + '">' + esc(p.name || 'User') + '</a>' : '—'; };
      view(head + (j.skipped && j.skipped.length ? '<div class="alert warn" style="margin-bottom:12px">Not checked (table missing, run its migration): ' + esc(j.skipped.join(', ')) + '</div>' : '') +
        section(list.length + ' open', table(['Raised', 'Type', 'Issue', 'By', 'Against', 'Status', ''], list, function (x, i) {
          var det = Object.keys(x.detail || {}).filter(function (k) { return x.detail[k] != null && x.detail[k] !== ''; }).map(function (k) { var v = x.detail[k]; return '<b>' + esc(k) + ':</b> ' + esc(/Kobo$/.test(k) ? naira(v) : Array.isArray(v) ? v.join(', ') : String(v)); }).join('<br>');
          return '<tr><td class="num">' + ago(x.createdAt) + '</td><td>' + esc(x.label) + (x.urgent ? ' ' + badge('Urgent', 'bad') : '') + '</td><td>' + (x.ref ? '<span class="faint">' + esc(x.ref) + '</span> ' : '') + esc(x.title || '') +
            (det ? '<details><summary class="faint">Details</summary><div class="faint">' + det + '</div></details>' : '') + '</td><td>' + who(x.raisedBy) + '</td><td>' + who(x.against) +
            '</td><td>' + statusBadge(x.status) + '</td><td><a class="btn sm" href="' + esc(x.link) + '">Open</a></td></tr>';
        }, 'Nothing open. Everything raised in the app has been handled.')));
    }).catch(fail);
  };

  // ═════════ App activity ═════════
  /** Read-only lists of app activity without a page of their own: shortlet bookings, bill payments, leases, screening, roommates, invoices. */
  var ACT_KINDS = [['live', 'Live'], ['shortlets', 'Shortlet bookings'], ['utilities', 'Bill payments'], ['leases', 'Lease agreements'], ['screening', 'Tenant screening'], ['roommates', 'Roommate requests'], ['job_invoices', 'Artisan invoices'], ['business_docs', 'Quotes & invoices']];
  /**
   * App activity. "Live" streams what people do across the app as it happens (GET /admin/live?activity=1: one shared
   * server watcher, server-sent events). The other tabs are read-only lists that refresh themselves when a new row of
   * their kind arrives. New items are added to the page one by one (no full re-render); the stream closes a minute
   * after the tab is hidden and resumes, with recent history, when you come back.
   */
  PAGES.activity = function (r) {
    var kind = r.q.kind || 'live'; var page = Number(r.q.page || 1);
    shell('activity', 'App activity', kind === 'live' ? 'Everything happening in the app, live: sign-ups, payments, listings, bookings, ID checks, support and more.' : 'What people are doing in the app in areas without their own admin page. Read-only; open a person to act on their account. Updates live.');
    var head = tabs(ACT_KINDS.map(function (k) { return k[0] === 'live' ? ['live', '● Live'] : k; }), kind, function (t) { return '/activity?kind=' + t; });
    var onItems = null; // what the current tab does with new activity
    var hiddenTimer = null;
    var open = function () {
      if (pageStream) return;
      pageStream = liveStream({ activity: '1' }, function (type, e) { if (onItems && (type === 'history' || type === 'activity')) onItems(e.items || [], type === 'history', e.kinds); }, function (on) {
        var d = $('#live-state'); if (d) { d.className = 'live-state ' + (on ? 'on' : 'off'); d.lastChild.textContent = on ? 'Live' : 'Reconnecting…'; }
      });
    };
    var closeStream = function () { if (pageStream) { pageStream.close(); pageStream = null; } };
    var vis = function () {
      if (!document.getElementById('view') || location.hash.indexOf('#/activity') !== 0) { document.removeEventListener('visibilitychange', vis); return; }
      clearTimeout(hiddenTimer);
      if (document.visibilityState === 'hidden') hiddenTimer = setTimeout(function () { closeStream(); var d = $('#live-state'); if (d) { d.className = 'live-state off'; d.lastChild.textContent = 'Paused'; } }, 60000);
      else open();
    };
    document.addEventListener('visibilitychange', vis);
    pageLeave = function () { clearTimeout(hiddenTimer); document.removeEventListener('visibilitychange', vis); };

    if (kind === 'live') return liveFeed(head, function (fn) { onItems = fn; open(); });

    var cell = function (c, v) {
      if (v == null || v === '') return '<span class="faint">—</span>';
      if (c.type === 'user') return '<a href="#/users/' + esc(v.id) + '">' + esc(v.name || 'User') + '</a>';
      if (c.type === 'money') return naira(v);
      if (c.type === 'date') return '<span class="num" data-ago="' + esc(v) + '">' + ago(v) + '</span>';
      if (c.type === 'status') return '<a href="#/activity' + qs({ kind: kind, status: v }) + '">' + statusBadge(v) + '</a>';
      return esc(String(v));
    };
    var seen = null;
    var load = function (quiet) {
      return api('/admin/activity' + qs({ kind: kind, status: r.q.status, page: page })).then(function (j) {
        var ids = (j.rows || []).map(function (x) { return x.id; });
        var fresh = seen ? ids.filter(function (id) { return seen.indexOf(id) < 0; }) : [];
        seen = ids;
        var y = window.scrollY;
        view(head + '<div class="row between" style="margin:-4px 0 10px"><span id="live-state" class="live-state"><i></i>Connecting…</span><span class="faint" id="live-note"></span></div>' + (j.unavailable ? '<div class="card empty">' + esc(j.unavailable) + '</div>' :
          (r.q.status ? '<p>Showing status <b>' + esc(r.q.status.replace(/_/g, ' ')) + '</b> · <a href="#/activity?kind=' + esc(kind) + '">Show all</a></p>' : '') +
          section(j.total + ' record' + (j.total === 1 ? '' : 's'), table((j.cols || []).map(function (c) { return c.label; }), j.rows || [], function (x) {
            return '<tr' + (fresh.indexOf(x.id) >= 0 ? ' class="flash"' : '') + '>' + (j.cols || []).map(function (c) { return '<td>' + cell(c, x[c.key]) + '</td>'; }).join('') + '</tr>';
          }, 'Nothing yet.')) +
          '<div class="row" style="justify-content:center;gap:8px">' + (page > 1 ? '<a class="btn sm" href="#/activity' + qs({ kind: kind, status: r.q.status, page: page - 1 }) + '">Previous</a>' : '') + (page * (j.per || 50) < j.total ? '<a class="btn sm" href="#/activity' + qs({ kind: kind, status: r.q.status, page: page + 1 }) + '">Next</a>' : '') + '</div>'));
        if (quiet) window.scrollTo(0, y);
        if (pageStream) { var d = $('#live-state'); if (d) { d.className = 'live-state on'; d.lastChild.textContent = 'Live'; } }
        if (fresh.length) { var n = $('#live-note'); if (n) n.textContent = fresh.length + ' new just now'; }
      });
    };
    var soon = null;
    return load(false).then(function () {
      // Only page 1 of an unfiltered list changes when something new happens.
      onItems = function (items, history) {
        if (history || page !== 1) return;
        if (!items.some(function (i) { return i.kind === kind; })) return;
        clearTimeout(soon); soon = setTimeout(function () { load(true).catch(function () {}); }, 600);
      };
      open();
    }).catch(fail);
  };

  function liveFeed(head, subscribe) {
    var MAX = 200; var filter = 'all'; var paused = false; var held = []; var count = 0; var known = {};
    view(head +
      '<div class="card live-card">' +
      '<div class="live-bar"><span id="live-state" class="live-state"><i></i>Connecting…</span>' +
      '<span class="faint" id="live-count"></span><span style="flex:1"></span>' +
      '<select class="input sm" id="live-filter" aria-label="Show"><option value="all">Everything</option></select>' +
      '<button class="btn sm" id="live-pause" type="button">Pause</button></div>' +
      '<div id="live-held" class="live-held" hidden></div>' +
      '<ul class="live-feed" id="live-feed"><li class="empty">Waiting for activity…</li></ul></div>');
    var feed = $('#live-feed');
    var row = function (i) {
      var who = i.who ? '<a href="#/users/' + esc(i.who.id) + '">' + esc(i.who.name) + '</a>' : '<span class="faint">Someone</span>';
      return '<li class="live-item k-' + esc(i.kind) + '" data-kind="' + esc(i.kind) + '"' + (filter !== 'all' && filter !== i.kind ? ' hidden' : '') + '>' +
        '<span class="live-dot"></span><div class="live-main"><div>' + who + ' <span class="live-text">' + esc(i.text) + '</span></div>' +
        '<div class="live-meta">' + badge(i.label) + (i.status ? ' ' + statusBadge(i.status) : '') + (i.amountKobo ? ' <b class="num">' + naira(i.amountKobo) + '</b>' : '') + ' · <span class="num" data-ago="' + esc(i.at) + '">' + ago(i.at) + '</span></div></div>' +
        (i.link ? '<a class="btn sm ghost" href="' + esc(i.link) + '">Open</a>' : '') + '</li>';
    };
    var add = function (items, animate) {
      items = items.filter(function (i) { var k = i.kind + ':' + i.id; if (known[k]) return false; known[k] = 1; return true; });
      if (!items.length) return;
      var empty = feed.querySelector('.empty'); if (empty) empty.remove();
      // Oldest first, each inserted at the top, so the newest ends up first.
      var html = items.slice().sort(function (a, b) { return String(a.at).localeCompare(String(b.at)); }).map(row).reverse().join('');
      feed.insertAdjacentHTML('afterbegin', html);
      if (animate) for (var n = 0, el = feed.firstElementChild; n < items.length && el; n++, el = el.nextElementSibling) el.classList.add('flash');
      while (feed.children.length > MAX) feed.lastElementChild.remove();
      count += animate ? items.length : 0;
      var c = $('#live-count'); if (c && count) c.textContent = count + ' new since you opened this';
    };
    var showHeld = function () {
      var h = $('#live-held'); if (!h) return;
      h.hidden = !held.length; h.innerHTML = held.length ? '<button class="btn sm" type="button">Show ' + held.length + ' new</button>' : '';
      if (held.length) h.firstChild.onclick = function () { var x = held; held = []; showHeld(); add(x, true); };
    };
    $('#live-pause').onclick = function () {
      paused = !paused; this.textContent = paused ? 'Resume' : 'Pause';
      if (!paused && held.length) { var x = held; held = []; add(x, true); } showHeld();
    };
    $('#live-filter').onchange = function () {
      filter = this.value;
      Array.prototype.forEach.call(feed.querySelectorAll('.live-item'), function (li) { li.hidden = filter !== 'all' && li.getAttribute('data-kind') !== filter; });
    };
    // Relative times stay right without re-rendering anything else.
    pageTimer = setInterval(function () {
      if (document.visibilityState !== 'visible') return;
      Array.prototype.forEach.call(document.querySelectorAll('#view [data-ago]'), function (el) { el.textContent = ago(el.getAttribute('data-ago')); });
    }, 30000);
    subscribe(function (items, history, kinds) {
      if (history && kinds) {
        var sel = $('#live-filter'); if (sel && sel.options.length < 2) sel.insertAdjacentHTML('beforeend', kinds.map(function (k) { return '<option value="' + esc(k.key) + '">' + esc(k.label) + '</option>'; }).join(''));
      }
      if (history) { add(items, false); if (!feed.children.length || feed.querySelector('.empty')) feed.innerHTML = '<li class="empty">No activity yet. New activity appears here as it happens.</li>'; return; }
      // Scrolled down or paused: hold new items behind a button instead of moving the page under you.
      if (paused || window.scrollY > 240) { held = items.concat(held).slice(0, MAX); showHeld(); return; }
      add(items, true);
    });
    return Promise.resolve();
  }

  // ═════════ Maintenance tickets ═════════
  /** Tenants' repair requests (MR-… ticket numbers): watch response times, step in when a landlord doesn't act. */
  var MR_PRIO = { low: ['Low', ''], medium: ['Medium', ''], high: ['High', 'warn'], emergency: ['Emergency', 'bad'] };
  PAGES.maintenance = function (r) {
    if (r.path[1]) return maintenanceTicket(r.path[1]);
    var st = r.q.status || 'open'; var page = Number(r.q.page || 1);
    shell('maintenance', 'Maintenance tickets', 'Repair requests tenants raise in the app. Landlords handle them; step in when one is escalated, an emergency, or past its response time.');
    var filt = '<form class="row" id="mfilter" style="margin-bottom:12px"><input class="input" name="q" placeholder="Ticket number, category or description" value="' + esc(r.q.q || '') + '"><button class="btn">Search</button></form>';
    return api('/admin/maintenance' + qs({ status: st, q: r.q.q, page: page })).then(function (j) {
      var c = j.counts || {};
      view(tabs([['open', 'Open (' + (c.open || 0) + ')'], ['overdue', 'Past response time (' + (c.overdue || 0) + ')'], ['escalated', 'Escalated (' + (c.escalated || 0) + ')'], ['emergency', 'High / emergency'], ['completed', 'Completed'], ['cancelled', 'Cancelled / rejected'], ['all', 'All']], st, function (t) { return '/maintenance' + qs({ status: t, q: r.q.q }); }) + filt +
        section(j.total + ' ticket' + (j.total === 1 ? '' : 's'), table(['Ticket', 'Property', 'Tenant', 'Landlord', 'Priority', 'Status', 'Response due', 'Raised'], j.tickets || [], function (m) {
          var late = m.sla_due_at && ['open', 'job_posted', 'in_progress'].indexOf(m.status) >= 0 && new Date(m.sla_due_at) < new Date();
          var p = MR_PRIO[m.priority] || [m.priority, ''];
          return '<tr><td><a href="#/maintenance/' + esc(m.id) + '">' + esc(m.ticket_no || 'Ticket') + '</a><div class="faint">' + esc(m.category) + ': ' + esc(String(m.description || '').slice(0, 70)) + '</div>' + (m.escalated_at ? badge('Escalated', 'warn') : '') + '</td><td>' + esc(((m.property || {}).title) || '—') +
            '</td><td>' + userLink(m.tenant) + '</td><td>' + userLink(m.landlord) + '</td><td>' + badge(p[0], p[1]) + '</td><td>' + statusBadge(m.status) + '</td><td class="num">' + (m.sla_due_at ? (late ? badge('Late ' + ago(m.sla_due_at), 'bad') : esc(new Date(m.sla_due_at).toLocaleString('en-NG'))) : '—') + '</td><td class="num">' + ago(m.created_at) + '</td></tr>';
        }, 'No tickets here.')) +
        '<div class="row" style="justify-content:center;gap:8px">' + (page > 1 ? '<a class="btn sm" href="#/maintenance' + qs({ status: st, q: r.q.q, page: page - 1 }) + '">Previous</a>' : '') + (page * (j.per || 50) < j.total ? '<a class="btn sm" href="#/maintenance' + qs({ status: st, q: r.q.q, page: page + 1 }) + '">Next</a>' : '') + '</div>');
      var f = $('#mfilter'); if (f) f.addEventListener('submit', function (e) { e.preventDefault(); location.hash = '#/maintenance' + qs({ status: st, q: f.q.value.trim() || undefined }); });
    }).catch(fail);
  };
  function maintenanceTicket(id) {
    shell('maintenance', 'Maintenance ticket', '');
    return api('/admin/maintenance/' + id).then(function (j) {
      var m = j.ticket || {}; var p = MR_PRIO[m.priority] || [m.priority, ''];
      view('<p><a href="#/maintenance">← All tickets</a></p><div class="card stack"><div class="row between"><div><h3>' + esc(m.ticket_no || 'Ticket') + ' · ' + esc(m.category) + '</h3><div class="faint">' + esc(((m.property || {}).title) || '') + (m.property && m.property.address ? ' · ' + esc(m.property.address) : '') + '</div></div><div class="row">' + badge(p[0], p[1]) + statusBadge(m.status) + (m.escalated_at ? badge('Escalated', 'warn') : '') + '</div></div>' +
        '<div class="quote">' + esc(m.description) + '</div>' +
        kv([['Tenant', userLink(m.tenant) + (m.tenant && m.tenant.phone ? ' · ' + esc(m.tenant.phone) : '')], ['Landlord', userLink(m.landlord) + (m.landlord && m.landlord.phone ? ' · ' + esc(m.landlord.phone) : '')], ['Urgency', esc(m.urgency)], ['Raised', esc(new Date(m.created_at).toLocaleString('en-NG'))],
          ['Response due', m.sla_due_at ? esc(new Date(m.sla_due_at).toLocaleString('en-NG')) : '—'], ['Escalated', m.escalated_at ? esc(new Date(m.escalated_at).toLocaleString('en-NG')) : '—'], ['Who pays', esc((m.funding || '—') + (m.funding_status ? ' (' + m.funding_status + ')' : ''))],
          m.preferred_times ? ['Preferred times', esc(m.preferred_times)] : null, m.rejection_reason ? ['Rejection reason', esc(m.rejection_reason)] : null, m.cancel_reason ? ['Cancel reason', esc(m.cancel_reason)] : null]) +
        ((j.media || []).length ? '<div class="row" style="flex-wrap:wrap;gap:8px">' + j.media.map(function (u) { return '<a href="' + esc(u) + '" target="_blank" rel="noopener"><img src="' + esc(u) + '" alt="" style="width:110px;height:110px;object-fit:cover;border-radius:8px"></a>'; }).join('') + '</div>' : '') +
        '<div class="row" style="flex-wrap:wrap;gap:6px"><button class="btn sm" id="mr-nudge">Remind landlord</button><button class="btn sm" id="mr-tenant">Update tenant</button><button class="btn sm" id="mr-prio">Change priority</button><button class="btn sm" id="mr-note">Internal note</button></div></div>' +
        section('Repair jobs', table(['Job', 'Artisan', 'Status', 'Created'], j.jobs || [], function (x) { return '<tr><td>' + esc(x.title) + '</td><td>' + esc(x.artisan ? name(x.artisan) : '—') + '</td><td>' + statusBadge(x.status) + '</td><td class="num">' + ago(x.created_at) + '</td></tr>'; }, 'No job posted yet.')) +
        section('Timeline', table(['When', 'Who', 'What', 'Note'], j.events || [], function (e) { return '<tr><td class="num">' + esc(new Date(e.created_at).toLocaleString('en-NG')) + '</td><td>' + esc(e.actor ? name(e.actor) + (e.actor.role ? ' (' + e.actor.role + ')' : '') : 'System') + '</td><td>' + esc(String(e.kind).replace(/_/g, ' ')) + '</td><td class="faint">' + esc(e.note || '') + '</td></tr>'; }, 'No events.')));
      var doAct = function (body, msg) { act(post('/admin/maintenance/' + id + '/action', body), msg); };
      on('mr-nudge', function () { form({ title: 'Remind the landlord', body: 'Sent to the landlord’s notifications and recorded on the ticket.', fields: [{ name: 'note', label: 'Message (optional)', type: 'textarea' }], confirm: 'Send' }).then(function (v) { if (v) doAct({ action: 'nudge_landlord', note: v.note || undefined }, 'Landlord reminded'); }); });
      on('mr-tenant', function () { form({ title: 'Update the tenant', fields: [{ name: 'note', label: 'Message', type: 'textarea', required: true }], confirm: 'Send' }).then(function (v) { if (v) doAct({ action: 'notify_tenant', note: v.note }, 'Tenant updated'); }); });
      on('mr-note', function () { form({ title: 'Internal note', body: 'Shown on the ticket timeline.', fields: [{ name: 'note', label: 'Note', type: 'textarea', required: true }], confirm: 'Save' }).then(function (v) { if (v) doAct({ action: 'note', note: v.note }, 'Note saved'); }); });
      on('mr-prio', function () { form({ title: 'Change priority', fields: [{ name: 'priority', label: 'Priority', type: 'select', options: [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['emergency', 'Emergency']], value: m.priority }, { name: 'note', label: 'Why (optional)', type: 'textarea' }], confirm: 'Save' }).then(function (v) { if (v) doAct({ action: 'priority', priority: v.priority, note: v.note || undefined }, 'Priority changed'); }); });
    }).catch(fail);
  }

  PAGES['co-tenancy'] = function (r) {
    var full = !isManager();
    var tab = r.q.tab || 'queue';
    shell('co-tenancy', 'Co-Tenancy', 'Shared accommodation. A tenant can’t publish a room without proof the arrangement is permitted. Applicants’ documents, incomes and answers are never shown to staff.');
    var items = [['queue', 'Consent reviews'], ['listings', 'Listings'], ['applications', 'Applications'], ['disputes', 'Disputes & reports'], ['replacements', 'Replacements']];
    if (full) items = [['kpis', 'KPIs']].concat(items).concat([['payments', 'Payments'], ['agreements', 'Agreements']]);
    var head = tabs(items, tab, function (t) { return '/co-tenancy?tab=' + t; });
    var mdl = function (m) { return { existing_tenant: 'Existing tenant', joint_acquisition: 'Joint search', landlord_managed: 'Landlord-managed' }[m] || m; };
    var listingRows = function (list, queue) {
      return table(['Listing', 'Type', 'Lister', 'Landlord', 'Permission', 'Status', ''], list, function (l) {
        return '<tr><td><a href="#/co-tenancy?tab=listing&id=' + esc(l.id) + '">' + esc(l.title) + '</a><div class="faint">' + esc([l.neighbourhood, l.lga, l.state].filter(Boolean).join(', ')) + (l.is_replacement ? ' · replacement' : '') + '</div>' +
          (l.openReports ? badge(l.openReports + ' report(s)', 'bad') : '') + (l.sublettingReports ? badge('Subletting flag', 'bad') : '') + '</td><td>' + esc(mdl(l.model)) + '</td><td>' + userLink(l.creator) + ((l.creator || {}).nin_verified ? ' ' + badge('NIN', 'ok') : '') +
          '</td><td>' + (l.landlord ? userLink(l.landlord) : '<span class="faint">not on RentCreeb</span>') + '</td><td>' + esc((l.permission_basis || '—').replace(/_/g, ' ')) + '<div>' + statusBadge(l.permission_status) + '</div></td><td>' + statusBadge(l.status) + '</td><td class="row">' +
          (queue && full && l.hasConsentDoc ? '<button class="btn sm" data-ctdoc="' + esc(l.id) + '">Consent (audited)</button>' : '') +
          (queue && full && l.status === 'pending_verification' ? '<button class="btn sm ok" data-ctok="' + esc(l.id) + '">Approve</button><button class="btn sm ghost-danger" data-ctno="' + esc(l.id) + '">Decline</button>' : '') +
          (l.status === 'suspended' ? '<button class="btn sm" data-ctre="' + esc(l.id) + '">Reinstate</button>' : l.status !== 'cancelled' ? '<button class="btn sm ghost-danger" data-ctsus="' + esc(l.id) + '">Suspend</button>' : '') + '</td></tr>';
      }, 'Nothing here.');
    };
    var bindListing = function () {
      bind('[data-ctdoc]', function (id) { api('/admin/cotenancy/listings/' + id + '/consent').then(function (x) { window.open(x.url, '_blank', 'noopener'); }).catch(fail); });
      bind('[data-ctok]', function (id) {
        form({ title: 'Approve consent', body: 'The landlord’s written consent permits this arrangement. The listing goes live.', fields: [{ name: 'limit', label: 'Occupancy limit stated in the consent (optional)', type: 'number' }, { name: 'note', label: 'Note (optional)', type: 'textarea' }], confirm: 'Approve' })
          .then(function (v) { if (v) act(post('/admin/cotenancy/listings/' + id + '/permission', { approve: true, note: v.note || undefined, occupancyLimit: v.limit ? Number(v.limit) : undefined }), 'Approved'); });
      });
      bind('[data-ctno]', function (id) { reason('Decline consent', 'What’s wrong with the evidence? (sent to the lister)').then(function (m) { if (m) act(post('/admin/cotenancy/listings/' + id + '/permission', { approve: false, note: m.reason }), 'Declined'); }); });
      bind('[data-ctsus]', function (id) { reason('Suspend listing', 'Reason (sent to the lister; open applications close, people already living there are not affected)', { danger: true }).then(function (m) { if (m) act(post('/admin/cotenancy/listings/' + id + '/status', { action: 'suspend', reason: m.reason }), 'Suspended'); }); });
      bind('[data-ctre]', function (id) { reason('Reinstate listing', 'Reason').then(function (m) { if (m) act(post('/admin/cotenancy/listings/' + id + '/status', { action: 'reinstate', reason: m.reason }), 'Reinstated'); }); });
      bind('[data-ctrm]', function (id) { reason('Remove listing', 'Reason (sent to the lister)', { danger: true }).then(function (m) { if (m) act(post('/admin/cotenancy/listings/' + id + '/status', { action: 'remove', reason: m.reason }), 'Removed'); }); });
    };
    if (tab === 'queue') return api('/admin/cotenancy/listings?status=queue').then(function (j) {
      view(head + section('Waiting for permission', '<p class="faint">“Pending landlord approval” waits for a landlord on RentCreeb. “Pending verification” is an uploaded consent RentCreeb must review. Reviewing a consent is not legal certification.</p>' + listingRows(j.listings || [], true)));
      bindListing();
    }).catch(fail);
    if (tab === 'listings') return api('/admin/cotenancy/listings?status=' + (r.q.status || 'live') + (r.q.flagged ? '&flagged=true' : '')).then(function (j) {
      view(head + tabs([['live', 'Live'], ['suspended', 'Suspended'], ['draft', 'Drafts'], ['expired', 'Expired'], ['cancelled', 'Removed / closed'], ['all', 'All']], r.q.status || 'live', function (t) { return '/co-tenancy?tab=listings&status=' + t; }) +
        '<p><a href="#/co-tenancy?tab=listings&status=' + esc(r.q.status || 'live') + (r.q.flagged ? '' : '&flagged=true') + '">' + (r.q.flagged ? 'Show all' : 'Only listings with open reports') + '</a></p>' + section('Listings', listingRows(j.listings || [], false)));
      bindListing();
    }).catch(fail);
    if (tab === 'listing') return api('/admin/cotenancy/listings/' + r.q.id).then(function (j) {
      var l = j.listing || {};
      var rooms = (l.co_tenancy_rooms || []).map(function (x) { return esc(x.name) + ': ' + naira(x.rent_kobo) + ' (' + esc(x.status) + ')'; }).join('<br>');
      view(head + '<div class="card stack"><div class="row between"><div><h3>' + esc(l.title) + '</h3><div class="faint">' + esc(mdl(l.model)) + ' · ' + esc((l.structure || '').replace(/_/g, ' ')) + ' · ' + userLink(l.creator) + '</div></div><div class="row">' + statusBadge(l.status) +
        (l.status !== 'cancelled' ? (l.status === 'suspended' ? '<button class="btn sm" data-ctre="' + esc(l.id) + '">Reinstate</button>' : '<button class="btn sm ghost-danger" data-ctsus="' + esc(l.id) + '">Suspend</button>') + '<button class="btn sm ghost-danger" data-ctrm="' + esc(l.id) + '">Remove</button>' : '') + '</div></div>' +
        kv([['Area', esc([l.neighbourhood, l.lga, l.state].filter(Boolean).join(', '))], ['Total rent', l.total_rent_kobo ? naira(l.total_rent_kobo) + ' / ' + esc(l.frequency) : '—'], ['Rooms', rooms || '—'], ['Permission', esc((l.permission_basis || '—').replace(/_/g, ' ')) + ' · ' + statusBadge(l.permission_status)], ['Occupancy limit', esc(l.occupancy_limit || '—')], ['Landlord', l.landlord ? userLink(l.landlord) : 'not on RentCreeb'], ['Views', esc(l.views)]]) + '</div>' +
        section('Applications', table(['Applicant', 'Status', 'Submitted'], j.applications || [], function (a) { return '<tr><td>' + userLink(a.applicant) + ((a.applicant || {}).nin_verified ? ' ' + badge('NIN', 'ok') : '') + '</td><td>' + statusBadge(a.status) + '</td><td class="num">' + ago(a.created_at) + '</td></tr>'; }, 'None.')) +
        section('Reports and disputes', table(['Ref', 'Kind', 'Status', 'What happened'], j.disputes || [], function (d) { return '<tr><td>' + esc(d.ref) + '</td><td>' + esc(d.kind.replace(/_/g, ' ')) + '</td><td>' + statusBadge(d.status) + '</td><td class="faint">' + esc(d.description) + '</td></tr>'; }, 'None.')) +
        section('Activity (audit trail)', table(['When', 'Who', 'What'], j.activity || [], function (x) { return '<tr><td class="num">' + ago(x.created_at) + '</td><td>' + esc(x.actor ? name(x.actor) : 'System') + '</td><td>' + esc(x.action) + '</td></tr>'; }, 'Nothing yet.')));
      bindListing();
    }).catch(fail);
    if (tab === 'applications') return api('/admin/cotenancy/applications' + (r.q.status ? '?status=' + r.q.status : '')).then(function (j) {
      var sus = (j.suspicious || []);
      view(head + (sus.length ? section('Unusual activity', '<p class="faint">Many open applications or a burst within a day can mean a bot or a scam. Look at the account before acting.</p>' + table(['User', 'Open applications', 'In the last day'], sus, function (s) { return '<tr><td><a href="#/users/' + esc(s.userId) + '">' + esc(s.userId.slice(0, 8)) + '…</a></td><td class="num">' + esc(s.open) + '</td><td class="num">' + esc(s.lastDay) + '</td></tr>'; })) : '') +
        section('Applications', '<p class="faint">' + esc(j.note || '') + '</p>' + table(['Listing', 'Applicant', 'Submitted', 'Status'], j.applications || [], function (a) {
          return '<tr><td>' + (a.listing ? '<a href="#/co-tenancy?tab=listing&id=' + esc(a.listing.id) + '">' + esc(a.listing.title) + '</a>' : '') + (a.is_replacement ? ' ' + badge('Replacement') : '') + '</td><td>' + userLink(a.applicant) + ((a.applicant || {}).nin_verified ? ' ' + badge('NIN', 'ok') : badge('No NIN', 'warn')) + '</td><td class="num">' + ago(a.created_at) + '</td><td>' + statusBadge(a.status) + '</td></tr>';
        }, 'No applications yet.')));
    }).catch(fail);
    if (tab === 'disputes') return api('/admin/cotenancy/disputes?status=' + (r.q.status || 'active')).then(function (j) {
      var list = j.disputes || [];
      view(head + tabs([['active', 'Open'], ['resolved', 'Resolved'], ['dismissed', 'Dismissed'], ['all', 'All']], r.q.status || 'active', function (t) { return '/co-tenancy?tab=disputes&status=' + t; }) +
        (list.length ? list.map(function (d) {
          return '<div class="card stack"><div class="row between"><div><h3>' + esc(d.ref) + ' · ' + esc(d.kind.replace(/_/g, ' ')) + '</h3><div class="faint">By ' + userLink(d.raiser) + (d.against ? ' · about ' + userLink(d.against) : '') + (d.listing ? ' · ' + esc(d.listing.title) : '') + (d.group ? ' · household ' + esc(d.group.name) : '') + ' · ' + ago(d.created_at) + '</div></div>' + statusBadge(d.status) + '</div>' +
            kv([['What happened', esc(d.description)], ['Amount', d.amount_kobo ? naira(d.amount_kobo) : '—'], ['Evidence', esc(d.evidenceCount) + ' file(s)'], ['Outcome', esc(d.resolution || '—')]]) +
            (full ? '<div class="row">' + (d.evidenceCount ? '<button class="btn" data-ctev="' + esc(d.id) + '">Open evidence (audited)</button>' : '') + (d.status === 'open' ? '<button class="btn" data-ctinv="' + esc(d.id) + '">Investigating</button>' : '') + (['open', 'investigating'].indexOf(d.status) >= 0 ? '<button class="btn ok" data-ctres="' + esc(d.id) + '">Resolve</button><button class="btn ghost-danger" data-ctdis="' + esc(d.id) + '">Dismiss</button>' : '') + (d.listing ? '<a class="btn" href="#/co-tenancy?tab=listing&id=' + esc(d.listing.id) + '">Open listing</a>' : '') + '</div>' : '') + '</div>';
        }).join('') : section('Disputes & reports', '<p class="faint">Nothing open.</p>')));
      bind('[data-ctev]', function (id) { api('/admin/cotenancy/disputes/' + id + '/evidence').then(function (x) { (x.urls || []).forEach(function (u) { window.open(u, '_blank', 'noopener'); }); }).catch(fail); });
      bind('[data-ctinv]', function (id) { act(post('/admin/cotenancy/disputes/' + id, { status: 'investigating' }), 'Marked investigating'); });
      bind('[data-ctres]', function (id) { reason('Resolve', 'Outcome (sent to both people)').then(function (m) { if (m) act(post('/admin/cotenancy/disputes/' + id, { status: 'resolved', resolution: m.reason }), 'Resolved'); }); });
      bind('[data-ctdis]', function (id) { reason('Dismiss', 'Why (sent to both people)').then(function (m) { if (m) act(post('/admin/cotenancy/disputes/' + id, { status: 'dismissed', resolution: m.reason }), 'Dismissed'); }); });
    }).catch(fail);
    if (tab === 'replacements') return api('/admin/cotenancy/replacements').then(function (j) {
      view(head + section('Replacements', '<p class="faint">A person leaving can’t hand over their place: the landlord (or the household) approves and everyone re-signs before the replacement’s obligations start.</p>' + table(['Household', 'Leaving', 'Departure', 'Replacement listing', 'Incoming', 'Status'], j.replacements || [], function (x) {
        var e = x.exit || {};
        return '<tr><td>' + esc((e.group || {}).name || '') + '</td><td>' + userLink(e.user) + '</td><td class="num">' + esc(e.departure_date || '') + '</td><td>' + (x.listing ? '<a href="#/co-tenancy?tab=listing&id=' + esc(x.listing.id) + '">' + esc(x.listing.title) + '</a> ' + statusBadge(x.listing.status) : '—') + '</td><td>' + (x.incoming ? userLink(x.incoming) : '—') + '</td><td>' + statusBadge(x.status) + '</td></tr>';
      }, 'No replacements.')));
    }).catch(fail);
    if (tab === 'payments' && full) return api('/admin/cotenancy/payments?view=' + (r.q.view || 'overdue')).then(function (j) {
      var v = r.q.view || 'overdue';
      var sub = tabs([['overdue', 'Overdue'], ['offline', 'Offline records'], ['recent', 'All recent']], v, function (t) { return '/co-tenancy?tab=payments&view=' + t; });
      if (v === 'overdue') return view(head + sub + section('Overdue obligations', '<p class="faint">Each person’s obligation is separate: one person paying never covers another.</p>' + table(['Household', 'Owed by', 'To', 'For', 'Left', 'Due'], j.rows || [], function (o) {
        return '<tr><td>' + esc((o.group || {}).name || '') + '</td><td>' + userLink(o.payer) + '</td><td>' + (o.payee ? userLink(o.payee) : 'RentCreeb') + '</td><td>' + esc(o.label) + '</td><td class="num">' + naira(Number(o.amount_kobo) - Number(o.paid_kobo)) + '</td><td class="num">' + esc(o.due_date) + '</td></tr>';
      }, 'Nothing overdue.')));
      view(head + sub + section('Payments', table(['Payer', 'For', 'Amount', 'How', 'Status', 'When'], j.rows || [], function (p) {
        return '<tr><td>' + userLink(p.payer) + '</td><td>' + esc((p.co_tenancy_obligations || {}).label || '') + '</td><td class="num">' + naira(p.amount_kobo) + '</td><td>' + esc(p.source === 'rentcreeb' ? 'RentCreeb' : 'Offline · ' + (p.method || '')) + (p.reference ? '<div class="faint">' + esc(p.reference) + '</div>' : '') + '</td><td>' + statusBadge(p.status) + (p.reject_reason ? '<div class="faint">' + esc(p.reject_reason) + '</div>' : '') + '</td><td class="num">' + ago(p.created_at) + '</td></tr>';
      }, 'No payments yet.')));
    }).catch(fail);
    if (tab === 'agreements' && full) return api('/admin/cotenancy/agreements').then(function (j) {
      view(head + section('Agreements', '<p class="faint">Templates must be reviewed by a Nigerian property lawyer before launch. Each version keeps its fingerprint and signature times.</p>' + table(['Household', 'Agreement', 'Version', 'Signed', 'Status', 'Created'], j.agreements || [], function (a) {
        return '<tr><td>' + esc((a.group || {}).name || '') + '</td><td>' + esc(a.title) + '<div class="faint">' + esc(String(a.content_hash || '').slice(0, 16)) + '…</div></td><td class="num">v' + esc(a.version) + '</td><td class="num">' + esc(a.signed) + ' / ' + esc(a.parties) + '</td><td>' + statusBadge(a.status) + '</td><td class="num">' + ago(a.created_at) + '</td></tr>';
      }, 'No agreements yet.')));
    }).catch(fail);
    if (!full) { location.hash = '/co-tenancy?tab=queue'; return; }
    return api('/admin/cotenancy/kpis').then(function (k) {
      var n = function (v) { return v == null ? '–' : esc(Number(v).toLocaleString('en-NG')); };
      var stat = function (val, l) { return '<div class="card stat"><span class="n">' + val + '</span><span class="l">' + esc(l) + '</span></div>'; };
      var block = function (title, cells) { return '<h2 class="section-title">' + esc(title) + '</h2><div class="grid cols-4">' + cells.map(function (c) { return stat(c[0], c[1]); }).join('') + '</div>'; };
      view(head + '<p class="faint">Last ' + esc(k.window) + '. A dash means the data isn’t available yet (migration 058 not run).</p>' +
        block('Listings', [[n(k.listings.live), 'Live'], [n(k.listings.pending), 'Waiting for permission'], [n(k.listings.suspended), 'Suspended']]) +
        block('Placements', [[n(k.applications.last30), 'Applications'], [n(k.applications.accepted30), 'Accepted'], [k.applications.placementRate == null ? '–' : esc(k.applications.placementRate) + '%', 'Acceptance rate']]) +
        block('Households', [[n(k.households.active), 'Active'], [n(k.households.settingUp), 'Signing or paying'], [n(k.issues.replacements), 'Replacements in progress']]) +
        block('Money and issues', [[naira(k.money.collected30Kobo), 'Collected'], [n(k.money.overdue), 'Overdue items'], [n(k.issues.disputes), 'Open disputes']]));
    }).catch(fail);
  };

  PAGES['property-ops'] = function (r) {
    var tab = r.q.tab || 'kpis';
    shell('property-ops', 'Property OS', 'Landlords, property managers and developers on one shared property model. Reservation fees are held by RentCreeb until a sale is confirmed.');
    var head = tabs([['kpis', 'KPIs'], ['reservations', 'Reservation disputes']], tab, function (t) { return '/property-ops?tab=' + t; });
    if (tab === 'reservations') return api('/admin/dev-reservations').then(function (j) {
      view(head + section('Disputed reservations', table(['Project', 'Unit', 'Buyer', 'Fee', 'Reason', ''], j.reservations || [], function (x) {
        return '<tr><td>' + esc((x.dev_projects || {}).name || '') + '<div class="faint">' + esc((x.dev_projects || {}).refund_policy || 'No refund policy stated') + '</div></td><td>' + esc((x.dev_units || {}).unit_no || '') + '</td><td>' + (x.buyer ? userLink(x.buyer) : esc(x.buyer_name)) +
          '</td><td class="num">' + naira(x.fee_kobo) + '</td><td>' + esc(x.cancel_reason || '') + '</td><td><button class="btn sm ok" data-rres="' + esc(x.id) + '" data-fee="' + esc(x.fee_kobo) + '">Decide</button></td></tr>';
      }, 'No disputes.')));
      bind('[data-rres]', function (id, el) {
        var fee = Number(el.getAttribute('data-fee')) / 100;
        form({ title: 'Decide reservation dispute', body: 'The unit goes back on sale. Refund from the fee held by RentCreeb (up to ₦' + fee.toLocaleString('en-NG') + ').', fields: [{ name: 'refund', label: 'Refund to buyer (₦)', type: 'number', value: fee, required: true }, { name: 'note', label: 'Reasons (sent to both)', type: 'textarea', required: true, min: 5 }], confirm: 'Decide' })
          .then(function (v) { if (v) act(post('/admin/dev-reservations/' + id + '/resolve', { refundKobo: Math.round(Number(v.refund) * 100), note: v.note }), 'Decided'); });
      });
    }).catch(fail);
    return api('/admin/property-kpis').then(function (k) {
      var n = function (v) { return v == null ? '–' : esc(Number(v).toLocaleString('en-NG')); };
      var stat = function (val, l) { return '<div class="card stat"><span class="n">' + val + '</span><span class="l">' + esc(l) + '</span></div>'; };
      var block = function (title, cells) { return '<h2 class="section-title">' + esc(title) + '</h2><div class="grid cols-4">' + cells.map(function (c) { return stat(c[0], c[1]); }).join('') + '</div>'; };
      view(head + '<p class="faint">A dash means the data isn’t available yet (migration not run).</p>' +
        block('Landlords', [[n(k.landlords.total), 'Landlord accounts'], [n(k.landlords.verified), 'Identity verified'], [n(k.landlords.properties), 'Properties'], [n(k.landlords.authorityReviewed), 'Authority reviewed'], [n(k.landlords.units), 'Units'], [n(k.landlords.occupied), 'Occupied'], [n(k.landlords.vacant), 'Vacant']]) +
        block('Property managers', [[n(k.managers.total), 'Manager accounts'], [n(k.managers.activeAgreements), 'Active agreements'], [n(k.managers.expiredAuthorisations), 'Expired authorisations'], [n(k.managers.disputedStatements), 'Disputed statements']]) +
        block('Developers', [[n(k.developers.total), 'Developer accounts'], [n(k.developers.projects), 'Projects'], [n(k.developers.verifiedProjects), 'Reviewed projects'], [n(k.developers.units), 'Units'], [n(k.developers.sold), 'Sold'], [n(k.developers.liveReservations), 'Live reservations'], [n(k.developers.disputedReservations), 'Disputed reservations']]));
    }).catch(fail);
  };

  /** Agent marketplace health and money: KPIs, commission disputes (money outcomes), awards. Full admins only. */
  PAGES['agent-market'] = function (r) {
    var tab = r.q.tab || 'kpis';
    shell('agent-market', 'Agent OS', 'The five metrics that matter: verified inventory, qualified leads, inspection-to-offer conversion, completed deals and repeat customers. Commission disputes and awards are here too.');
    var head = tabs([['kpis', 'KPIs'], ['commissions', 'Commission disputes'], ['awards', 'Awards']], tab, function (t) { return '/agent-market?tab=' + t; });
    if (tab === 'kpis') { var days = Number(r.q.days || 30); return api('/admin/agent-kpis?days=' + days).then(function (k) {
      var n = function (v) { return v == null ? '–' : esc(Number(v).toLocaleString('en-NG')); }; var pct = function (v) { return v == null ? '–' : esc(v) + '%'; };
      var stat = function (val, l) { return '<div class="card stat"><span class="n">' + val + '</span><span class="l">' + esc(l) + '</span></div>'; };
      var block = function (title, cells) { return '<h2 class="section-title">' + esc(title) + '</h2><div class="grid cols-4">' + cells.map(function (c) { return stat(c[0], c[1]); }).join('') + '</div>'; };
      view(head + tabs([['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['365', '12 months']], String(days), function (t) { return '/agent-market?tab=kpis&days=' + t; }) +
        block('The five that matter', [[n(k.top5.verifiedInventory), 'Verified inventory (authority on file)'], [n(k.top5.qualifiedLeads), 'Qualified leads'], [pct(k.top5.inspectionToOffer), 'Inspection → offer'], [n(k.top5.completedTransactions), 'Completed deals'], [pct(k.top5.repeatCustomerRate), 'Repeat customers']]) +
        block('Agents', [[n(k.agents.total), 'Agent accounts'], [n(k.agents.verified), 'ID verified'], [n(k.agents.active), 'Active in period'], [n(k.agents.newRegistrations), 'New']]) +
        block('Inventory', [[n(k.inventory.activeListings), 'Live agent listings'], [n(k.inventory.authorityOnFile), 'With authority'], [pct(k.inventory.availabilityRate), 'Confirmed available (30 days)']]) +
        block('Demand', [[n(k.demand.listingViews), 'Listing views'], [n(k.demand.enquiries), 'Enquiries (leads)'], [k.demand.medianResponseMinutes == null ? '–' : esc(k.demand.medianResponseMinutes) + ' min', 'Median first response'], [n(k.demand.inspectionRequests), 'Inspections'], [pct(k.demand.attendanceRate), 'Attendance']]) +
        block('Deals and money', [[n(k.deals.completed), 'Completed'], [naira(k.deals.valueKobo), 'Deal value'], [pct(k.deals.offerConversion), 'Lead → offer'], [naira(k.money.commissionKobo), 'Commission paid'], [naira(k.money.collectedByRentCreebKobo), 'Collected by RentCreeb'], [naira(k.money.subscriptionMrrKobo), 'Agent plan MRR'], [n(k.quality.commissionDisputes), 'Open commission disputes']]));
    }).catch(fail); }
    if (tab === 'commissions') return api('/admin/commissions?status=' + (r.q.status || 'disputed')).then(function (j) {
      var list = j.commissions || [];
      view(head + tabs([['disputed', 'Disputed'], ['funded', 'Held (funded)'], ['all', 'All']], r.q.status || 'disputed', function (t) { return '/agent-market?tab=commissions&status=' + t; }) +
        (list.length ? list.map(function (c) {
          var t = c.property_transactions || {};
          var splits = (c.commission_splits || []).map(function (s) { return name(s.beneficiary || {}) + ' ' + esc(s.pct) + '% (' + naira(s.amount_kobo) + ')' + (s.accepted_at ? '' : ' · not accepted'); }).join('<br>');
          return '<div class="card stack"><div class="row between"><div><h3>' + esc((t.properties || {}).title || 'Deal') + ' · ' + naira(c.total_kobo) + '</h3><div class="faint">' + esc(c.basis) + (c.rate_pct ? ' ' + esc(c.rate_pct) + '%' : '') + ' · paid by ' + esc(c.payer) + ' · ' + (c.settlement === 'rentcreeb' ? 'collected by RentCreeb' : 'paid privately') + '</div></div>' + statusBadge(c.status) + '</div>' +
            kv([['Deal', esc(t.kind || '') + ' · ' + naira(t.agreed_amount_kobo || 0) + ' · ' + esc(t.status || '')], ['Splits', splits || '—'], ['Notes', esc(c.terms || '—')]]) +
            (c.status === 'disputed' ? '<div class="row"><button class="btn sm" data-kre="' + esc(c.id) + '">Decide</button></div>' : '') + '</div>';
        }).join('') : section('Commissions', '<p class="faint">Nothing here.</p>')));
      bind('[data-kre]', function (id) {
        form({ title: 'Decide commission dispute', body: 'Release pays every beneficiary their agreed share from the held money. Refund returns it to the payer. Reinstate puts the agreement back as it was.', fields: [
          { name: 'outcome', label: 'Outcome', type: 'select', value: 'release', options: [['release', 'Release to agents'], ['refund', 'Full refund to payer'], ['partial_refund', 'Partial refund'], ['reinstate', 'Reinstate agreement']] },
          { name: 'refund', label: 'Refund in naira (partial refund only)', type: 'number' }, { name: 'note', label: 'Decision and reasons (sent to everyone involved)', type: 'textarea', required: true, min: 5 }], confirm: 'Decide', danger: true })
          .then(function (v) { if (v) act(post('/admin/commissions/' + id + '/resolve', { outcome: v.outcome, note: v.note, refundKobo: v.refund ? Math.round(Number(v.refund) * 100) : undefined }), 'Decided'); });
      });
    }).catch(fail);
    return api('/admin/agent-awards').then(function (j) {
      var AW = [['agent_of_the_month', 'Agent of the Month'], ['top_rental_agent', 'Top Rental Agent'], ['top_sales_agent', 'Top Sales Agent'], ['best_customer_experience', 'Best Customer Experience'], ['best_commercial_agent', 'Best Commercial Property Agent'],
        ['most_reliable_agent', 'Most Reliable Agent'], ['top_agency', 'Top Performing Agency'], ['rising_agent', 'Rising Agent'], ['best_developer_partner', 'Best Developer Sales Partner'], ['highest_retention', 'Highest Customer Retention']];
      view(head + section('Awards', '<p class="faint">Awards follow measured performance, never plan or advertising spend.</p>' + table(['Agent', 'Award', 'Period', 'Why', ''], j.awards || [], function (w) {
        return '<tr><td>' + userLink(w.agent) + '</td><td>' + esc((AW.filter(function (a) { return a[0] === w.award; })[0] || [0, w.award])[1]) + '</td><td>' + esc(w.period) + '</td><td>' + esc(w.note || '') + '</td><td>' + (w.revoked_at ? badge('Revoked', 'grey') : '<button class="btn sm ghost-danger" data-awrev="' + esc(w.id) + '">Revoke</button>') + '</td></tr>';
      }, 'No awards yet.') + '<div class="row"><button class="btn ok" id="agaward-new">Give an award</button></div>'));
      on('agaward-new', function () { form({ title: 'Give an award', fields: [{ name: 'agentId', label: 'Agent user ID', required: true }, { name: 'award', label: 'Award', type: 'select', value: 'agent_of_the_month', options: AW },
        { name: 'period', label: 'Period (YYYY-MM or YYYY)', required: true, value: new Date().toISOString().slice(0, 7) }, { name: 'note', label: 'Measured reason', type: 'textarea', required: true, min: 5 }], confirm: 'Give award' })
        .then(function (v) { if (v) act(post('/admin/agent-awards', { agentId: v.agentId.trim(), award: v.award, period: v.period.trim(), note: v.note }), 'Award given'); }); });
      bind('[data-awrev]', function (id) { reason('Revoke award', 'Why?').then(function (m) { if (m) act(post('/admin/agent-awards/' + id + '/revoke', { reason: m.reason }), 'Revoked'); }); });
    }).catch(fail);
  };

  PAGES.kpis = function (r) {
    var days = Number(r.q.days || 30);
    shell('kpis', 'KPI dashboard', 'Weekly executive review: acquisition, supply, demand, marketplace, SaaS, shortlets, RentKeepa, finance and trust. GMV is not revenue: only RentCreeb’s fees count as revenue.');
    api('/admin/kpis?days=' + days).then(function (k) {
      var n = function (v) { return v == null ? '–' : esc(Number(v).toLocaleString('en-NG')); };
      var m = function (v) { return v == null ? '–' : naira(v); };
      var pct = function (v) { return v == null ? '–' : esc(v) + '%'; };
      var stat = function (val, l) { return '<div class="card stat"><span class="n">' + val + '</span><span class="l">' + esc(l) + '</span></div>'; };
      var block = function (title, cells) { return '<h2 class="section-title">' + esc(title) + '</h2><div class="grid cols-4">' + cells.map(function (c) { return stat(c[0], c[1]); }).join('') + '</div>'; };
      var roles = Object.keys(k.acquisition.roleMix || {}).map(function (x) { return esc(label(x)) + ' ' + esc(k.acquisition.roleMix[x]); }).join(' · ') || '–';
      var eng = k.finance.revenueByEngineKobo || {};
      view(tabs([['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['365', '12 months']], String(days), function (t) { return '/kpis?days=' + t; }) +
        block('Acquisition', [[n(k.acquisition.signups), 'Sign-ups'], [n(k.acquisition.referrals), 'Referred sign-ups'], [pct(k.acquisition.referralShare), 'Referral share'], [roles, 'Role mix']]) +
        block('Supply', [[n(k.supply.liveListings), 'Live listings'], [n(k.supply.newListings), 'New listings'], [n(k.supply.verifiedListings), 'Verified live listings'], [n(k.supply.liveShortlets), 'Live shortlets'], [n(k.supply.approvedArtisans), 'Approved artisans']]) +
        block('Demand', [[n(k.demand.listingViews), 'Listing views'], [n(k.demand.saves), 'Saves'], [n(k.demand.inspectionRequests), 'Inspection requests'], [n(k.demand.completedInspections), 'Completed inspections'], [pct(k.demand.inspectionCompletionPct), 'Inspection completion'], [n(k.demand.inspectionCancellations), 'Inspection cancellations']]) +
        block('Marketplace', [[n(k.marketplace.completedJobs), 'Completed jobs'], [m(k.marketplace.jobGmvKobo), 'Job GMV'], [m(k.marketplace.jobTakeKobo), 'Job fees earned']]) +
        block('SaaS', [[n(k.saas.activePaidSubscriptions), 'Active paid plans'], [m(k.saas.mrrKobo), 'MRR'], [m(k.saas.arrRunRateKobo), 'ARR run-rate (MRR × 12)']]) +
        block('Shortlets', [[n(k.shortlets.bookings), 'Bookings'], [n(k.shortlets.nights), 'Nights booked'], [m(k.shortlets.adrKobo), 'ADR'], [pct(k.shortlets.cancellationPct), 'Cancellation rate'], [m(k.shortlets.bookingGmvKobo), 'Stay GMV']]) +
        block('RentKeepa', [[n(k.rentkeepa.activeGoals), 'Active goals'], [m(k.rentkeepa.balanceKobo), 'Saved balance']]) +
        block('Finance', [[m(k.finance.gmvKobo), 'GMV (all successful payments)'], [m(k.finance.platformRevenueKobo), 'RentCreeb revenue'], [m(eng.subscriptions), 'Plans'], [m(eng.inspections), 'Inspection fees'], [m(eng.artisanJobs), 'Artisan fees'], [m(eng.shortlets), 'Shortlet fees'], [m(eng.promotions), 'Promotions'], [m(eng.idChecks), 'ID checks']]) +
        block('Trust', [[pct(k.trust.identityVerifiedPct), 'Accounts identity-verified'], [n(k.trust.businessVerified), 'Businesses verified'], [n(k.trust.authorityReviewedListings), 'Listings with authority reviewed'], [n(k.trust.openReports), 'Open reports']]) +
        '<p class="faint">One decision each week: scale, fix, pause or test. Figures marked – need a migration that hasn’t run yet.</p>');
    }).catch(fail);
  };

  // ═════════ Tenancies ═════════
  PAGES.tenancies = function (r) {
    if (r.path[1]) return tenancyDetail(r.path[1]);
    var tab = r.q.tab || 'active'; var page = Number(r.q.page || 1);
    shell('tenancies', 'Tenancies', 'Leases managed in RentCreeb, with overdue rent.');
    api('/admin/tenancies' + qs({ status: tab === 'all' ? '' : tab, page: page, limit: PAGE })).then(function (j) {
      view(tabs([['active', 'Active'], ['ended', 'Ended'], ['all', 'All']], tab, function (t) { return '/tenancies?tab=' + t; }) +
        '<div class="card">' + table(['Property', 'Landlord', 'Tenant', 'Rent', 'Next due', 'Overdue', 'Status'], j.tenancies, function (t) {
          var tenant = t.tenant ? name(t.tenant) : '<span class="faint">Invited: ' + esc(t.invite_email || t.invite_phone || '') + '</span>';
          return '<tr class="click" data-go="#/tenancies/' + esc(t.id) + '"><td>' + esc(t.properties && t.properties.title || '') + (t.unit_label ? '<div class="faint">' + esc(t.unit_label) + '</div>' : '') + '</td><td>' + name(t.landlord) + '</td><td>' + tenant + '</td><td class="num">' + naira(t.rent_kobo) + '<div class="faint">' + label(t.frequency) + '</div></td><td class="num">' + day(t.next_due_date) + '</td><td class="num">' + (t.overdueKobo ? '<b style="color:var(--danger)">' + naira(t.overdueKobo) + '</b>' : '—') + '</td><td>' + statusBadge(t.status) + '</td></tr>';
        }, 'Nothing here.') + '</div>' + pager(page, j.total, r.raw));
      bindGo();
    }).catch(fail);
  };
  function tenancyDetail(id) {
    shell('tenancies', 'Tenancy', '', '<a class="btn sm" href="#/tenancies">← Tenancies</a>');
    api('/admin/tenancies/' + encodeURIComponent(id)).then(function (j) {
      var t = j.tenancy;
      shell('tenancies', 'Tenancy: ' + (t.properties && t.properties.title || ''), t.unit_label || '', '<a class="btn sm" href="#/tenancies">← Tenancies</a>');
      view('<div class="stack"><div class="grid cols-2">' + section('Lease', kv([['Status', statusBadge(t.status)], ['Property', t.properties ? '<a href="#/listings/' + esc(t.properties.id) + '">' + esc(t.properties.title) + '</a>' : ''], ['Landlord', userLink(t.landlord)],
        ['Tenant', t.tenant ? userLink(t.tenant) : esc('Invited: ' + (t.invite_name || '') + ' ' + (t.invite_email || t.invite_phone || ''))], ['Rent', naira(t.rent_kobo) + ' ' + label(t.frequency)], ['Lease', day(t.lease_start) + ' – ' + day(t.lease_end)], ['Next due', day(t.next_due_date)],
        ['Notice given', when(t.notice_given_at)], ['Ends on', day(t.terminates_on)], ['Termination reason', esc(t.termination_reason || '')], ['Emergency contact', esc([t.emergency_contact_name, t.emergency_contact_phone].filter(Boolean).join(' · '))]])) +
        section('Maintenance', table(['Category', 'Urgency', 'Status', 'When'], j.maintenance, function (m) { return '<tr><td>' + esc(m.category) + '</td><td>' + label(m.urgency) + '</td><td>' + statusBadge(m.status) + '</td><td class="num">' + ago(m.created_at) + '</td></tr>'; }, 'None')) + '</div>' +
        section('Rent payments', table(['Due', 'Amount', 'Status', 'Paid'], j.rentPayments, function (p) { return '<tr' + (p.payment_id ? ' class="click" data-pay="' + esc(p.payment_id) + '"' : '') + '><td class="num">' + day(p.due_date) + '</td><td class="num">' + naira(p.amount_kobo) + '</td><td>' + statusBadge(p.status) + '</td><td class="num">' + when(p.paid_at) + '</td></tr>'; }, 'None')) +
        notesBlock('tenancy', t.id, j.notes) + '</div>');
      bindNotes(); bind('[data-pay]', paymentDialog);
    }).catch(fail);
  }

  // ═════════ Jobs ═════════
  PAGES.jobs = function (r) {
    if (r.path[1]) return jobDetail(r.path[1]);
    var tab = r.q.tab || 'all'; var page = Number(r.q.page || 1);
    shell('jobs', 'Jobs', 'Maintenance jobs between landlords and artisans.');
    var st = ['open', 'assigned', 'diagnosing', 'awaiting_approval', 'approved', 'in_progress', 'awaiting_confirmation', 'completed', 'cancelled'];
    api('/admin/jobs' + qs({ status: tab === 'all' ? '' : tab, page: page, limit: PAGE })).then(function (j) {
      view(tabs([['all', 'All']].concat(st.map(function (s) { return [s, s.replace(/_/g, ' ')]; })), tab, function (t) { return '/jobs?tab=' + t; }) +
        '<div class="card">' + table(['Job', 'Property', 'Landlord', 'Artisan', 'Budget', 'Status', 'Posted'], j.jobs, function (x) {
          return '<tr class="click" data-go="#/jobs/' + esc(x.id) + '"><td><b>' + esc(x.title) + '</b><div class="faint">' + esc(x.category) + (x.urgency === 'urgent' ? ' · ' + badge('urgent', 'bad') : '') + '</div></td><td>' + esc(x.properties && x.properties.title || '') + '</td><td>' + name(x.landlord) + '</td><td>' + (x.artisan ? name(x.artisan) : '—') + '</td><td class="num">' + naira(x.budget_min_kobo) + '–' + naira(x.budget_max_kobo) + '</td><td>' + statusBadge(x.status) + '</td><td class="num">' + ago(x.created_at) + '</td></tr>';
        }, 'Nothing here.') + '</div>' + pager(page, j.total, r.raw));
      bindGo();
    }).catch(fail);
  };
  function jobDetail(id) {
    shell('jobs', 'Job', '', '<a class="btn sm" href="#/jobs">← Jobs</a>');
    api('/admin/jobs/' + encodeURIComponent(id)).then(function (j) {
      var x = j.job;
      shell('jobs', x.title, x.category, '<a class="btn sm" href="#/jobs">← Jobs</a>');
      var media = j.media.filter(function (m) { return safeUrl(m.url); }).map(function (m) { return '<a target="_blank" rel="noopener" href="' + safeUrl(m.url) + '" title="' + esc(m.kind) + '"><img alt="' + esc(m.kind) + '" src="' + safeUrl(m.url) + '"></a>'; }).join('');
      view('<div class="stack"><div class="card row between"><div class="row">' + statusBadge(x.status) + (x.urgency === 'urgent' ? badge('Urgent', 'bad') : '') + '</div><div class="row">' + (j.conversationId ? '<button class="btn" data-conv="' + esc(j.conversationId) + '">Read their chat</button>' : '') + '<a class="btn" href="#/escrow">Escrow</a></div></div>' +
        '<div class="grid cols-2">' + section('Details', kv([['Property', x.properties ? '<a href="#/listings/' + esc(x.properties.id) + '">' + esc(x.properties.title) + '</a>' : ''], ['Landlord', userLink(x.landlord)], ['Artisan', x.artisan ? userLink(x.artisan) : ''],
          ['Budget', naira(x.budget_min_kobo) + ' – ' + naira(x.budget_max_kobo)], ['Access notes', esc(x.access_notes || '')], ['Posted', when(x.created_at)], ['Started', when(x.started_at)], ['Completed', when(x.completed_at)]]) + '<div class="quote">' + esc(x.description) + '</div>') +
        '<div class="stack">' + section('Quotes', table(['Artisan', 'Amount', 'ETA', 'Status'], j.quotes, function (q) { return '<tr><td>' + userLink(q.artisan) + '</td><td class="num">' + naira(q.amount_kobo) + '</td><td>' + esc(q.eta || '') + '</td><td>' + statusBadge(q.status) + '</td></tr>'; }, 'No quotes')) +
        section('Escrow', table(['Amount', 'Fee', 'Status'], j.escrows, function (e) { return '<tr><td class="num">' + naira(e.amount_kobo) + '</td><td class="num">' + naira(e.fee_kobo) + '</td><td>' + statusBadge(e.status) + '</td></tr>'; }, 'No escrow')) + '</div></div>' +
        (media ? section('Photos', '<div class="gallery">' + media + '</div>') : '') + notesBlock('job', x.id, j.notes) + '</div>');
      bindNotes(); bind('[data-conv]', openConversation);
    }).catch(fail);
  }

  // ═════════ RentKeepa ═════════
  PAGES.rentsave = function (r) {
    if (r.path[1]) return rentKeepaDetail(r.path[1]);
    var tab = r.q.tab || 'all'; var page = Number(r.q.page || 1);
    var f = { status: ['all', 'returns'].indexOf(tab) >= 0 ? '' : tab, returns: tab === 'returns' ? '1' : '', q: r.q.q || '' };
    var full = !isManager();
    shell('rentsave', 'RentKeepa', 'Tenants saving towards rent. Staff can pause, message and help finish a cancellation, but balances only change through deposits, withdrawals and rent payments.',
      full ? '<button class="btn sm" id="rk-export">Export CSV</button>' : '');
    api('/admin/rentsave' + qs({ status: f.status, returns: f.returns, q: f.q, page: page, limit: PAGE })).then(function (j) {
      var m = j.summary; var stat = function (n, l) { return '<div class="card stat"><span class="n">' + n + '</span><span class="l">' + l + '</span></div>'; };
      var search = '<form class="row" id="rk-search" style="margin-bottom:12px"><input class="input" name="q" placeholder="Tenant name, email, phone, goal name or ID" value="' + esc(f.q) + '"><button class="btn">Search</button>' + (f.q ? '<a class="btn ghost" href="#/rentsave?tab=' + esc(tab) + '">Clear</a>' : '') + '</form>';
      view((m.stuckReturns ? '<div class="alert warn row between" style="margin-bottom:14px"><span><b>' + m.stuckReturns + '</b> cancelled goal' + (m.stuckReturns === 1 ? '' : 's') + ' with ' + naira(m.stuckReturnKobo) + ' still on the way back to the wallet.</span>' +
          (full ? '<button class="btn sm" id="rk-retry-all">Retry all</button>' : '<a class="btn sm" href="#/rentsave?tab=returns">Show</a>') + '</div>' : '') +
        '<div class="grid cols-4" style="margin-bottom:14px">' +
        stat(naira(m.savedKobo), 'Saved in total') + stat(m.active, 'Active plans') + stat(m.onTrackRate == null ? '–' : m.onTrackRate + '%', 'On track (plans with a rent date)') + stat(m.behind || 0, 'Behind plan') +
        stat(m.activeSavers30d || 0, 'Active savers, 30 days') + stat(m.completed || 0, 'Goals completed') + stat((m.deposits30d || 0) + ' / ' + (m.failedDeposits30d || 0) + ' / ' + (m.pendingDeposits30d || 0), 'Deposits ok / failed / pending, 30 days') + stat(naira(m.withdrawnKobo30d || 0), (m.withdrawals30d || 0) + ' withdrawals, 30 days') +
        '</div>' +
        tabs([['all', 'All'], ['active', 'Active'], ['paused', 'Paused', m.paused || ''], ['completed', 'Completed'], ['cancellation_pending', 'Cancelling'], ['cancelled', 'Cancelled'], ['returns', 'Money returning', m.stuckReturns || '']], tab, function (t) { return '/rentsave?tab=' + t + (f.q ? '&q=' + encodeURIComponent(f.q) : ''); }) +
        search +
        '<div class="card">' + table(['Tenant', 'Plan', 'Saved', 'Target', 'Contribution', 'Readiness', 'Status', 'Rent date'], j.plans, function (p) {
          var pct = p.target_kobo ? Math.min(100, Math.floor((Number(p.saved_kobo) + Number(p.external_saved_kobo || 0)) / p.target_kobo * 100)) : 0;
          var ret = p.funds_return_status === 'failed' ? ' ' + badge('return failed', 'bad') : p.funds_return_status === 'pending' ? ' ' + badge('returning', 'warn') : '';
          return '<tr class="click" data-go="#/rentsave/' + esc(p.id) + '"><td>' + name(p.tenant) + '</td><td>' + esc(p.name) + '</td><td class="num"><b>' + naira(p.saved_kobo) + '</b> <span class="faint">' + pct + '%</span></td><td class="num">' + naira(p.target_kobo) + '</td><td class="num">' + naira(p.contribution_kobo) + ' ' + label(p.frequency) + '</td><td>' + esc(label(p.readiness || '')) + '</td><td>' + statusBadge(p.status) + ret + '</td><td class="num">' + day(p.target_date) + '</td></tr>';
        }, 'Nothing here.') + '</div>' + pager(page, j.total, r.raw));
      bindGo();
      var sf = $('#rk-search'); if (sf) sf.onsubmit = function (e) { e.preventDefault(); location.hash = '#/rentsave?tab=' + tab + '&q=' + encodeURIComponent(sf.q.value.trim()); };
      on('rk-export', function () { download('/admin/rentsave/export' + qs({ status: f.status, returns: f.returns, q: f.q }), 'rentcreeb-rentkeepa.csv').catch(function (e) { toast(e.message, true); }); });
      on('rk-retry-all', function () {
        form({ title: 'Retry all money returns', body: 'Tries again to move each cancelled goal\u2019s savings to its owner\u2019s RentCreeb wallet. Each move is all-or-nothing, so nothing is lost if one fails.', confirm: 'Retry all' }).then(function (v) {
          if (v) act(post('/admin/rentsave/returns/retry-all'), null).then(function (x) { toast(x.ok + ' returned (' + naira(x.returnedKobo) + ')' + (x.failed ? ', ' + x.failed + ' failed again' : ''), !!x.failed); });
        });
      });
    }).catch(fail);
  };
  function rentKeepaDetail(id) {
    var back = '<a class="btn sm" href="#/rentsave">← RentKeepa</a>';
    shell('rentsave', 'RentKeepa goal', '', back);
    api('/admin/rentsave/' + encodeURIComponent(id)).then(function (j) {
      var p = j.plan; var ins = j.insights || {}; var t = j.totals || {}; var full = !isManager();
      var buttons = [];
      if (full && p.status === 'active') buttons.push('<button class="btn sm" id="rk-pause">Pause</button>');
      if (full && p.status === 'paused') buttons.push('<button class="btn sm ok" id="rk-resume">Resume</button>');
      if (full && (p.status === 'cancellation_pending' || (p.status === 'cancelled' && p.funds_choice === 'wallet' && Number(p.saved_kobo) > 0))) buttons.push('<button class="btn sm primary" id="rk-retry">Retry money return</button>');
      if (full) buttons.push('<button class="btn sm" id="rk-rem">' + (p.reminders_enabled ? 'Turn reminders off' : 'Turn reminders on') + '</button>');
      buttons.push('<button class="btn sm" id="rk-msg">Message saver</button>');
      shell('rentsave', 'RentKeepa: ' + p.name, p.tenant ? plainName(p.tenant) : '', back + ' ' + buttons.join(' '));
      rememberPage('rentsave', 'RentKeepa: ' + p.name);
      var pct = p.target_kobo ? Math.min(100, Math.floor((Number(p.saved_kobo) + Number(p.external_saved_kobo || 0)) / p.target_kobo * 100)) : 0;
      var KIND = { withdrawal: 'Withdrawal to wallet', apply_to_rent: 'Paid towards rent', cancel_return: 'Returned on cancel', clear_return: 'Returned on clear' };
      var entries = (j.entries || []).map(function (e) { return { at: e.created_at, what: KIND[e.kind] || label(e.kind), amount: -Number(e.amount_kobo), status: e.status, ref: e.reference, note: e.note }; });
      var deps = (j.deposits || []).map(function (d) { return { at: d.paid_at || d.created_at, what: 'Deposit' + (d.channel ? ' (' + label(d.channel) + ')' : ''), amount: Number(d.amount_kobo), status: d.status, ref: d.reference, pay: d.id }; });
      var ledger = deps.concat(entries).sort(function (a, b) { return a.at < b.at ? 1 : -1; });
      view('<div class="stack">' +
        (p.funds_return_status === 'failed' ? '<div class="alert bad">The money return failed' + (p.funds_return_error ? ': ' + esc(p.funds_return_error) : '') + '. The savings are still on this goal.</div>' : '') +
        '<div class="grid cols-4">' +
        ['<b>' + naira(p.saved_kobo) + '</b>', pct + '%', naira(t.depositedKobo || 0), naira((t.withdrawnKobo || 0) + (t.appliedToRentKobo || 0) + (t.returnedKobo || 0))].map(function (n, i) {
          return '<div class="card stat"><span class="n">' + n + '</span><span class="l">' + ['Balance on the goal', 'Of target (incl. saved elsewhere)', 'Deposited in total', 'Moved out (wallet, rent, returns)'][i] + '</span></div>';
        }).join('') + '</div>' +
        '<div class="grid cols-2">' +
        section('Goal', kv([['Status', statusBadge(p.status) + (p.reminders_enabled ? '' : ' ' + badge('reminders off', 'warn'))], ['Tenant', userLink(p.tenant)], ['Target', naira(p.target_kobo)],
          ['Rent', p.rent_kobo ? naira(p.rent_kobo) + ' ' + label(p.rent_frequency || '') : ''], ['Extras', Number(p.extras_kobo) ? naira(p.extras_kobo) + (p.extras_note ? ' · ' + esc(p.extras_note) : '') : ''],
          ['Saved elsewhere', Number(p.external_saved_kobo) ? naira(p.external_saved_kobo) : ''], ['Plan', naira(p.contribution_kobo) + ' ' + label(p.frequency) + (p.interval_days ? ' (every ' + p.interval_days + ' days)' : '')],
          ['Rent date', day(p.target_date)], ['Started', when(p.created_at)], ['Cancelled', p.cancelled_at ? when(p.cancelled_at) + (p.cancel_reason ? ' · ' + esc(p.cancel_reason) : '') : ''],
          ['Money on cancel', p.funds_choice ? label(p.funds_choice) + ' · ' + statusBadge(p.funds_return_status) : '']])) +
        section('Readiness', kv([['Readiness', esc(label(ins.status || ''))], ['Remaining', ins.remainingKobo != null ? naira(ins.remainingKobo) : ''], ['Days left', ins.daysRemaining != null ? esc(ins.daysRemaining) : ''], ['Expected by now', ins.expectedByNowKobo != null ? naira(ins.expectedByNowKobo) : ''],
          ['Recommended', ins.recommendedKobo != null ? naira(ins.recommendedKobo) + ' ' + label(ins.recommendedPer || '') : ''], ['Summary', esc(ins.message || '')], ['Consistency', ins.consistencyPercent != null ? esc(ins.consistencyPercent) + '%' : '']]) +
          '<p class="faint" style="margin:8px 0 0">Readiness reflects saving progress only. It is not a credit score and RentCreeb does not lend.</p>') +
        '</div>' +
        section('Money history', table(['When', 'What', 'Amount', 'Status', 'Reference'], ledger, function (x) {
          return '<tr' + (x.pay ? ' class="click" data-pay="' + esc(x.pay) + '"' : '') + '><td class="num">' + when(x.at) + '</td><td>' + esc(x.what) + (x.note ? '<div class="faint">' + esc(x.note) + '</div>' : '') + '</td><td class="num" style="color:' + (x.amount < 0 ? 'var(--danger)' : 'var(--success, inherit)') + '">' + (x.amount < 0 ? '−' : '+') + naira(Math.abs(x.amount)) + '</td><td>' + statusBadge(x.status) + '</td><td class="faint">' + esc(x.ref || '') + '</td></tr>';
        }, 'No money has moved yet.')) +
        section('Staff actions', table(['When', 'Action', 'By', 'Details'], j.actions, function (a) {
          var d = a.details || {};
          return '<tr><td class="num">' + when(a.created_at) + '</td><td>' + esc(label(String(a.action).replace('rentkeepa.', ''))) + '</td><td>' + name(a.admin) + '</td><td class="faint">' + esc(d.reason || d.title || (d.amountKobo ? naira(d.amountKobo) : '')) + '</td></tr>';
        }, 'No staff actions on this goal.')) +
        notesBlock('rentsave', p.id, j.notes) + '</div>');
      bindNotes(); bind('[data-pay]', paymentDialog);
      var path = '/admin/rentsave/' + encodeURIComponent(p.id);
      on('rk-pause', function () { reason('Pause "' + p.name + '"', 'Why? (kept in the audit log)', { body: 'Contributions and reminders stop. The balance is not touched and the tenant is told their savings are safe.', confirm: 'Pause' }).then(function (v) { if (v) act(post(path + '/pause', { reason: v.reason }), 'Goal paused'); }); });
      on('rk-resume', function () { reason('Resume "' + p.name + '"', 'Why? (kept in the audit log)', { confirm: 'Resume' }).then(function (v) { if (v) act(post(path + '/resume', { reason: v.reason }), 'Goal resumed'); }); });
      on('rk-rem', function () { reason((p.reminders_enabled ? 'Turn off' : 'Turn on') + ' reminders', 'Why? (kept in the audit log)', { confirm: p.reminders_enabled ? 'Turn off' : 'Turn on' }).then(function (v) { if (v) act(post(path + '/reminders', { enabled: !p.reminders_enabled, reason: v.reason }), 'Reminders updated'); }); });
      on('rk-retry', function () { form({ title: 'Retry money return', body: 'Moves ' + naira(p.saved_kobo) + ' from this cancelled goal to the tenant\u2019s RentCreeb wallet in one step. If it fails, the money stays on the goal.', confirm: 'Retry' }).then(function (v) { if (v) act(post(path + '/retry-return'), 'Money returned to the wallet'); }); });
      on('rk-msg', function () {
        form({ title: 'Message ' + (p.tenant ? plainName(p.tenant) : 'the saver'), body: 'Sent as an in-app notification about this goal. Keep it supportive: never offer loans or promise approval.', confirm: 'Send',
          fields: [{ name: 'title', label: 'Title', required: true, value: 'About your rent goal' }, { name: 'body', label: 'Message', type: 'textarea', required: true, min: 3 }] }).then(function (v) {
          if (v) act(post(path + '/message', { title: v.title, body: v.body }), 'Message sent');
        });
      });
    }).catch(fail);
  }

  // ═════════ Announcements ═════════
  PAGES.announcements = function (r) {
    var page = Number(r.q.page || 1);
    shell('announcements', 'Announcements', 'Send a notification to everyone, or to a group.');
    api('/admin/announcements' + qs({ page: page, limit: PAGE })).then(function (j) {
      var roleChecks = ROLES.filter(function (x) { return x[0] !== 'admin'; }).map(function (x) { return '<label class="check"><input type="checkbox" name="role" value="' + x[0] + '"><span>' + x[1] + '</span></label>'; }).join('');
      view((j.available ? '' : '<div class="alert warn" style="margin-bottom:14px">Apply migration 013_admin_tools.sql in Supabase to keep a history of announcements. Sending still works.</div>') +
        '<div class="grid cols-2"><form class="card stack" id="ann"><h3>New announcement</h3><label class="field stack" style="gap:6px"><span>Title</span><input class="input" name="title" maxlength="80" required></label>' +
        '<label class="stack" style="gap:6px"><span>Message</span><textarea class="input" name="body" maxlength="1000" required></textarea></label>' +
        '<div class="stack" style="gap:6px"><span>Who gets it</span><div class="checks">' + roleChecks + '</div><span class="faint">Tick none to send to every role. Suspended and closed accounts are skipped.</span></div>' +
        '<label class="stack" style="gap:6px"><span>Verification</span><select class="input" name="verification"><option value="any">Anyone</option><option value="verified">NIN-verified only</option><option value="unverified">Not yet verified (e.g. a reminder to verify)</option></select></label>' +
        '<label class="check"><input type="checkbox" name="email"><span>Also send by email</span></label>' +
        '<div class="row" style="justify-content:flex-end"><button type="button" class="btn" id="ann-preview">Count recipients</button><button class="btn primary">Send…</button></div></form>' +
        section('Sent', table(['When', 'Title', 'Audience', 'Recipients', 'By'], j.announcements, function (a) {
          var aud = a.audience || {};
          return '<tr><td class="num">' + when(a.created_at) + '</td><td><b>' + esc(a.title) + '</b><div class="faint">' + esc(String(a.body).slice(0, 100)) + '</div></td><td class="faint">' + esc(((aud.roles || []).join(', ') || 'everyone') + (aud.verification && aud.verification !== 'any' ? ' · ' + aud.verification : '') + (aud.email ? ' · +email' : '')) + '</td><td class="num">' + esc(a.recipients) + '</td><td>' + name(a.admin) + '</td></tr>';
        }, 'Nothing sent yet.')) + '</div>');
      var payload = function (dry) {
        var f = $('#ann');
        return { title: f.title.value.trim(), body: f.body.value.trim(), email: f.email.checked, dryRun: dry,
          audience: { roles: $$('input[name=role]:checked', f).map(function (x) { return x.value; }), verification: f.verification.value } };
      };
      on('ann-preview', function () { var p = payload(true); if (!p.title) p.title = 'Preview'; if (!p.body) p.body = 'Preview'; post('/admin/announcements', p).then(function (x) { toast(x.recipients + ' people would get this'); }).catch(function (e) { toast(e.message, true); }); });
      $('#ann').onsubmit = function (e) {
        e.preventDefault(); var p = payload(true);
        if (p.title.length < 2 || p.body.length < 2) { toast('Add a title and a message', true); return; }
        post('/admin/announcements', p).then(function (x) {
          return form({ title: 'Send to ' + x.recipients + ' people?', body: '“' + p.title + '”: this cannot be unsent.', confirm: 'Send now' }).then(function (ok) {
            if (ok) { p.dryRun = false; act(post('/admin/announcements', p), 'Sending to ' + x.recipients + ' people'); }
          });
        }).catch(function (err) { toast(err.message, true); });
      };
    }).catch(fail);
  };

  // ═════════ Careers: open roles on rentcreeb.com/careers ═════════
  PAGES.careers = function () {
    shell('careers', 'Open roles', 'Roles listed on the website careers page. Changes show on the site within about a minute.', '<a class="btn" href="#/career-applications">Applications</a><button class="btn primary" id="car-new">Add a role</button>');
    api('/admin/careers').then(function (j) {
      var opts = function (list) { return list.map(function (x) { return [x, x]; }); };
      var edit = function (role) {
        role = role || {};
        return form({ title: role.id ? 'Edit role' : 'Add an open role', wide: true, confirm: role.id ? 'Save' : 'Add role', fields: [
          { name: 'title', label: 'Job title', required: true, min: 3, value: role.title, placeholder: 'e.g. Senior backend engineer' },
          { name: 'team', label: 'Team', type: 'select', options: opts(j.teams), value: role.team || j.teams[0] },
          { name: 'location', label: 'Location', required: true, min: 2, value: role.location, placeholder: 'e.g. Lagos' },
          { name: 'type', label: 'Employment type', type: 'select', options: opts(j.types), value: role.type || j.types[0] },
          { name: 'workplace', label: 'Workplace', type: 'select', options: opts(j.workplaces), value: role.workplace || j.workplaces[0] },
          { name: 'salary', label: 'Salary (optional)', value: role.salary, placeholder: 'e.g. ₦150,000 monthly' },
          { name: 'summary', label: 'Short summary (shown on the card)', type: 'textarea', required: true, min: 10, value: role.summary, placeholder: 'One or two sentences about the role.' },
          { name: 'description', label: 'Full description (optional)', type: 'textarea', value: role.description, placeholder: 'What you will do, what we are looking for, benefits…', hint: 'Start a line with "- " for a bullet point and "### " for a heading.' },
          { name: 'applyUrl', label: 'External apply link (optional)', value: role.applyUrl, placeholder: 'https://…', hint: 'Leave empty and applicants use the form on the careers page, which emails the RentCreeb inbox.' },
          { name: 'status', label: 'Status', type: 'select', options: [['open', 'Open: shown on the website'], ['closed', 'Closed: hidden from the website']], value: role.status || 'open' },
        ] }).then(function (v) {
          if (!v) return;
          v.description = v.description || ''; v.applyUrl = v.applyUrl || ''; v.salary = v.salary || '';
          return role.id ? act(api('/admin/careers/' + role.id, { method: 'PUT', body: v }), 'Role saved') : act(post('/admin/careers', v), 'Role added');
        }).catch(function () {});
      };
      var open = j.roles.filter(function (x) { return x.status === 'open'; }).length;
      view('<div class="alert info" style="margin-bottom:14px">' + (open ? open + ' open role' + (open === 1 ? ' is' : 's are') + ' showing on the careers page.' : 'No open roles: the careers page asks people to send a general application.') + '</div>' +
        section('Roles', table(['Role', 'Team', 'Location', 'Status', 'Applicants', 'Updated', ''], j.roles, function (x) {
          return '<tr><td><b>' + esc(x.title) + '</b><div class="faint">' + esc(String(x.summary || '').slice(0, 110)) + '</div></td><td>' + esc(x.team) + '</td><td>' + esc(x.location) + '<div class="faint">' + esc(x.type + ' · ' + x.workplace) + '</div></td>' +
            '<td>' + (x.status === 'open' ? badge('Open', 'ok') : badge('Closed')) + '</td><td class="num"><a href="#/career-applications?stage=all&role=' + encodeURIComponent(x.id) + '">' + (x.applicants ? x.applicants.total : 0) + '</a>' + (x.applicants && x.applicants.active ? ' <span class="faint">(' + x.applicants.active + ' active)</span>' : '') + '</td><td class="num">' + when(x.updatedAt) + '</td>' +
            '<td class="row" style="justify-content:flex-end;flex-wrap:nowrap"><button class="btn sm" data-car-edit="' + esc(x.id) + '">Edit</button>' +
            '<button class="btn sm" data-car-toggle="' + esc(x.id) + '">' + (x.status === 'open' ? 'Close' : 'Reopen') + '</button>' +
            '<button class="btn sm danger" data-car-del="' + esc(x.id) + '">Delete</button></td></tr>';
        }, 'No roles yet. Add one and it appears on rentcreeb.com/careers.')));
      var find = function (id) { return j.roles.filter(function (x) { return x.id === id; })[0]; };
      on('car-new', function () { edit(); });
      bind('[data-car-edit]', function (id) { edit(find(id)); });
      bind('[data-car-toggle]', function (id) { var x = find(id); act(api('/admin/careers/' + id, { method: 'PUT', body: { status: x.status === 'open' ? 'closed' : 'open' } }), x.status === 'open' ? 'Role closed' : 'Role reopened').catch(function () {}); });
      bind('[data-car-del]', function (id) {
        var x = find(id);
        form({ title: 'Delete “' + x.title + '”?', body: 'It disappears from the website. To hide it but keep it for later, close it instead.', confirm: 'Delete role', danger: true }).then(function (ok) {
          if (ok) act(api('/admin/careers/' + id, { method: 'DELETE' }), 'Role deleted').catch(function () {});
        });
      });
    }).catch(fail);
  };

  // ═════════ Hiring: applications from the careers page through to employment (migration 061) ═════════
  var CAREER_TONE = { applied: '', screening: 'grey', interview: 'warn', assessment: 'warn', references: 'warn', offer: 'ok', hired: 'ok', rejected: 'bad', withdrawn: 'grey' };
  var CAREER_PIPE = ['applied', 'screening', 'interview', 'assessment', 'references', 'offer', 'hired'];
  function careerStage(stage, labels) { return badge(labels[stage] || stage, CAREER_TONE[stage]); }
  function careerStars(n) { return n ? '<span class="stars">' + '★★★★★'.slice(0, n) + '</span><span class="faint">' + '★★★★★'.slice(n) + '</span>' : '<span class="faint">—</span>'; }
  /** Multipart request (attachments, offer letters) with the admin's token. */
  function sendForm(path, fd, retried) {
    return fetch(API + path, { method: 'POST', headers: { Authorization: 'Bearer ' + session.access_token }, body: fd }).then(function (res) {
      if (res.status === 401 && !retried) return refreshSession().then(function () { return sendForm(path, fd, true); });
      return res.json().catch(function () { return {}; }).then(function (j) {
        if (!res.ok) { var vd = j.error && Array.isArray(j.error.details) ? j.error.details.slice(0, 2).map(function (d) { return d.message; }).join(' · ') : ''; throw new Error(vd || (j.error && j.error.message) || ('Request failed (' + res.status + ')')); }
        getCache = {}; return j;
      });
    });
  }
  function careerFiles(files) {
    return (files || []).filter(function (f) { return f.url; }).map(function (f) {
      return '<a class="file-chip" target="_blank" rel="noopener" href="' + safeUrl(f.url) + '" style="margin-top:6px;white-space:normal"><span class="fi">' + esc((String(f.name).split('.').pop() || 'file').slice(0, 4).toUpperCase()) + '</span><div><b>' + esc(f.name) + '</b><span class="faint">' + (f.size ? Math.max(1, Math.round(f.size / 1024)) + ' KB' : '') + '</span></div></a>';
    }).join('');
  }
  /** ISO → value for <input type="datetime-local"> in this browser's time zone. */
  function localInput(iso) { var d = iso ? new Date(iso) : new Date(Date.now() + 86400000); d.setSeconds(0, 0); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); }

  PAGES['career-applications'] = function (r) {
    if (r.path[1]) return careerApplication(r.path[1]);
    var stage = r.q.stage || 'active', role = r.q.role || '', q = r.q.q || '', page = Number(r.q.page || 1);
    shell('career-applications', 'Applications', 'Everyone who applied on the careers page, from application to employment.', '<a class="btn" href="#/careers">Open roles</a>');
    api('/admin/career-applications' + qs({ stage: stage, role: role, q: q, page: page })).then(function (j) {
      var labels = {}; j.stages.forEach(function (s) { labels[s[0]] = s[1]; });
      var hashFor = function (s) { return '/career-applications' + qs({ stage: s, role: role, q: q }); };
      var tabItems = [['active', 'Active', String(j.counts.active || '')]].concat(j.stages.map(function (s) { return [s[0], s[1], String(j.counts[s[0]] || '')]; })).concat([['all', 'All', String(j.counts.all || '')]]);
      var roleOpts = '<option value="">All roles</option><option value="general"' + (role === 'general' ? ' selected' : '') + '>General applications</option>' +
        j.roles.map(function (x) { return '<option value="' + esc(x.id) + '"' + (x.id === role ? ' selected' : '') + '>' + esc(x.title) + (x.status === 'closed' ? ' (closed)' : '') + '</option>'; }).join('');
      view((j.unread ? '<div class="alert info" style="margin-bottom:14px">' + j.unread + ' application' + (j.unread === 1 ? ' has' : 's have') + ' something new from the applicant (marked <b style="color:var(--primary)">●</b>).</div>' : '') +
        tabs(tabItems, stage, hashFor) +
        '<form class="row" id="ca-filter" style="margin-bottom:12px;flex-wrap:wrap"><select class="input" name="role" style="max-width:300px">' + roleOpts + '</select><input class="input" name="q" placeholder="Search name, email or role" value="' + esc(q) + '" style="max-width:280px"><button class="btn">Filter</button></form>' +
        section('Applications', table(['Applicant', 'Role', 'Stage', 'Rating', 'Applied', 'Last activity'], j.applications, function (a) {
          return '<tr><td>' + (a.unread_admin ? '<b style="color:var(--primary)" title="New from the applicant">● </b>' : '') + '<a href="#/career-applications/' + esc(a.id) + '"><b>' + esc(a.name) + '</b></a><div class="faint">' + esc(a.email) + '</div></td>' +
            '<td>' + esc(a.role_title) + '</td><td>' + careerStage(a.stage, labels) + (a.offer && a.offer.status ? '<div class="faint">Offer ' + esc(a.offer.status) + '</div>' : '') + '</td>' +
            '<td>' + careerStars(a.rating) + '</td><td class="num">' + when(a.created_at) + '</td><td class="num">' + when(a.last_activity_at) + '</td></tr>';
        }, stage === 'active' ? 'No active applications. They appear here as soon as someone applies on the careers page.' : 'No applications at this stage.')) +
        pager(page, j.total, hashFor(stage)));
      $('#ca-filter').onsubmit = function (e) { e.preventDefault(); location.hash = '#/career-applications' + qs({ stage: stage, role: this.role.value, q: this.q.value.trim() }); };
    }).catch(function (e) {
      if (e.code === 'MIGRATION_REQUIRED') { view('<div class="alert warn">' + esc(e.message) + '. Open roles still work: <a href="#/careers">manage open roles</a>.</div>'); return; }
      fail(e);
    });
  };

  var CAREER_TEMPLATES = [
    ['Ask for availability', 'We would like to arrange a conversation about the {role} role. Please reply with a few days and times that work for you over the next week.'],
    ['Request documents', 'Thank you for your interest in the {role} role. To move forward, please send us the following by replying on your application page:\n\n- An up-to-date CV\n- A copy of a valid ID\n- Any certificates relevant to the role'],
    ['Assessment instructions', 'As the next step for the {role} role, we would like you to complete a short assessment.\n\n[Describe the task and what a good answer looks like]\n\nPlease submit your work by replying on your application page by [date].'],
    ['Ask for references', 'We are moving forward with your application for the {role} role and would like to check your references. Please reply with the names, roles, phone numbers and email addresses of two professional referees.'],
    ['Thank you after interview', 'Thank you for taking the time to speak with us about the {role} role. We enjoyed learning more about you and will be in touch with next steps soon.'],
    ['Onboarding: first day', 'Welcome aboard! Here is what to expect on your first day:\n\n- Start time and place: [details]\n- Who you will meet: [names]\n- What to bring: valid ID and your signed contract\n\nPlease reply if you have any questions.'],
  ];

  function careerApplication(id) {
    shell('career-applications', 'Application', '');
    api('/admin/career-applications/' + id).then(function (j) {
      var a = j.application, labels = {}; j.stages.forEach(function (s) { labels[s[0]] = s[1]; });
      var closed = ['hired', 'rejected', 'withdrawn'].indexOf(a.stage) >= 0;
      var o = a.offer;
      var base = '/admin/career-applications/' + id;
      shell('career-applications', a.name, a.role_title + ' · applied ' + when(a.created_at),
        '<a class="btn" href="#/career-applications">← Applications</a>' +
        (a.stage !== 'withdrawn' ? '<button class="btn" id="ca-link">Send a new application link</button>' : '') +
        (!closed ? '<button class="btn danger" id="ca-reject">Not progressing…</button>' : '') +
        '<button class="btn danger" id="ca-del">Delete</button>');
      rememberPage('career-applications', a.name + ' · ' + a.role_title);

      // Pipeline: click a stage to move there (interview and offer open their own forms).
      var at = CAREER_PIPE.indexOf(a.stage);
      var pipe = '<div class="pipe">' + CAREER_PIPE.map(function (s, i) {
        return '<button type="button" class="' + (s === a.stage ? 'on' : (at >= 0 && i < at ? 'done' : '')) + '" data-ca-stage="' + s + '"' + (a.stage === 'withdrawn' ? ' disabled' : '') + '>' + (i + 1) + '. ' + esc(labels[s]) + '</button>';
      }).join('') + '</div>' + (at < 0 ? '<div>' + careerStage(a.stage, labels) + ' <span class="faint">since ' + when(a.stage_changed_at) + '</span></div>' : '<div class="faint">' + esc(labels[a.stage]) + ' since ' + when(a.stage_changed_at) + '</div>');

      var cv = (a.cvUrl ? '<a class="btn sm primary" target="_blank" rel="noopener" href="' + safeUrl(a.cvUrl) + '">Open CV · ' + esc(a.cv_name || 'file') + '</a> ' : '') +
        (a.cv_link ? '<a class="btn sm" target="_blank" rel="noopener noreferrer" href="' + safeUrl(a.cv_link) + '">CV link</a>' : '');
      var rate = '<span class="rate">' + [1, 2, 3, 4, 5].map(function (n) { return '<button type="button" class="' + (a.rating >= n ? 'on' : '') + '" data-ca-rate="' + n + '" title="' + n + ' of 5">★</button>'; }).join('') + '</span>';
      var tagsHtml = (a.tags || []).length ? '<span class="chips">' + a.tags.map(function (t) { return badge(t, 'grey'); }).join('') + '</span>' : '<span class="faint">None</span>';
      var applicant = section('Applicant', kv([
        ['Email', '<a href="mailto:' + esc(a.email) + '">' + esc(a.email) + '</a>'], ['Phone', a.phone ? '<a href="tel:' + esc(a.phone) + '">' + esc(a.phone) + '</a>' : ''],
        ['Location', esc(a.location || '')], ['Team interest', esc(a.team || '')],
        ['RentCreeb account', a.user_id ? '<a href="#/users/' + esc(a.user_id) + '">Open account →</a>' : '<span class="faint">applied before sign-in was required</span>'],
        ['Profile', a.profile_url ? '<a target="_blank" rel="noopener noreferrer" href="' + safeUrl(a.profile_url) + '">' + esc(a.profile_url) + '</a>' : ''],
        ['CV', cv || '<span class="faint">None</span>'], ['Rating', rate], ['Tags', tagsHtml + ' <button class="btn sm" id="ca-tags">Edit</button>'],
      ]) + '<div class="stack" style="gap:4px"><b>Cover letter</b><div style="white-space:pre-wrap;line-height:1.55">' + esc(a.cover_letter || '—') + '</div></div>');

      // Interviews
      var ivs = j.interviews.map(function (iv) {
        var st = { scheduled: badge('Scheduled', 'warn'), completed: badge('Completed', 'ok'), cancelled: badge('Cancelled', 'grey'), no_show: badge('No-show', 'bad') }[iv.status];
        var resp = iv.status === 'scheduled' ? (iv.applicant_response === 'confirmed' ? badge('Applicant confirmed', 'ok') : iv.applicant_response === 'reschedule_requested' ? badge('Asked to reschedule', 'bad') : badge('Waiting for confirmation', 'grey')) : '';
        return '<div class="note"><div class="row between"><b>' + esc(iv.title) + '</b>' + st + '</div><div>' + esc(iv.when) + ' · ' + esc(iv.duration_min) + ' min · ' + esc(iv.modeLabel) + '</div>' +
          (iv.location ? '<div class="faint" style="word-break:break-all">' + esc(iv.location) + '</div>' : '') + (iv.interviewers ? '<div class="faint">With ' + esc(iv.interviewers) + '</div>' : '') +
          (resp ? '<div>' + resp + (iv.applicant_note ? ' <span class="faint">“' + esc(iv.applicant_note) + '”</span>' : '') + '</div>' : '') +
          (iv.feedback || iv.score ? '<div style="white-space:pre-wrap" class="faint">Feedback' + (iv.score ? ' (' + iv.score + '/5)' : '') + ': ' + esc(iv.feedback || '') + '</div>' : '') +
          '<div class="row" style="gap:6px;margin-top:4px;flex-wrap:wrap">' + (iv.status === 'scheduled'
            ? '<button class="btn sm" data-ca-ivdone="' + iv.id + '">Record outcome</button><button class="btn sm" data-ca-ivedit="' + iv.id + '">Reschedule</button><button class="btn sm danger" data-ca-ivcancel="' + iv.id + '">Cancel</button>'
            : '<button class="btn sm" data-ca-ivdone="' + iv.id + '">Edit feedback</button>') + '</div></div>';
      }).join('');
      var interviews = section('Interviews', ivs || '<div class="empty">No interviews yet.</div>', !closed ? '<button class="btn sm primary" id="ca-iv">Schedule interview</button>' : '');

      // Offer
      var offerTone = { sent: 'warn', accepted: 'ok', declined: 'bad', withdrawn: 'grey' };
      var offer = section('Offer', o ? kv([
        ['Status', badge(o.status === 'sent' ? 'Waiting for answer' : o.status.charAt(0).toUpperCase() + o.status.slice(1), offerTone[o.status]) + (o.version > 1 ? ' <span class="faint">version ' + o.version + '</span>' : '')],
        ['Position', esc(o.title)], ['Salary', esc(o.salary)], ['Start date', esc(o.startDate)], ['Type', esc(o.employmentType || '')], ['Benefits', esc(o.benefits || '')],
        ['Answer by', o.expiresAt ? when(o.expiresAt) : ''], ['Offer letter', o.letterUrl ? '<a target="_blank" rel="noopener" href="' + safeUrl(o.letterUrl) + '">' + esc(o.letterName || 'Offer letter') + '</a>' : ''],
        ['Sent', when(o.sentAt)], ['Answered', o.respondedAt ? when(o.respondedAt) + (o.response ? '<div class="faint">“' + esc(o.response) + '”</div>' : '') : ''],
        o.withdrawReason ? ['Withdrawn', esc(o.withdrawReason)] : null,
      ]) : '<div class="empty">No offer yet.</div>',
        (!closed && (!o || o.status !== 'accepted') ? '<button class="btn sm primary" id="ca-offer">' + (o && o.status !== 'withdrawn' ? 'Update offer' : 'Make an offer') + '</button>' : '') +
        (o && (o.status === 'sent' || (o.status === 'accepted' && a.stage !== 'hired')) ? ' <button class="btn sm danger" id="ca-offer-wd">Withdraw</button>' : '') +
        (o && o.status === 'accepted' && a.stage !== 'hired' ? ' <button class="btn sm primary" id="ca-hire">Mark as hired</button>' : ''));

      // Onboarding (after the offer is accepted)
      var onboarding = '';
      if (a.stage === 'hired' || (o && o.status === 'accepted')) {
        var ob = a.onboarding || {}, items = ob.items || {};
        var done = j.onboardingItems.filter(function (it) { return items[it[0]] && items[it[0]].done; }).length, total = j.onboardingItems.length;
        onboarding = section('Onboarding', '<div class="row between"><span>' + done + ' of ' + total + ' done</span><label class="row" style="gap:6px">Start date <input type="date" class="input" id="ca-start" value="' + esc(ob.startDate || '') + '" style="width:auto"></label></div>' +
          '<div class="progress"><span style="width:' + Math.round(done / total * 100) + '%"></span></div><div class="stack" style="gap:6px">' +
          j.onboardingItems.map(function (it) { var d = items[it[0]] && items[it[0]].done; return '<label class="check"><input type="checkbox" data-ca-ob="' + it[0] + '"' + (d ? ' checked' : '') + '><span>' + esc(it[1]) + (d && items[it[0]].at ? ' <span class="faint">· ' + when(items[it[0]].at) + '</span>' : '') + '</span></label>'; }).join('') + '</div>');
      }

      var others = j.otherApplications.length ? section('Other applications from ' + a.email, j.otherApplications.map(function (x) { return '<div class="note"><a href="#/career-applications/' + esc(x.id) + '">' + esc(x.role_title) + '</a> <span class="faint">' + when(x.created_at) + '</span> ' + careerStage(x.stage, labels) + '</div>'; }).join('')) : '';

      // Conversation and timeline
      var first = esc(String(a.name).split(/\s+/)[0]);
      var thread = j.events.map(function (e) {
        var by = e.admin ? name(e.admin) : '';
        var meta = '<div class="meta">' + when(e.created_at) + (by ? ' · ' + by : '') + '</div>';
        if (e.kind === 'reply') return '<div class="msg"><b>' + first + '</b>\n' + esc(e.body || '') + careerFiles(e.files) + meta + '</div>';
        if (e.kind === 'message') return '<div class="msg right">' + (e.meta && e.meta.subject ? '<b>' + esc(e.meta.subject) + '</b>\n' : '') + esc(e.body || '') + careerFiles(e.files) + meta + '<div class="meta">Emailed and shown on their application page</div></div>';
        if (e.kind === 'note') return '<div class="msg right internal"><b>Internal note</b>\n' + esc(e.body || '') + meta + '</div>';
        var who = e.admin_id ? '' : (e.kind === 'applied' ? '' : first + ': ');
        return '<div class="msg system">' + esc(who + (e.body || e.kind)) + ' · ' + when(e.created_at) + (by ? ' · ' + by : '') + '</div>';
      }).join('');
      var compose = '<form class="stack" id="ca-compose" style="gap:8px">' +
        '<div class="row between" style="flex-wrap:wrap;gap:8px"><div class="seg" id="ca-mode"><button type="button" class="on" data-m="message">Message applicant</button><button type="button" data-m="note">Internal note</button></div>' +
        '<select class="input" id="ca-tpl" style="max-width:240px"><option value="">Start from a template…</option>' + CAREER_TEMPLATES.map(function (t, i) { return '<option value="' + i + '">' + esc(t[0]) + '</option>'; }).join('') + '</select></div>' +
        '<input class="input" name="subject" id="ca-subject" maxlength="150" placeholder="Subject (optional)">' +
        '<textarea class="input" name="body" rows="5" maxlength="8000" placeholder="They get this by email and on their application page, and can reply there."></textarea>' +
        '<div class="row between" style="flex-wrap:wrap;gap:8px"><input type="file" name="file" id="ca-file" accept=".pdf,.doc,.docx,.jpg,.jpeg,.png,.webp"><button class="btn primary" id="ca-send">Send message</button></div></form>';
      var convo = section('Conversation & timeline', '<div class="msgs thread" id="ca-thread">' + (thread || '<div class="empty">Nothing yet.</div>') + '</div>' + compose);

      view('<div class="card stack" style="margin-bottom:16px">' + pipe + '</div>' +
        '<div class="grid cols-2" style="align-items:start"><div class="stack">' + applicant + interviews + offer + onboarding + others + '</div><div class="stack">' + convo + '</div></div>');
      var th = $('#ca-thread'); if (th) th.scrollTop = th.scrollHeight;

      // ── actions ──
      var moveStage = function (to) {
        var notifyDefault = ['assessment', 'references', 'hired', 'rejected'].indexOf(to) >= 0;
        form({ title: 'Move to ' + labels[to] + '?', danger: to === 'rejected', confirm: to === 'rejected' ? 'Close application' : 'Move', wide: true, fields: [
          { name: 'notify', label: 'Email the applicant', type: 'checkbox', value: notifyDefault, hint: 'The message is also shown on their application page.' },
          { name: 'message', label: 'Message', type: 'textarea', value: j.stageTemplates[to] || '' },
        ] }).then(function (v) {
          if (!v) return;
          act(post(base + '/stage', { stage: to, notify: !!v.notify, message: v.message }), 'Moved to ' + labels[to]).catch(function () {});
        });
      };
      var fileField = function (id, label) { return '<label class="field"><span>' + esc(label) + '</span><input type="file" id="' + id + '" accept=".pdf,.doc,.docx"></label>'; };
      var interviewForm = function (iv) {
        iv = iv || {};
        return form({ title: iv.id ? 'Reschedule interview' : 'Schedule an interview', confirm: iv.id ? 'Save' : 'Schedule', wide: true, fields: [
          { name: 'title', label: 'Title', value: iv.title || 'Interview', required: true, placeholder: 'e.g. First interview, Final interview' },
          { name: 'when', label: 'Date and time (your time zone)', type: 'datetime-local', value: localInput(iv.scheduled_at), required: true },
          { name: 'durationMin', label: 'Length (minutes)', type: 'number', value: iv.duration_min || 30 },
          { name: 'mode', label: 'How', type: 'select', options: [['video', 'Video call'], ['phone', 'Phone call'], ['in_person', 'In person']], value: iv.mode || 'video' },
          { name: 'location', label: 'Meeting link, phone number or address', value: iv.location, placeholder: 'https://meet.google.com/…' },
          { name: 'interviewers', label: 'Interviewers (internal)', value: iv.interviewers, placeholder: 'e.g. Ada (CEO), Tunde (Growth)' },
          { name: 'message', label: 'Note for the applicant (optional)', type: 'textarea', placeholder: 'Anything they should prepare or bring.' },
          { name: 'notify', label: 'Email the applicant the details', type: 'checkbox', value: true },
        ] }).then(function (v) {
          if (!v) return;
          var at = new Date(v.when); if (isNaN(at)) { toast('Pick a date and time', true); return; }
          var body = { title: v.title, scheduledAt: at.toISOString(), durationMin: Number(v.durationMin || 30), mode: v.mode, location: v.location || '', interviewers: v.interviewers || '', message: v.message, notify: !!v.notify };
          act(iv.id ? api(base + '/interviews/' + iv.id, { method: 'PUT', body: body }) : post(base + '/interviews', body), iv.id ? 'Interview updated' : 'Interview scheduled').catch(function () {});
        });
      };
      var offerForm = function () {
        var letter = null; var cur = o && o.status !== 'withdrawn' ? o : {};
        var p = form({ title: cur.title ? 'Update the offer' : 'Make an offer', confirm: 'Send offer', wide: true,
          body: 'The applicant gets an email and can accept or decline on their application page.',
          html: fileField('ca-letter', 'Offer letter (optional, PDF or Word)' + (cur.letterName ? ': leave empty to keep ' + cur.letterName : '')), fields: [
            { name: 'title', label: 'Position', value: cur.title || a.role_title, required: true },
            { name: 'salary', label: 'Salary', value: cur.salary, required: true, placeholder: 'e.g. ₦150,000 monthly' },
            { name: 'startDate', label: 'Start date', type: 'date', value: cur.startDate, required: true },
            { name: 'employmentType', label: 'Employment type', type: 'select', options: [['Full-time', 'Full-time'], ['Part-time', 'Part-time'], ['Contract', 'Contract'], ['Internship', 'Internship']], value: cur.employmentType || 'Full-time' },
            { name: 'expiresAt', label: 'Answer by (optional)', type: 'date', value: cur.expiresAt ? String(cur.expiresAt).slice(0, 10) : '' },
            { name: 'benefits', label: 'Benefits (optional)', type: 'textarea', value: cur.benefits },
            { name: 'message', label: 'Message (optional)', type: 'textarea', value: cur.message, placeholder: 'We are delighted to offer you…' },
            { name: 'notify', label: 'Email the applicant', type: 'checkbox', value: true },
          ] });
        var inp = $('#ca-letter'); if (inp) inp.onchange = function () { letter = inp.files[0] || null; };
        p.then(function (v) {
          if (!v) return;
          var fd = new FormData();
          ['title', 'salary', 'startDate', 'employmentType', 'expiresAt', 'benefits', 'message'].forEach(function (k) { if (v[k]) fd.append(k, v[k]); });
          fd.append('notify', v.notify ? 'true' : 'false');
          if (letter) fd.append('letter', letter, letter.name);
          act(sendForm(base + '/offer', fd), 'Offer sent').catch(function () {});
        });
      };

      bind('[data-ca-stage]', function (s) {
        if (s === a.stage) return;
        if (s === 'interview' && !closed) return interviewForm();
        if (s === 'offer' && !closed) return offerForm();
        moveStage(s);
      });
      on('ca-reject', function () { moveStage('rejected'); });
      on('ca-iv', function () { interviewForm(); });
      on('ca-offer', offerForm);
      on('ca-hire', function () { moveStage('hired'); });
      on('ca-offer-wd', function () {
        form({ title: 'Withdraw the offer?', danger: true, confirm: 'Withdraw offer', fields: [
          { name: 'reason', label: 'Reason (sent to the applicant if you email them)', type: 'textarea', required: true, min: 3 },
          { name: 'notify', label: 'Email the applicant', type: 'checkbox', value: true },
        ] }).then(function (v) { if (v) act(post(base + '/offer/withdraw', { reason: v.reason, notify: !!v.notify }), 'Offer withdrawn').catch(function () {}); });
      });
      bind('[data-ca-ivedit]', function (iid) { interviewForm(j.interviews.filter(function (x) { return x.id === iid; })[0]); });
      bind('[data-ca-ivcancel]', function (iid) {
        form({ title: 'Cancel this interview?', danger: true, confirm: 'Cancel interview', fields: [
          { name: 'message', label: 'Message to the applicant (optional)', type: 'textarea' },
          { name: 'notify', label: 'Email the applicant', type: 'checkbox', value: true },
        ] }).then(function (v) { if (v) act(api(base + '/interviews/' + iid, { method: 'PUT', body: { status: 'cancelled', notify: !!v.notify, message: v.message } }), 'Interview cancelled').catch(function () {}); });
      });
      bind('[data-ca-ivdone]', function (iid) {
        var iv = j.interviews.filter(function (x) { return x.id === iid; })[0];
        form({ title: 'Interview outcome', confirm: 'Save', wide: true, fields: [
          { name: 'status', label: 'What happened', type: 'select', options: [['completed', 'Completed'], ['no_show', 'Applicant did not attend'], ['scheduled', 'Still scheduled']], value: iv.status === 'scheduled' ? 'completed' : iv.status },
          { name: 'score', label: 'Score (internal)', type: 'select', options: [['', 'No score'], ['1', '1 – Poor'], ['2', '2'], ['3', '3 – OK'], ['4', '4'], ['5', '5 – Excellent']], value: iv.score || '' },
          { name: 'feedback', label: 'Feedback (internal, never shown to the applicant)', type: 'textarea', value: iv.feedback },
        ] }).then(function (v) {
          if (v) act(api(base + '/interviews/' + iid, { method: 'PUT', body: { status: v.status, score: v.score ? Number(v.score) : null, feedback: v.feedback || null } }), 'Saved').catch(function () {});
        });
      });
      bind('[data-ca-rate]', function (n) { act(api(base, { method: 'PUT', body: { rating: Number(n) === a.rating ? null : Number(n) } }), 'Rating saved').catch(function () {}); });
      on('ca-tags', function () {
        form({ title: 'Tags', confirm: 'Save', fields: [{ name: 'tags', label: 'Comma-separated', value: (a.tags || []).join(', '), placeholder: 'e.g. strong sales, Lagos, referral' }] }).then(function (v) {
          if (!v) return;
          var t = String(v.tags || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 12);
          act(api(base, { method: 'PUT', body: { tags: t } }), 'Tags saved').catch(function () {});
        });
      });
      $$('[data-ca-ob]').forEach(function (el) { el.onchange = function () { act(api(base + '/onboarding', { method: 'PUT', body: { key: el.dataset.caOb, done: el.checked } }), el.checked ? 'Done' : 'Marked not done').catch(function () {}); }; });
      var sd = $('#ca-start'); if (sd) sd.onchange = function () { act(api(base + '/onboarding', { method: 'PUT', body: { startDate: sd.value || null } }), 'Start date saved').catch(function () {}); };
      on('ca-link', function () {
        form({ title: 'Send a new application link?', body: 'The applicant gets a new private link by email and the old link stops working. Use this if they lost the link or it was shared with someone else.', confirm: 'Send new link' }).then(function (ok) {
          if (ok) act(post(base + '/status-link'), 'New link sent').catch(function () {});
        });
      });
      on('ca-del', function () {
        reason('Delete this application permanently?', 'Reason (kept in the audit log)', { danger: true, confirm: 'Delete', body: 'This removes the application, its messages, interviews and every file (CV, attachments, offer letter). It cannot be undone.' }).then(function (v) {
          if (!v) return;
          api(base, { method: 'DELETE', body: { reason: v.reason } }).then(function () { toast('Application deleted'); location.hash = '#/career-applications'; }).catch(function (e) { toast(e.message, true); });
        });
      });

      // Composer: message (emailed) or internal note.
      var mode = 'message';
      $$('#ca-mode button').forEach(function (b) {
        b.onclick = function () {
          mode = b.dataset.m; $$('#ca-mode button').forEach(function (x) { x.classList.toggle('on', x === b); });
          $('#ca-subject').style.display = mode === 'note' ? 'none' : ''; $('#ca-file').style.display = mode === 'note' ? 'none' : '';
          $('#ca-send').textContent = mode === 'note' ? 'Add note' : 'Send message';
          $('#ca-compose').body.placeholder = mode === 'note' ? 'Only admins see notes.' : 'They get this by email and on their application page, and can reply there.';
        };
      });
      $('#ca-tpl').onchange = function () {
        var t = CAREER_TEMPLATES[Number(this.value)]; if (!t) return;
        $('#ca-compose').body.value = t[1].replace(/\{role\}/g, a.role_title); this.value = '';
      };
      $('#ca-compose').onsubmit = function (e) {
        e.preventDefault(); var f = this; var text = f.body.value.trim();
        if (!text) { toast('Write something first', true); return; }
        var btn = $('#ca-send'); btn.disabled = true;
        var p;
        if (mode === 'note') p = post(base + '/notes', { body: text });
        else { var fd = new FormData(); fd.append('body', text); if (f.subject.value.trim()) fd.append('subject', f.subject.value.trim()); if (f.file.files[0]) fd.append('file', f.file.files[0], f.file.files[0].name); p = sendForm(base + '/messages', fd); }
        act(p, mode === 'note' ? 'Note added' : 'Message sent').catch(function () { btn.disabled = false; });
      };
    }).catch(fail);
  }

  // ═════════ System & settings ═════════
  PAGES.system = function () {
    shell('system', 'System & settings', 'App switches, health of every outside service, and the admin team.');
    view('<div class="spinner">Checking every service… this takes a few seconds.</div>');
    Promise.all([api('/admin/system'), api('/admin/admins')]).then(function (res) {
      var s = res[0], admins = res[1].admins, st = s.settings;
      var tone = function (h) { return h && h.ok ? 'ok' : 'bad'; };
      var card = function (title, h, body) { return '<div class="card health ' + tone(h) + '"><div class="row between"><h3>' + esc(title) + '</h3><span class="row"><span class="dot ' + tone(h) + '"></span>' + (h && h.ok ? 'OK' : 'Problem') + '</span></div>' + (body || '') + (h && h.detail ? '<div class="faint">' + esc(h.detail) + '</div>' : '') + (h && h.ms != null ? '<div class="faint">checked in ' + h.ms + ' ms</div>' : '') + '</div>'; };
      var bal = function (b) { if (b == null) return ''; if (Array.isArray(b)) return b.map(function (x) { return esc(x.currency) + ' ' + naira(x.balance); }).join(', '); return esc(typeof b === 'object' ? JSON.stringify(b) : b); };
      var missing = (s.migrations || []).filter(function (m) { return !m.applied; });
      var tones = { info: 'info', warning: 'warn', success: 'ok' };
      view('<div class="stack">' + (missing.length ? '<div class="alert warn"><b>Database updates not applied:</b> ' + missing.map(function (m) { return esc(m.name); }).join(', ') + '. Run the matching files from backend/supabase/migrations in the Supabase SQL editor.</div>' : '') +
        '<div class="grid cols-2">' +
        section('Maintenance mode', '<p class="muted" style="margin:0">When on, the app shows the message below and blocks everything except sign-in. Admins keep working here.</p>' +
          '<div class="row">' + (st.maintenanceMode ? badge('ON: app is blocked', 'bad') : badge('Off', 'ok')) + '</div>' +
          '<textarea class="input" id="mm-msg" maxlength="300">' + esc(st.maintenanceMessage) + '</textarea><div class="row" style="justify-content:flex-end"><button class="btn" id="mm-save">Save message</button><button class="btn ' + (st.maintenanceMode ? 'ok' : 'danger') + '" id="mm-toggle">' + (st.maintenanceMode ? 'Turn off maintenance' : 'Turn on maintenance') + '</button></div>') +
        section('Automatic listing approval', '<p class="muted" style="margin:0">New listings are checked by rules and AI within a few minutes. When this is on, listings that pass every check go live without waiting for an admin. Anything doubtful always waits for a person.</p>' +
          '<div class="row">' + (st.listingAutoApprove ? badge('On', 'ok') : badge('Off: every listing waits for an admin', 'grey')) + (s.ai && s.ai.ok ? '' : badge('AI not available', 'bad')) + '</div>' +
          '<div class="row" style="justify-content:flex-end"><button class="btn ' + (st.listingAutoApprove ? '' : 'primary') + '" id="aa-toggle">' + (st.listingAutoApprove ? 'Turn off auto-approval' : 'Turn on auto-approval') + '</button></div>') +
        section('App banner', '<p class="muted" style="margin:0">A message shown at the top of the app (returned by /config as <code>banner</code>).</p>' +
          (st.banner ? '<div class="banner-preview alert ' + (tones[st.banner.tone] || 'info') + '">' + esc(st.banner.message) + (st.banner.until ? ' <span class="faint">until ' + when(st.banner.until) + '</span>' : '') + '</div>' : '<div class="faint">No banner showing.</div>') +
          '<div class="row" style="justify-content:flex-end">' + (st.banner ? '<button class="btn ghost-danger" id="bn-clear">Remove banner</button>' : '') + '<button class="btn primary" id="bn-edit">' + (st.banner ? 'Edit banner' : 'Add banner') + '</button></div>') + '</div>' +
        '<h2 class="section-title">Services</h2><div class="grid cols-3">' +
        card('API server', s.server, kv([['Environment', esc(s.server.env)], ['Node', esc(s.server.node)], ['Up for', esc(Math.round(s.server.uptimeSec / 60)) + ' min'], ['Memory', esc(s.server.memoryMb) + ' MB']])) +
        card('Database (Supabase)', s.database, s.database.latencyMs != null ? '<div class="faint">' + s.database.latencyMs + ' ms</div>' : '') +
        card('SMS (' + esc(s.sms.provider || '') + ')', s.sms, s.sms.balance != null ? kv([['Balance', bal(s.sms.balance)]]) : '') +
        (s.bytid ? card('NIN checks (Bytid)' + (s.ninProvider === 'bytid' ? '' : ': not in use'), s.bytid, kv([['Key mode', esc(s.bytid.mode || '')], ['Wallet', esc(s.bytid.balance || '')], ['', esc(s.bytid.detail || '')]])) : '') +
        card('NIN checks (ninja.ng)' + (s.ninProvider === 'ninja' ? '' : ': not in use'), s.ninja, kv([['Key mode', esc(s.ninja.mode || '')], ['Wallet', esc(s.ninja.balance || '')]])) +
        card('Payments (Paystack)', s.paystack, kv([['Key mode', esc(s.paystack.mode || '')], ['Balance', bal(s.paystack.balance)]])) +
        card('AI (listing review)', s.ai, kv([['Model', esc(s.ai && s.ai.model || '')]])) +
        card('Call relay (TURN)', s.turn, s.turn.relays != null ? '<div class="faint">' + s.turn.relays + ' relay addresses</div>' : '') +
        card('Email (Resend)', s.email) + card('File storage (Bunny)', s.storage) + '</div>' +
        '<h2 class="section-title">Database updates</h2><div class="card">' + table(['Migration', 'Applied'], s.migrations, function (m) { return '<tr><td>' + esc(m.name) + '</td><td>' + (m.applied ? badge('Yes', 'ok') : badge('No', 'bad')) + '</td></tr>'; }) + '</div>' +
        '<h2 class="section-title">Admin team</h2><div class="card">' + table(['Name', 'Email', 'Since'], admins, function (a) { return '<tr class="click" data-go="#/users/' + esc(a.id) + '"><td><div class="row">' + avatar(a) + name(a) + (a.id === me.id ? ' ' + badge('you', 'grey') : '') + '</div></td><td>' + esc(a.email || '') + '</td><td class="num">' + day(a.created_at) + '</td></tr>'; }) +
        '<p class="faint">To add an admin, open their account in Users → Actions → Change role → Admin.</p></div></div>');
      bindGo();
      var put = function (body, msg) { return act(api('/admin/settings', { method: 'PUT', body: body }), msg).then(function () { return refreshCounts(); }).then(route).catch(function () {}); };
      on('mm-save', function () { put({ maintenanceMessage: $('#mm-msg').value.trim() }, 'Message saved'); });
      on('mm-toggle', function () {
        if (st.maintenanceMode) return put({ maintenanceMode: false }, 'Maintenance mode off');
        form({ title: 'Turn on maintenance mode?', body: 'Everyone except admins is blocked from the app until you turn it off.', confirm: 'Turn on', danger: true }).then(function (v) { if (v) put({ maintenanceMode: true, maintenanceMessage: $('#mm-msg') ? $('#mm-msg').value.trim() : undefined }, 'Maintenance mode on'); });
      });
      on('aa-toggle', function () { put({ listingAutoApprove: !st.listingAutoApprove }, st.listingAutoApprove ? 'Auto-approval off' : 'Auto-approval on'); });
      on('bn-clear', function () { put({ banner: null }, 'Banner removed'); });
      on('bn-edit', function () {
        var b = st.banner || {};
        form({ title: 'App banner', fields: [{ name: 'message', label: 'Message', type: 'textarea', value: b.message, required: true, min: 3 }, { name: 'tone', label: 'Style', type: 'select', value: b.tone || 'info', options: [['info', 'Information'], ['warning', 'Warning'], ['success', 'Good news']] },
          { name: 'until', label: 'Hide automatically after (optional)', type: 'date', value: b.until ? String(b.until).slice(0, 10) : '' }], confirm: 'Show banner' })
          .then(function (v) { if (v) put({ banner: { message: v.message, tone: v.tone, until: v.until ? new Date(v.until + 'T23:59:59').toISOString() : null } }, 'Banner updated'); });
      });
    }).catch(fail);
  };

  // ═════════ Monitoring ═════════
  // Request volume, errors, latency, business events, scheduled jobs and alerts (src/lib/monitor.ts). Full admins.
  var EVENT_LABEL = { payment_settlement_failed: 'Payment settlement failed', payment_mismatch: 'Payment amount mismatch', payment_late_credited: 'Late payment credited to wallet',
    payment_requery_settled: 'Payment settled by re-check (webhook missed)', webhook_bad_signature: 'Webhook with bad signature', sms_failed: 'SMS failed on every provider',
    sms_fallback_used: 'SMS sent by backup provider', job_failed: 'Scheduled job step failed', unhandled_error: 'Unhandled server error' };
  PAGES.monitoring = function () {
    shell('monitoring', 'Monitoring', 'Traffic, errors, speed, money events, scheduled jobs and alerts for the last hour on this server.');
    view('<div class="spinner">Loading…</div>');
    api('/admin/monitoring').then(function (m) {
      var ms = function (v) { return v == null ? '–' : esc(v) + ' ms'; };
      var sum = function (t, x) { return section(t, kv([['Requests', esc(x.requests)], ['Server errors (5xx)', esc(x.serverErrors) + ' (' + esc(x.errorRatePct) + '%)'], ['Client errors (4xx)', esc(x.clientErrors)],
        ['Rejected sign-ins (401)', esc(x.unauthorized)], ['Refused (403)', esc(x.forbidden)], ['Rate-limited (429)', esc(x.rateLimited)], ['Median', ms(x.p50Ms)], ['95th percentile', ms(x.p95Ms)], ['99th percentile', ms(x.p99Ms)]])); };
      var ev = Object.keys(m.last60m.events || {});
      var routeRows = function (rows) { return table(['Route', 'Requests', 'Errors', 'Average', 'Slowest'], rows, function (r) { return '<tr><td><code>' + esc(r.route) + '</code></td><td class="num">' + esc(r.requests) + '</td><td class="num">' + (r.errors ? badge(r.errors, 'bad') : '0') + '</td><td class="num">' + ms(r.avgMs) + '</td><td class="num">' + ms(r.maxMs) + '</td></tr>'; }); };
      var al = m.alerting;
      view('<div class="stack">' +
        (!al.emails && !al.webhook ? '<div class="alert warn"><b>Alerts only go to the server logs.</b> Set <code>ALERT_EMAILS</code> (comma-separated) and/or <code>ALERT_WEBHOOK_URL</code> (Slack or Discord) on Render to be told when something breaks.</div>' : '') +
        '<div class="grid cols-3">' + sum('Last 5 minutes', m.last5m) + sum('Last hour', m.last60m) +
        section('This server', kv([['Up since', when(m.instance.startedAt)], ['Memory', esc(m.instance.memoryMb) + ' MB (heap ' + esc(m.instance.heapMb) + ' MB)'], ['Event loop delay (p99)', ms(m.instance.eventLoopP99Ms)], ['Node', esc(m.instance.node)],
          ['Alerts go to', [al.emails ? al.emails + ' email address(es)' : '', al.webhook ? 'webhook' : '', 'logs'].filter(Boolean).join(', ')], ['Repeat alerts', 'at most every ' + esc(al.cooldownMin) + ' min']]) +
          '<div class="row" style="justify-content:flex-end"><button class="btn" id="mon-test">Send test alert</button><button class="btn" id="mon-refresh">Refresh</button></div>') + '</div>' +
        '<h2 class="section-title">Alerts</h2><div class="card">' + (m.alerts.length ? table(['When', 'Severity', 'Alert', 'Sent to'], m.alerts, function (a) { return '<tr><td class="num">' + when(a.at) + '</td><td>' + badge(a.severity, a.severity === 'critical' ? 'bad' : 'warn') + '</td><td>' + esc(a.message) + '</td><td>' + esc(a.delivered.join(', ')) + '</td></tr>'; }) : '<div class="faint">No alerts since this server started.</div>') + '</div>' +
        '<h2 class="section-title">Money and messaging events (last hour)</h2><div class="card">' + (ev.length ? table(['Event', 'Count'], ev, function (k) { return '<tr><td>' + esc(EVENT_LABEL[k] || k) + '</td><td class="num">' + esc(m.last60m.events[k]) + '</td></tr>'; }) : '<div class="faint">Nothing to report.</div>') + '</div>' +
        '<h2 class="section-title">Failing routes</h2><div class="card">' + (m.failing.length ? routeRows(m.failing) : '<div class="faint">No server errors in the last hour.</div>') + '</div>' +
        '<h2 class="section-title">Slowest routes</h2><div class="card">' + routeRows(m.slowest) + '</div>' +
        '<h2 class="section-title">Busiest routes</h2><div class="card">' + routeRows(m.busiest) + '</div>' +
        '<h2 class="section-title">Scheduled jobs</h2><div class="card">' + table(['Job', 'Runs', 'Failures', 'Last run', 'Took', 'Last error'], m.jobs, function (j) { return '<tr><td><code>' + esc(j.name) + '</code>' + (j.running ? ' ' + badge('running', 'grey') : '') + '</td><td class="num">' + esc(j.runs) + '</td><td class="num">' + (j.failures ? badge(j.failures, 'bad') : '0') + '</td><td class="num">' + (j.lastFinishedAt ? when(j.lastFinishedAt) : '–') + '</td><td class="num">' + ms(j.lastMs) + '</td><td>' + esc(j.lastError || '') + '</td></tr>'; }) +
        '<p class="faint">Numbers are kept in memory for the last hour and reset when the server restarts or sleeps.</p></div></div>');
      on('mon-refresh', function () { route(); });
      on('mon-test', function () { act(api('/admin/monitoring/test-alert', { method: 'POST' }), 'Test alert sent').then(route).catch(function () {}); });
    }).catch(fail);
  };

  // ═════════ Control centre ═════════
  // Switch parts of the app and website on, paused or off; app update rules; website settings (src/routes/admin/controls.ts).
  var STATE_LABEL = { on: 'On', paused: 'Paused', off: 'Off' };
  var STATE_TONE = { on: 'ok', paused: 'warn', off: 'bad' };
  var PAGE_LABEL = { '/home': 'Old homepage (/home)', '/about': 'About', '/agents': 'Agents', '/managers': 'Property managers', '/artisans': 'Artisans', '/services': 'Services', '/stays': 'Short stays',
    '/co-tenancy': 'Co-Tenancy', '/rentkeepa': 'RentKeepa', '/developments': 'Developments', '/map': 'Map search', '/compare': 'Compare', '/tools': 'Calculators & tools', '/gallery': 'Gallery',
    '/partners': 'Partners', '/careers': 'Careers', '/faq': 'FAQ', '/app-demo': 'App demo video', '/mobile-app': 'Mobile app page', '/waitlist': 'Waitlist page' };
  PAGES.controls = function (p) {
    var tab = p.q.tab || 'features';
    shell('controls', 'Control centre', 'Switch any part of the app and website on or off, control app updates, and manage the website.');
    api('/admin/controls').then(function (c) {
      var notOn = c.features.filter(function (f) { return f.state !== 'on'; });
      var head = tabs([['features', 'Features', notOn.length ? notOn.length + ' not on' : ''], ['app', 'App updates'], ['website', 'Website'], ['pricing', 'ID check pricing']], tab, function (t) { return '/controls?tab=' + t; });
      if (tab === 'pricing') return controlsPricing(head);
      if (tab === 'app') return controlsApp(c, head);
      if (tab === 'website') return controlsWebsite(c, head);
      controlsFeatures(c, head, notOn);
    }).catch(fail);
  };
  function controlsFeatures(c, head, notOn) {
    var groups = [];
    c.features.forEach(function (f) { if (groups.indexOf(f.group) < 0) groups.push(f.group); });
    var row = function (f) {
      var states = f.killSwitch ? ['on', 'off'] : ['on', 'paused', 'off'];
      return '<div class="ctl-row"><div class="ctl-txt"><div class="row"><b>' + esc(f.label) + '</b>' + badge(STATE_LABEL[f.state], STATE_TONE[f.state]) + '</div>' +
        '<div class="faint">' + esc(f.about) + (f.sitePages.length ? ' Website page' + (f.sitePages.length > 1 ? 's' : '') + ' ' + f.sitePages.map(esc).join(', ') + ' hide while off.' : '') + '</div>' +
        (f.state !== 'on' ? '<div class="ctl-msg">' + (f.message ? '“' + esc(f.message) + '”' : 'Standard message') + (f.changedAt ? ' <span class="faint">· since ' + when(f.changedAt) + '</span>' : '') + ' <a href="#" data-msg="' + esc(f.key) + '">Edit message</a></div>' : '') +
        '</div><div class="seg" role="group" aria-label="' + esc(f.label) + '">' + states.map(function (s) {
          return '<button class="' + (f.state === s ? 'on ' + s : '') + '" data-set="' + esc(f.key + ':' + s) + '"' + (f.state === s ? ' aria-pressed="true"' : '') + '>' + STATE_LABEL[s] + '</button>';
        }).join('') + '</div></div>';
    };
    view(head + '<div class="stack">' +
      (c.maintenance ? '<div class="alert bad"><b>Maintenance mode is on</b>: the whole app is blocked regardless of these switches. <a href="#/system">System & settings</a></div>' : '') +
      (notOn.length ? '<div class="alert warn"><b>' + notOn.length + ' not fully on:</b> ' + notOn.map(function (f) { return esc(f.label) + ' (' + STATE_LABEL[f.state].toLowerCase() + ')'; }).join(', ') + '</div>'
        : '<div class="alert ok">Everything is on.</div>') +
      '<p class="muted" style="margin:0"><b>Paused</b>: people can still open what they already have, but can’t start anything new. <b>Off</b>: the area is closed in the app, on the website and in the API. Changes reach the app and website within about a minute, and every change is in the audit log.</p>' +
      groups.map(function (g) { return section(g, '<div class="ctl-list">' + c.features.filter(function (f) { return f.group === g; }).map(row).join('') + '</div>'); }).join('') + '</div>');
    var byKey = {}; c.features.forEach(function (f) { byKey[f.key] = f; });
    var put = function (body, msg) { return act(api('/admin/controls/features', { method: 'PUT', body: body }), msg).catch(function () {}); };
    bind('[data-set]', function (v) {
      var k = v.split(':')[0], st = v.split(':')[1], f = byKey[k];
      if (f.state === st) return;
      if (st === 'on') return put({ key: k, state: 'on' }, f.label + ' is on');
      form({ title: (st === 'off' ? 'Switch off ' : 'Pause ') + f.label + '?', danger: st === 'off',
        body: st === 'off' ? 'People will not be able to use ' + f.label + ' in the app, on the website or through the API until you switch it back on.' : 'People can still see what they already have, but cannot start anything new.',
        fields: [{ name: 'message', label: 'Message people see (optional)', type: 'textarea', value: f.message || '', placeholder: 'e.g. ' + f.label + ' is down for an upgrade and will be back by 6pm.' }],
        confirm: st === 'off' ? 'Switch off' : 'Pause' })
        .then(function (x) { if (x) put({ key: k, state: st, message: x.message || null }, f.label + ' ' + (st === 'off' ? 'switched off' : 'paused')); });
    });
    bind('[data-msg]', function (k) {
      var f = byKey[k];
      form({ title: 'Message for ' + f.label, fields: [{ name: 'message', label: 'Message people see', type: 'textarea', value: f.message || '', hint: 'Leave empty to use the standard message.' }], confirm: 'Save' })
        .then(function (x) { if (x) put({ key: k, state: f.state, message: x.message || null }, 'Message saved'); });
    });
  }
  // What users pay for an identity check = ninja.ng's price + RentCreeb's fee. Users only see the total.
  function controlsPricing(head) {
    api('/admin/controls/verification-pricing').then(function (p) {
      var n = function (k) { return k == null ? '<span class="faint">not offered</span>' : esc(naira(k)); };
      view(head + '<div class="stack">' +
        '<div class="alert info">Users pay <b>' + esc(p.provider || 'the provider') + '\u2019s price + RentCreeb\u2019s fee</b> and only see the total. The whole payment goes to RentCreeb\u2019s Paystack balance; ' + esc(p.provider || 'the provider') + ' takes its price from its own wallet, so keep that wallet topped up. ' +
          (p.automatic ? 'The NIN price follows Bytid\u2019s price list automatically (liveness + NIN face match). Saving a NIN price here fixes it instead.' : 'When the provider changes a price, update it here.') + '</div>' +
        section('Prices', table(['Check', esc(p.provider || 'Provider') + ' price', 'RentCreeb fee', 'User pays', ''], p.checks, function (c) {
          return '<tr>' + [esc(c.label), n(c.providerKobo), esc(naira(p.markupKobo)), c.totalKobo == null ? '<span class="faint">—</span>' : '<b>' + esc(naira(c.totalKobo)) + '</b>', c.live ? badge('In use', 'ok') : badge('Not built yet', 'grey')].map(function (x) { return '<td>' + x + '</td>'; }).join('') + '</tr>';
        }) + '<div class="row" style="justify-content:flex-end"><button class="btn primary" id="vp-edit">Edit prices</button></div>') +
        '<p class="faint" style="margin:0">A check someone already paid for keeps its price. Each NIN check records how its payment split (provider / RentCreeb) on the ID verification page.</p></div>');
      on('vp-edit', function () {
        var kobo = function (k) { return k == null ? '' : String(k / 100); };
        form({ title: 'ID check pricing', body: 'Amounts in naira. Leave a provider price empty to stop offering that check.', fields: [
          { name: 'markup', label: 'RentCreeb fee on every check (₦)', type: 'number', value: kobo(p.markupKobo), required: true }].concat(p.checks.map(function (c) {
            return { name: 'cost_' + c.kind, label: (p.provider || 'Provider') + ' price: ' + c.label + ' (₦)', type: 'number', value: kobo(c.providerKobo) };
          })), confirm: 'Save prices' }).then(function (v) {
          if (!v) return;
          var costs = {}; p.checks.forEach(function (c) { var x = v['cost_' + c.kind]; costs[c.kind] = x === '' || x == null ? null : Number(x); });
          act(api('/admin/controls/verification-pricing', { method: 'PUT', body: { markup: Number(v.markup), costs: costs } }), 'Prices saved').then(function () { controlsPricing(head); }).catch(function () {});
        });
      });
    }).catch(fail);
  }
  function controlsApp(c, head) {
    var a = c.app || {};
    view(head + '<div class="grid cols-2">' +
      section('Updates', '<p class="muted" style="margin:0">The app checks these every time it opens. Older versions than the <b>minimum</b> get a full-screen “Update required” and cannot be used until they update. Versions older than the <b>latest</b> get a gentle reminder they can dismiss.</p>' +
        kv([['Minimum version', a.minVersion ? esc(a.minVersion) : '<span class="faint">none: every version may be used</span>'], ['Latest version', a.latestVersion ? esc(a.latestVersion) : '<span class="faint">not set</span>'], ['Message', a.updateMessage ? esc(a.updateMessage) : '<span class="faint">standard message</span>']]) +
        '<div class="row" style="justify-content:flex-end">' + (a.minVersion ? '<button class="btn ghost-danger" id="ap-clearmin">Remove minimum</button>' : '') + '<button class="btn primary" id="ap-edit">Edit update rules</button></div>') +
      section('Store links', '<p class="muted" style="margin:0">Used by the app’s update buttons and by every “App Store / Google Play” button on the website. While empty, the website buttons say “Coming soon” and open the waitlist.</p>' +
        kv([['App Store', a.iosUrl ? '<a href="' + esc(a.iosUrl) + '" target="_blank" rel="noopener">' + esc(a.iosUrl) + '</a>' : '<span class="faint">not set</span>'], ['Google Play', a.androidUrl ? '<a href="' + esc(a.androidUrl) + '" target="_blank" rel="noopener">' + esc(a.androidUrl) + '</a>' : '<span class="faint">not set</span>']]) +
        '<div class="row" style="justify-content:flex-end"><button class="btn primary" id="ap-stores">Edit store links</button></div>') + '</div>');
    var put = function (body, msg) { return act(api('/admin/controls/app', { method: 'PUT', body: body }), msg).catch(function () {}); };
    on('ap-clearmin', function () { put({ minVersion: null }, 'Minimum version removed'); });
    on('ap-edit', function () {
      form({ title: 'App update rules', fields: [
        { name: 'minVersion', label: 'Minimum version (blocks older apps)', value: a.minVersion || '', placeholder: '1.0.0', hint: 'Leave empty to allow every version. Be careful: people on older versions cannot use the app until they update.' },
        { name: 'latestVersion', label: 'Latest version (reminds older apps)', value: a.latestVersion || '', placeholder: '1.2.0' },
        { name: 'updateMessage', label: 'Message (optional)', type: 'textarea', value: a.updateMessage || '', placeholder: 'This version adds…' }], confirm: 'Save' })
        .then(function (v) {
          if (!v) return;
          var body = { minVersion: v.minVersion || null, latestVersion: v.latestVersion || null, updateMessage: v.updateMessage || null };
          if (body.minVersion && body.minVersion !== a.minVersion) {
            return form({ title: 'Require version ' + body.minVersion + '?', body: 'Anyone on an older app is locked out until they update from the store. Make sure ' + body.minVersion + ' is live in both stores first.', confirm: 'Require it', danger: true })
              .then(function (ok) { if (ok) put(body, 'Update rules saved'); });
          }
          put(body, 'Update rules saved');
        });
    });
    on('ap-stores', function () {
      form({ title: 'Store links', fields: [{ name: 'iosUrl', label: 'App Store link', value: a.iosUrl || '', placeholder: 'https://apps.apple.com/…' }, { name: 'androidUrl', label: 'Google Play link', value: a.androidUrl || '', placeholder: 'https://play.google.com/store/apps/details?id=…' }], confirm: 'Save' })
        .then(function (v) { if (v) put({ iosUrl: v.iosUrl || '', androidUrl: v.androidUrl || '' }, 'Store links saved'); });
    });
  }
  function controlsWebsite(c, head) {
    var w = c.website || {}, an = w.announcement, ct = w.contact || {}, so = w.socials || {};
    var tones = { info: 'info', warning: 'warn', success: 'ok' };
    var autoHidden = c.hiddenNow.filter(function (pg) { return (w.hiddenPages || []).indexOf(pg) < 0; });
    var SOC = [['instagram', 'Instagram'], ['x', 'X (Twitter)'], ['facebook', 'Facebook'], ['linkedin', 'LinkedIn'], ['tiktok', 'TikTok'], ['youtube', 'YouTube']];
    view(head + '<div class="grid cols-2">' +
      section('Announcement bar', '<p class="muted" style="margin:0">A strip across the top of every website page. (The app has its own banner in System & settings.)</p>' +
        (an ? '<div class="alert ' + (tones[an.tone] || 'info') + '">' + esc(an.message) + (an.linkUrl ? ' <u>' + esc(an.linkLabel || 'Learn more') + '</u>' : '') + (an.until ? ' <span class="faint">until ' + when(an.until) + '</span>' : '') + '</div>' : '<div class="faint">Nothing showing.</div>') +
        '<div class="row" style="justify-content:flex-end">' + (an ? '<button class="btn ghost-danger" id="ws-anclear">Remove</button>' : '') + '<button class="btn primary" id="ws-an">' + (an ? 'Edit' : 'Add announcement') + '</button></div>') +
      section('Waitlist popup', '<p class="muted" style="margin:0">The “Join the waitlist” popup that opens for first-time visitors.</p><div class="row">' + (w.waitlistPopup !== false ? badge('Showing', 'ok') : badge('Off', 'grey')) + '</div>' +
        '<div class="row" style="justify-content:flex-end"><button class="btn" id="ws-wl">' + (w.waitlistPopup !== false ? 'Turn off popup' : 'Turn on popup') + '</button></div>') +
      section('Pages', '<p class="muted" style="margin:0">Hidden pages send visitors to the homepage and disappear from the menus.</p>' +
        '<div>' + ((w.hiddenPages || []).length ? (w.hiddenPages || []).map(function (pg) { return badge(PAGE_LABEL[pg] || pg, 'bad'); }).join(' ') : '<span class="faint">No pages hidden by hand.</span>') + '</div>' +
        (autoHidden.length ? '<div class="faint">Also hidden because their feature is off: ' + autoHidden.map(function (pg) { return esc(PAGE_LABEL[pg] || pg); }).join(', ') + '</div>' : '') +
        '<div class="row" style="justify-content:flex-end"><button class="btn primary" id="ws-pages">Choose pages</button></div>') +
      section('Contact details', '<p class="muted" style="margin:0">Shown in the website footer and on the contact page.</p>' +
        kv([['Email', ct.email ? esc(ct.email) : '<span class="faint">site default</span>'], ['Phone', ct.phone ? esc(ct.phone) : '<span class="faint">site default</span>'], ['Address', ct.address ? esc(ct.address) : '<span class="faint">site default</span>']]) +
        '<div class="row" style="justify-content:flex-end"><button class="btn primary" id="ws-contact">Edit</button></div>') +
      section('Social links', kv(SOC.map(function (s) { return [s[1], so[s[0]] ? '<a href="' + esc(so[s[0]]) + '" target="_blank" rel="noopener">' + esc(so[s[0]]) + '</a>' : '<span class="faint">site default</span>']; })) +
        '<div class="row" style="justify-content:flex-end"><button class="btn primary" id="ws-social">Edit</button></div>') +
      section('Store buttons', '<p class="muted" style="margin:0">The website’s App Store and Google Play buttons use the store links in <a href="#/controls?tab=app">App updates</a>.</p>') + '</div>');
    var put = function (body, msg) { return act(api('/admin/controls/website', { method: 'PUT', body: body }), msg).catch(function () {}); };
    on('ws-anclear', function () { put({ announcement: null }, 'Announcement removed'); });
    on('ws-an', function () {
      var b = an || {};
      form({ title: 'Website announcement', fields: [{ name: 'message', label: 'Message', type: 'textarea', value: b.message, required: true, min: 3 },
        { name: 'tone', label: 'Style', type: 'select', value: b.tone || 'info', options: [['info', 'Information'], ['warning', 'Warning'], ['success', 'Good news']] },
        { name: 'linkUrl', label: 'Link (optional)', value: b.linkUrl || '', placeholder: '/rentkeepa or https://…' }, { name: 'linkLabel', label: 'Link text (optional)', value: b.linkLabel || '', placeholder: 'Learn more' },
        { name: 'until', label: 'Hide automatically after (optional)', type: 'date', value: b.until ? String(b.until).slice(0, 10) : '' }], confirm: 'Show announcement' })
        .then(function (v) { if (v) put({ announcement: { message: v.message, tone: v.tone, linkUrl: v.linkUrl || null, linkLabel: v.linkLabel || null, until: v.until ? new Date(v.until + 'T23:59:59').toISOString() : null } }, 'Announcement updated'); });
    });
    on('ws-wl', function () { put({ waitlistPopup: w.waitlistPopup === false }, w.waitlistPopup === false ? 'Popup on' : 'Popup off'); });
    on('ws-pages', function () {
      form({ title: 'Hide website pages', fields: [{ name: 'pages', label: 'Hidden pages', type: 'checks', value: w.hiddenPages || [], options: c.hideablePages.map(function (pg) { return [pg, PAGE_LABEL[pg] || pg]; }) }], confirm: 'Save' })
        .then(function (v) { if (v) put({ hiddenPages: v.pages || [] }, 'Pages saved'); });
    });
    on('ws-contact', function () {
      form({ title: 'Contact details', body: 'Leave a field empty to use the website’s built-in value.', fields: [{ name: 'email', label: 'Email', type: 'email', value: ct.email || '' }, { name: 'phone', label: 'Phone', value: ct.phone || '' }, { name: 'address', label: 'Address', type: 'textarea', value: ct.address || '' }], confirm: 'Save' })
        .then(function (v) { if (v) put({ contact: { email: v.email || '', phone: v.phone || null, address: v.address || null } }, 'Contact details saved'); });
    });
    on('ws-social', function () {
      form({ title: 'Social links', body: 'Full links, e.g. https://instagram.com/rentcreeb. Leave empty to use the website default.', fields: SOC.map(function (s) { return { name: s[0], label: s[1], value: so[s[0]] || '', placeholder: 'https://' }; }), confirm: 'Save' })
        .then(function (v) { if (!v) return; var out = {}; SOC.forEach(function (s) { out[s[0]] = v[s[0]] || ''; }); put({ socials: out }, 'Social links saved'); });
    });
  }

  // ═════════ Audit log ═════════
  // ═════════ Files & images ═════════
  // Upload images and files to the CDN and copy their public links (emails, website, announcements).
  function fmtBytes(n) { n = Number(n || 0); return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
  function copyText(text, okMsg) {
    var done = function () { toast(okMsg || 'Copied'); };
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).then(done, function () { fallback(); });
    fallback();
    function fallback() { var t = document.createElement('textarea'); t.value = text; t.style.position = 'fixed'; t.style.opacity = '0'; document.body.appendChild(t); t.select(); try { document.execCommand('copy'); done(); } catch (e) { toast('Copy failed: select the link and copy it', true); } t.remove(); }
  }
  /** Multipart upload with the admin token (api() only sends JSON). Retries once after refreshing an expired session. */
  function uploadFiles(files, onProgress, retried) {
    return new Promise(function (resolve, reject) {
      var fd = new FormData(); Array.prototype.forEach.call(files, function (f) { fd.append('files', f, f.name); });
      var x = new XMLHttpRequest(); x.open('POST', API + '/admin/media');
      if (session && session.access_token) x.setRequestHeader('Authorization', 'Bearer ' + session.access_token);
      x.upload.onprogress = function (e) { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
      x.onload = function () {
        var j = {}; try { j = JSON.parse(x.responseText || '{}'); } catch (e) {}
        if (x.status === 401 && !retried && session && session.refresh_token) return refreshSession().then(function () { return uploadFiles(files, onProgress, true); }).then(resolve, reject);
        if (x.status >= 200 && x.status < 300) resolve(j); else reject(new Error((j.error && j.error.message) || ('Upload failed (' + x.status + ')')));
      };
      x.onerror = function () { reject(new Error('Upload failed: check your connection')); };
      x.send(fd);
    });
  }
  var FILE_ICON = { pdf: 'PDF', doc: 'DOC', docx: 'DOC', xls: 'XLS', xlsx: 'XLS', csv: 'CSV', ppt: 'PPT', pptx: 'PPT', txt: 'TXT', zip: 'ZIP', mp3: 'MP3', wav: 'WAV' };

  PAGES.media = function (r) {
    var filter = r.q.q || '', kind = r.q.kind || '';
    shell('media', 'Files & images', 'Upload images and files, then copy their link to use in emails, the website or announcements.');
    var render = function (j) {
      var all = j.files || [];
      var shown = all.filter(function (f) { return (!kind || (kind === 'file' ? f.kind !== 'image' : f.kind === kind)) && (!filter || f.name.toLowerCase().indexOf(filter.toLowerCase()) >= 0); });
      var nImg = all.filter(function (f) { return f.kind === 'image'; }).length;
      view('<label class="dropzone card" id="drop" tabindex="0"><input type="file" id="media-input" multiple hidden accept="' + esc((j.accepted || []).map(function (e) { return '.' + e; }).join(',')) + '">' +
          '<div class="drop-ico">' + icon('upload', '') + '</div><b>Drop images or files here, or click to choose</b>' +
          '<span class="faint">Up to 10 at a time, ' + fmtBytes(j.maxBytes) + ' each · ' + esc((j.accepted || []).join(', ')) + '</span>' +
          '<div class="progress" id="up-prog" hidden><div></div></div></label>' +
        '<div id="just-up"></div>' +
        '<div class="row between" style="margin:18px 0 10px"><div class="row">' + tabs([['', 'All', String(all.length)], ['image', 'Images', String(nImg)], ['file', 'Other files', String(all.length - nImg)]], kind, function (t) { return '/media' + qs({ q: filter, kind: t }); }) + '</div>' +
          '<form class="row" id="mf"><input class="input" name="q" placeholder="Search by file name" value="' + esc(filter) + '"><button class="btn">Search</button></form></div>' +
        '<div class="faint" style="margin-bottom:10px">' + num(all.length) + ' files · ' + fmtBytes(j.totalBytes) + ' in total. Links are public: anyone with a link can open the file.</div>' +
        (shown.length ? '<div class="media-grid">' + shown.map(function (f, i) {
          var thumb = f.kind === 'image' ? '<img loading="lazy" alt="" src="' + safeUrl(f.url) + '">' : f.kind === 'video' ? '<video preload="metadata" muted src="' + safeUrl(f.url) + '"></video>' : '<span class="file-ext">' + esc(FILE_ICON[f.ext] || String(f.ext || 'FILE').toUpperCase()) + '</span>';
          return '<div class="media-card card"><a class="media-thumb" href="' + safeUrl(f.url) + '" target="_blank" rel="noopener" title="Open">' + thumb + '</a>' +
            '<div class="media-body"><div class="media-name" title="' + esc(f.name) + '">' + esc(f.name) + '</div><div class="faint">' + fmtBytes(f.size) + ' · ' + esc(ago(f.createdAt)) + '</div>' +
            '<div class="url-row"><input class="input sm" readonly value="' + esc(f.url) + '" aria-label="Link"><button class="btn sm primary" data-copy="' + i + '">Copy link</button></div>' +
            '<div class="row media-acts">' + (f.kind === 'image' ? '<button class="btn sm" data-copyimg="' + i + '">Copy &lt;img&gt;</button>' : '') +
              '<a class="btn sm" href="' + safeUrl(f.url) + '" target="_blank" rel="noopener">Open</a><button class="btn sm ghost-danger" data-del="' + i + '">Delete</button></div></div></div>';
        }).join('') + '</div>' : '<div class="card empty">' + (all.length ? 'No files match.' : 'No uploads yet. Drop your first image above.') + '</div>'));

      $$('.url-row input').forEach(function (inp) { inp.onclick = function () { inp.select(); }; });
      bind('[data-copy]', function (i) { copyText(shown[i].url, 'Link copied'); });
      bind('[data-copyimg]', function (i) { var f = shown[i]; copyText('<img src="' + f.url + '" alt="' + f.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').replace(/"/g, '') + '" style="max-width:100%;height:auto;border-radius:10px">', 'Image HTML copied'); });
      bind('[data-del]', function (i) {
        var f = shown[i];
        form({ title: 'Delete ' + f.name + '?', body: 'The link stops working everywhere it is used (emails already sent, the website…). This cannot be undone.', confirm: 'Delete file', danger: true }).then(function (v) {
          if (!v) return;
          api('/admin/media?path=' + encodeURIComponent(f.path), { method: 'DELETE' }).then(function () { toast('File deleted'); load(); }).catch(function (e) { toast(e.message, true); });
        });
      });
      $('#mf').onsubmit = function (e) { e.preventDefault(); location.hash = '#/media' + qs({ q: e.target.q.value.trim(), kind: kind }); };

      var input = $('#media-input'), drop = $('#drop'), prog = $('#up-prog');
      var send = function (files) {
        if (!files || !files.length) return;
        if (files.length > 10) { toast('Up to 10 files at a time', true); return; }
        var big = Array.prototype.filter.call(files, function (f) { return f.size > j.maxBytes; });
        if (big.length) { toast(big[0].name + ' is larger than ' + fmtBytes(j.maxBytes), true); return; }
        prog.hidden = false; prog.firstChild.style.width = '0%'; drop.classList.add('busy');
        uploadFiles(files, function (p) { prog.firstChild.style.width = Math.round(p * 100) + '%'; }).then(function (res) {
          toast(res.files.length === 1 ? 'Uploaded' : res.files.length + ' files uploaded');
          return load().then(function () {
            $('#just-up').innerHTML = '<div class="alert ok just-up"><b>Uploaded.</b> ' + res.files.map(function (f, k) { return '<div class="url-row"><span class="grow">' + esc(f.name) + '</span><input class="input sm" readonly value="' + esc(f.url) + '"><button class="btn sm primary" data-newcopy="' + k + '">Copy link</button></div>'; }).join('') + '</div>';
            bind('[data-newcopy]', function (k) { copyText(res.files[k].url, 'Link copied'); });
          });
        }).catch(function (e) { toast(e.message, true); }).then(function () { prog.hidden = true; drop.classList.remove('busy'); });
      };
      input.onchange = function () { send(input.files); input.value = ''; };
      drop.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } };
      ['dragenter', 'dragover'].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add('over'); }); });
      ['dragleave', 'drop'].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.remove('over'); }); });
      drop.addEventListener('drop', function (e) { send(e.dataTransfer && e.dataTransfer.files); });
    };
    var load = function () { return api('/admin/media').then(render).catch(fail); };
    load();
  };

  PAGES.audit = function (r) {
    var page = Number(r.q.page || 1);
    shell('audit', 'Audit log', 'Every admin action, newest first.');
    var filters = '<form class="row" id="afilter" style="margin-bottom:14px"><select class="input" name="action"><option value="">All actions</option>' +
      ['user', 'verification', 'property', 'artisan', 'report', 'review', 'ticket', 'booking', 'escrow', 'withdrawal', 'wallet', 'subscription', 'plan', 'conversation', 'announcement', 'settings', 'export', 'note'].map(function (x) { return '<option' + (r.q.action === x ? ' selected' : '') + '>' + x + '</option>'; }).join('') +
      '</select><input class="input" name="targetId" placeholder="Target ID" value="' + esc(r.q.targetId || '') + '"><button class="btn primary">Filter</button></form>';
    api('/admin/actions' + qs({ action: r.q.action, targetId: r.q.targetId, page: page, limit: PAGE })).then(function (j) {
      view(filters + '<div class="card">' + actionsTable(j.actions) + '</div>' + pager(page, j.total, r.raw));
      $('#afilter').onsubmit = function (e) { e.preventDefault(); location.hash = '#/audit' + qs({ action: e.target.action.value, targetId: e.target.targetId.value.trim() }); };
    }).catch(function (e) { view('<div class="err">' + esc(e.code === 'FEATURE_UNAVAILABLE' ? 'Run migration 011_admin_audit.sql in Supabase to turn on the audit log.' : e.message) + '</div>'); });
  };

  // ═════════ Mailing ═════════
  // Contacts, lists, templates, campaigns and automations. Rules (consent, suppression) live in services/mailing.ts.
  var ROLE_OPTS = [['tenant', 'Tenants'], ['landlord', 'Landlords'], ['estate_manager', 'Estate managers'], ['agent', 'Agents'], ['artisan', 'Artisans'], ['admin', 'Admins']];
  var MERGE_TAGS = [['{{first_name|there}}', 'First name'], ['{{last_name}}', 'Last name'], ['{{full_name|there}}', 'Full name'], ['{{email}}', 'Email address'], ['{{attributes.city|your area}}', 'Custom field: city'], ['{{app_url}}', 'Link: RentCreeb app/website'], ['{{preferences_url}}', 'Link: email preferences'], ['{{unsubscribe_url}}', 'Link: unsubscribe'], ['{{view_url}}', 'Link: view in browser']];
  var BTN_STYLE = 'display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:9px;font-weight:600';
  var STARTER = 'Hi {{first_name|there}},\n\nWrite your message here. Plain text works: blank lines become paragraphs, **bold** and [links](https://rentcreeb.com) are supported, or switch to HTML any time.\n\nThe RentCreeb team';
  function pct(n) { return (n || 0).toLocaleString('en-NG', { maximumFractionDigits: 1 }) + '%'; }
  function num(n) { return Number(n || 0).toLocaleString('en-NG'); }
  function mailNotReady(st) {
    if (!st) return '';
    var miss = [];
    if (!st.provider) miss.push('<b>RESEND_API_KEY</b> (the email provider key)');
    if (!st.publicUrl) miss.push('<b>API_PUBLIC_URL</b> (this server’s public address, used for unsubscribe links)');
    var warn = miss.length ? '<div class="alert bad" style="margin-bottom:14px">Emails can’t be sent yet. Add ' + miss.join(' and ') + ' to the server environment, then redeploy.</div>' : '';
    if (!miss.length && !st.webhook) warn += '<div class="alert info" style="margin-bottom:14px">Tip: add a Resend webhook pointing to <code>' + esc((st.publicUrl || '') + '/mail/webhooks/resend') + '</code> and set <b>RESEND_WEBHOOK_SECRET</b>, so bounces and spam complaints stop future sends automatically.</div>';
    return warn;
  }
  function mailMissing(e) { return e && (e.code === 'FEATURE_UNAVAILABLE' || /mailing_/.test(e.message || '')); }
  function mailFail(e) { view('<div class="err">' + esc(mailMissing(e) ? 'Run migration 018_support_chat_and_mailing.sql in Supabase to turn on the mailing list.' : e.message) + '</div>'); }

  // ── content + audience editors (shared by campaigns, automations and templates) ──
  /*
   * The body is plain text (Markdown-style: **bold**, *italic*, # headings, - lists, > quotes, [links](https://…))
   * or HTML. The look (colours, font, width, buttons…) lives in a first line `<!--rc:design {…}-->`, edited in the
   * Design panel and applied by the server (services/mailing.ts layout()), so the textarea only shows the words.
   */
  var DESIGN_RE = /^\s*<!--\s*rc:design\s+(\{[\s\S]*?\})\s*-->[ \t]*\r?\n?/;
  function splitDesign(src) {
    src = String(src || ''); var m = DESIGN_RE.exec(src);
    if (!m) return { design: {}, body: src };
    var d = {}; try { d = JSON.parse(m[1]) || {}; } catch (e) { d = {}; }
    return { design: d, body: src.slice(m[0].length) };
  }
  function joinDesign(d, body) {
    var o = {}; Object.keys(d || {}).forEach(function (k) { if (d[k] !== undefined && d[k] !== null && d[k] !== '') o[k] = d[k]; });
    if (!Object.keys(o).length) return body;
    return '<!--rc:design ' + JSON.stringify(o).replace(/--/g, '-\\u002d') + '-->\n' + body;
  }
  var DESIGN_DEFAULT = { accent: '#2563eb', bg: '#f4f6fb', card: '#ffffff', text: '#111a33', font: 'arial', width: 600, radius: 14, button: 'rounded', header: 'logo', align: 'left', footer: '' };
  var DESIGN_PRESETS = [
    ['RentCreeb', {}],
    ['Ocean', { accent: '#0e7490', bg: '#ecfeff' }],
    ['Emerald', { accent: '#047857', bg: '#ecfdf5', button: 'pill' }],
    ['Sunset', { accent: '#ea580c', bg: '#fff7ed', button: 'pill' }],
    ['Royal', { accent: '#6d28d9', bg: '#f5f3ff' }],
    ['Midnight', { accent: '#3b82f6', bg: '#0b1533', header: 'text' }],
    ['Minimal', { accent: '#111827', bg: '#ffffff', radius: 0, button: 'square', font: 'helvetica', header: 'text', width: 560 }],
    ['Festive', { accent: '#b91c1c', bg: '#fef2f2', button: 'pill', align: 'center', font: 'georgia' }],
  ];
  var FONT_OPTS = [['arial', 'Arial'], ['helvetica', 'Helvetica'], ['verdana', 'Verdana'], ['trebuchet', 'Trebuchet'], ['tahoma', 'Tahoma'], ['georgia', 'Georgia (serif)'], ['times', 'Times (serif)'], ['system', 'System (phone font)']];
  var ED = { design: {}, dirty: false, onSave: null, seq: 0, lastHtml: '' };

  /** Plain text → HTML, the same rules as the server's textToHtml (used when a block is added to a plain-text body). */
  function textToHtml(src) {
    var inline = function (s) {
      return esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>').replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2">$2</a>');
    };
    return String(src || '').trim().split(/\n{2,}/).map(function (p) {
      var lines = p.split('\n');
      var all = function (re) { return lines.every(function (l) { return re.test(l); }); };
      if (all(/^\s*[-*•]\s+/)) return '<ul>' + lines.map(function (l) { return '<li>' + inline(l.replace(/^\s*[-*•]\s+/, '')) + '</li>'; }).join('') + '</ul>';
      if (all(/^\s*\d+[.)]\s+/)) return '<ol>' + lines.map(function (l) { return '<li>' + inline(l.replace(/^\s*\d+[.)]\s+/, '')) + '</li>'; }).join('') + '</ol>';
      if (all(/^>\s?/)) return '<blockquote>' + lines.map(function (l) { return inline(l.replace(/^>\s?/, '')); }).join('<br>') + '</blockquote>';
      var m = /^(#{1,3})\s+/.exec(p);
      if (m) return '<h' + m[1].length + '>' + inline(p.slice(m[0].length)).replace(/\n/g, '<br>') + '</h' + m[1].length + '>';
      return '<p>' + inline(p).replace(/\n/g, '<br>') + '</p>';
    }).join('\n');
  }
  function isHtml(s) { return /<[a-z!/][\s\S]*>/i.test(s || ''); }

  var FMT = [['bold', '<b>B</b>', 'Bold (Ctrl+B)'], ['italic', '<i>I</i>', 'Italic (Ctrl+I)'], ['link', 'Link', 'Link (Ctrl+K)'], ['h1', 'H1', 'Big heading'], ['h2', 'H2', 'Sub-heading'],
    ['ul', '• List', 'Bullet list'], ['ol', '1. List', 'Numbered list'], ['quote', '❝ Quote', 'Quote']];
  var INS = [['button', 'Button'], ['image', 'Image'], ['callout', 'Highlight box'], ['columns', 'Two columns'], ['listing', 'Listing card'], ['divider', 'Divider'], ['spacer', 'Space'], ['signature', 'Sign-off']];
  function designPanel() {
    var color = function (k, l) { return '<label class="field"><span>' + l + '</span><input type="color" class="input color" data-dk="' + k + '"></label>'; };
    var sel = function (k, l, opts) { return '<label class="field"><span>' + l + '</span><select class="input" data-dk="' + k + '">' + opts.map(function (o) { return '<option value="' + o[0] + '">' + esc(o[1]) + '</option>'; }).join('') + '</select></label>'; };
    return '<details class="design card-2" id="ed-design"><summary><b>Design</b> <span class="faint">colours, font, width, buttons</span><span class="swatch" id="ed-swatch"></span></summary>' +
      '<div class="presets">' + DESIGN_PRESETS.map(function (p, i) { var d = Object.assign({}, DESIGN_DEFAULT, p[1]); return '<button type="button" class="preset" data-preset="' + i + '" title="' + esc(p[0]) + '"><span style="background:' + d.bg + '"><i style="background:' + d.accent + '"></i></span>' + esc(p[0]) + '</button>'; }).join('') + '</div>' +
      '<div class="grid cols-4 tight">' + color('accent', 'Brand colour') + color('bg', 'Background') + color('card', 'Card') + color('text', 'Text') + '</div>' +
      '<div class="grid cols-4 tight">' + sel('font', 'Font', FONT_OPTS) + sel('button', 'Buttons', [['rounded', 'Rounded'], ['pill', 'Pill'], ['square', 'Square']]) +
        sel('header', 'Header', [['logo', 'Logo'], ['text', 'Text wordmark'], ['none', 'None']]) + sel('align', 'Text alignment', [['left', 'Left'], ['center', 'Centred']]) + '</div>' +
      '<div class="grid cols-2 tight"><label class="field"><span>Width <b data-dv="width"></b></span><input type="range" min="480" max="760" step="10" data-dk="width"></label>' +
        '<label class="field"><span>Card corners <b data-dv="radius"></b></span><input type="range" min="0" max="28" step="1" data-dk="radius"></label></div>' +
      '<label class="field"><span>Extra footer line <span class="faint">(optional, e.g. “You’re getting this because you joined our waitlist.”)</span></span><input class="input" maxlength="300" data-dk="footer"></label>' +
      '<div class="row"><button type="button" class="btn sm" id="ed-dreset">Reset to RentCreeb style</button><span class="faint">Buttons, links and the highlight colour follow the brand colour.</span></div></details>';
  }
  /** opts: { sender: false } hides sender name / reply-to (templates don't store them). */
  function contentEditor(d, opts) {
    opts = opts || {};
    var parts = splitDesign(d.html || STARTER); ED.design = parts.design; ED.dirty = false;
    var tools = '<div class="toolbar-wrap"><div class="row toolbar" role="toolbar" aria-label="Formatting">' + FMT.map(function (x) { return '<button type="button" class="btn sm" data-fmt="' + x[0] + '" title="' + esc(x[2]) + '">' + x[1] + '</button>'; }).join('') +
      '<span class="tsep"></span>' + INS.map(function (x) { return '<button type="button" class="btn sm" data-ins="' + x[0] + '">+ ' + x[1] + '</button>'; }).join('') +
      '<select class="input sm" id="ed-tag" aria-label="Insert personalisation"><option value="">Personalise…</option>' + MERGE_TAGS.map(function (t) { return '<option value="' + esc(t[0]) + '">' + esc(t[1]) + '</option>'; }).join('') + '</select></div></div>';
    return '<div class="grid cols-2 tight"><label class="field"><span>Subject line <span class="faint" id="ed-scount"></span></span><input class="input" id="ed-subject" maxlength="200" value="' + esc(d.subject || '') + '" placeholder="e.g. New homes in Lekki this week, {{first_name|there}}"></label>' +
      '<label class="field"><span>Preview text <span class="faint">(shown after the subject in the inbox)</span></span><input class="input" id="ed-preheader" maxlength="200" value="' + esc(d.preheader || '') + '"></label>' +
      (opts.sender === false ? '' : '<label class="field"><span>Sender name</span><input class="input" id="ed-from" maxlength="80" value="' + esc(d.from_name || '') + '" placeholder="RentCreeb"></label>' +
      '<label class="field"><span>Reply-to email <span class="faint">(optional)</span></span><input class="input" id="ed-reply" type="email" value="' + esc(d.reply_to || '') + '" placeholder="hello@rentcreeb.com"></label>') + '</div>' +
      '<div class="editor"><div class="stack"><div class="row between"><b>Email body</b><span class="faint" id="ed-mode"></span></div>' + tools +
      '<textarea class="input code" id="ed-html" spellcheck="true">' + esc(parts.body) + '</textarea>' + designPanel() + '</div>' +
      '<div class="stack"><div class="row between"><div class="seg" role="group" aria-label="Preview size"><button type="button" class="on" data-dev="desktop">Desktop</button><button type="button" data-dev="mobile">Phone</button></div>' +
      '<div class="row"><span class="faint" id="ed-pstatus"></span><button type="button" class="btn sm" id="ed-full">Full size</button></div></div>' +
      '<div class="preview-box"><iframe id="ed-preview" class="preview" sandbox="" title="Email preview"></iframe></div><div class="faint" id="ed-psubject"></div><div id="ed-checks" class="checks-list"></div></div></div>';
  }
  function readContent() {
    var f = $('#ed-from'), r = $('#ed-reply');
    return { subject: $('#ed-subject').value.trim(), preheader: $('#ed-preheader').value.trim() || null, from_name: f ? f.value.trim() || null : null, reply_to: r ? r.value.trim() || null : null,
      html: joinDesign(ED.design, $('#ed-html').value) };
  }
  /** Replace the editor's content (e.g. from a template). */
  function setEditorContent(t) {
    var parts = splitDesign(t.html || '');
    $('#ed-subject').value = t.subject || ''; $('#ed-preheader').value = t.preheader || ''; $('#ed-html').value = parts.body; ED.design = parts.design;
    if (parts.design.kind && $('#c-kind')) $('#c-kind').value = parts.design.kind;
    if (parts.design.kind && $('#au-kind')) $('#au-kind').value = parts.design.kind;
    ED.dirty = true; paintDesign(); if (ED.refresh) ED.refresh();
  }
  function paintDesign() {
    var d = Object.assign({}, DESIGN_DEFAULT, ED.design);
    $$('[data-dk]').forEach(function (el) { el.value = d[el.dataset.dk] == null ? '' : d[el.dataset.dk]; });
    $$('[data-dv]').forEach(function (el) { el.textContent = d[el.dataset.dv] + 'px'; });
    var sw = $('#ed-swatch'); if (sw) sw.innerHTML = '<i style="background:' + esc(d.bg) + '"></i><i style="background:' + esc(d.accent) + '"></i>';
  }

  /** Quality checks shown under the preview. Returns [[level, text]] (bad | warn | tip). */
  var KNOWN_TAGS = /^(first_name|last_name|full_name|email|app_url|unsubscribe_url|preferences_url|view_url|attributes\.[a-z0-9_]+)$/i;
  function contentChecks(c, renderedHtml, kind) {
    var out = []; var s = c.subject || ''; var body = splitDesign(c.html).body;
    if (!s.trim()) out.push(['bad', 'Add a subject line.']);
    else {
      if (s.length > 70) out.push(['warn', 'The subject is ' + s.length + ' characters: phones cut it off after about 40–60.']);
      if (s.replace(/\{\{[^}]*\}\}/g, '').length > 8 && s === s.toUpperCase() && /[A-Z]/.test(s)) out.push(['warn', 'An all-capitals subject looks like spam to many inboxes.']);
      if ((s.match(/!/g) || []).length > 1) out.push(['warn', 'More than one “!” in the subject can trigger spam filters.']);
      if (/\b(free money|100% (free|guaranteed)|act now|winner|urgent|risk[- ]free|click here)\b/i.test(s + ' ' + body)) out.push(['warn', 'Words like “act now”, “winner” or “click here” can send emails to spam.']);
    }
    if (!c.preheader) out.push(['tip', 'Add preview text: it shows next to the subject and lifts opens.']);
    var ph = body.replace(/\[[^\]\n]+\]\(/g, '(').match(/\[[^\]\n<>]{2,80}\]/g);
    if (ph) out.push(['bad', 'Replace the placeholder' + (ph.length > 1 ? 's ' : ' ') + ph.slice(0, 4).map(function (x) { return '“' + x + '”'; }).join(', ') + (ph.length > 4 ? ' and ' + (ph.length - 4) + ' more' : '') + '.']);
    if (/href="(https?:\/\/)?"|href="#"|href="\[/i.test(body)) out.push(['bad', 'A button or link has no address yet.']);
    if (/href="http:\/\//i.test(body)) out.push(['warn', 'Use https:// links: http:// links can be flagged as unsafe.']);
    if (/<img(?![^>]*\balt=)[^>]*>/i.test(body)) out.push(['warn', 'Give every image a description (alt text) for people whose email hides images.']);
    if (/<img[^>]*src="(https?:\/\/)?"/i.test(body)) out.push(['bad', 'An image has no address: upload one or paste its link.']);
    var tags = (s + ' ' + (c.preheader || '') + ' ' + body).match(/\{\{\s*[^}|\s]+/g) || [];
    var bad = tags.map(function (t) { return t.replace(/^\{\{\s*/, ''); }).filter(function (t) { return !KNOWN_TAGS.test(t); });
    if (bad.length) out.push(['bad', 'Unknown personalisation: ' + bad.slice(0, 3).map(function (t) { return '{{' + t + '}}'; }).join(', ') + '. Use the Personalise menu.']);
    if (/\{\{\s*attributes\.[a-z0-9_]+\s*\}\}/i.test(body + s)) out.push(['tip', 'Custom fields can be empty: add a fallback like {{attributes.city|your area}}.']);
    if (renderedHtml && renderedHtml.length > 100000) out.push(['warn', 'This email is ' + Math.round(renderedHtml.length / 1024) + ' KB: Gmail cuts off emails over about 100 KB.']);
    if (kind === 'marketing' && !/href=|https?:\/\/|\{\{\s*app_url/i.test(body)) out.push(['tip', 'No link or button yet: give readers one clear thing to do.']);
    return out;
  }
  function paintChecks(list) {
    var el = $('#ed-checks'); if (!el) return;
    var ico = { bad: '✕', warn: '!', tip: 'i' };
    el.innerHTML = list.length ? list.map(function (x) { return '<div class="chk ' + x[0] + '"><span>' + ico[x[0]] + '</span>' + esc(x[1]) + '</div>'; }).join('')
      : '<div class="chk ok"><span>✓</span>Looks good: subject, links, images and personalisation all check out.</div>';
  }

  /** Wires the editor up. opts: { onSave } is called on Ctrl+S. Returns refresh(). */
  function bindEditor(kindOf, opts) {
    opts = opts || {};
    var ta = $('#ed-html'); var timer = null;
    ED.onSave = opts.onSave || null;
    var dirty = function () { ED.dirty = true; };
    var html = function () { return isHtml(ta.value); };
    var mode = function () { $('#ed-mode').textContent = html() ? 'HTML' : 'Plain text · **bold**, *italic*, # heading, - list'; };
    var range = function () { return { a: ta.selectionStart, b: ta.selectionEnd, t: ta.value.slice(ta.selectionStart, ta.selectionEnd) }; };
    var put = function (a, b, txt, selA, selB) {
      ta.focus(); ta.setSelectionRange(a, b);
      // execCommand keeps the browser's undo history (Ctrl+Z); fall back to direct assignment.
      var ok = false; try { ok = document.execCommand('insertText', false, txt); } catch (e) { ok = false; }
      if (!ok || ta.value.slice(a, a + txt.length) !== txt) ta.value = ta.value.slice(0, a) + txt + ta.value.slice(b);
      ta.setSelectionRange(a + (selA == null ? txt.length : selA), a + (selB == null ? txt.length : selB));
      dirty(); refresh();
    };
    var wrap = function (pre, post, placeholder) { var r = range(); var t = r.t || placeholder; put(r.a, r.b, pre + t + post, pre.length, pre.length + t.length); };
    /** Applies a prefix to every line touched by the selection (Markdown headings, lists, quotes). */
    var lines = function (fn, placeholder) {
      var r = range(); var a = ta.value.lastIndexOf('\n', r.a - 1) + 1; var b = ta.value.indexOf('\n', r.b); if (b < 0) b = ta.value.length;
      var block = ta.value.slice(a, b) || placeholder;
      var out = block.split('\n').map(fn).join('\n');
      put(a, b, out, 0, out.length);
    };
    /** Blocks are HTML: a plain-text body is converted first so its paragraphs keep their shape. */
    var block = function (snippet) {
      if (!html() && ta.value.trim()) {
        var r0 = range(); var before = textToHtml(ta.value.slice(0, r0.a)); var after = textToHtml(ta.value.slice(r0.b));
        ta.value = before + (before ? '\n' : ''); var at = ta.value.length; ta.value += snippet + (after ? '\n' + after : '');
        ta.setSelectionRange(at + snippet.length, at + snippet.length); ta.focus(); dirty(); refresh();
        toast('The body is now HTML so the block keeps its layout. Your text is unchanged.');
      } else { var r = range(); put(r.a, r.b, snippet); }
    };
    var linkDialog = function () {
      var r = range();
      form({ title: 'Add a link', fields: [{ name: 'text', label: 'Text to show', value: r.t, required: true }, { name: 'url', label: 'Link address', value: 'https://', required: true, hint: 'https://…, or a personalisation link like {{app_url}}' }], confirm: 'Add link' }).then(function (v) {
        if (!v) return; if (!/^(https?:\/\/\S+|mailto:\S+|\{\{\s*[a-z_]+_url\s*\}\})$/i.test(v.url) || v.url === 'https://') { toast('Enter a full link starting with https://', true); return; }
        ta.setSelectionRange(r.a, r.b);
        put(r.a, r.b, html() ? '<a href="' + esc(v.url) + '">' + esc(v.text) + '</a>' : '[' + v.text.replace(/[[\]]/g, '') + '](' + v.url + ')');
      });
    };
    var FMTS = {
      bold: function () { html() ? wrap('<strong>', '</strong>', 'bold text') : wrap('**', '**', 'bold text'); },
      italic: function () { html() ? wrap('<em>', '</em>', 'italic text') : wrap('*', '*', 'italic text'); },
      link: linkDialog,
      h1: function () { html() ? wrap('<h1>', '</h1>', 'Your headline') : lines(function (l) { return '# ' + l.replace(/^#{1,3}\s+/, ''); }, 'Your headline'); },
      h2: function () { html() ? wrap('<h2>', '</h2>', 'Section title') : lines(function (l) { return '## ' + l.replace(/^#{1,3}\s+/, ''); }, 'Section title'); },
      ul: function () { if (html()) { var r = range(); var items = (r.t || 'First point\nSecond point').split('\n').filter(Boolean); put(r.a, r.b, '<ul>' + items.map(function (x) { return '<li>' + x + '</li>'; }).join('') + '</ul>'); } else lines(function (l) { return '- ' + l.replace(/^\s*([-*•]|\d+[.)])\s+/, ''); }, 'First point\nSecond point'); },
      ol: function () { if (html()) { var r = range(); var items = (r.t || 'First step\nSecond step').split('\n').filter(Boolean); put(r.a, r.b, '<ol>' + items.map(function (x) { return '<li>' + x + '</li>'; }).join('') + '</ol>'); } else { var n = 0; lines(function (l) { n++; return n + '. ' + l.replace(/^\s*([-*•]|\d+[.)])\s+/, ''); }, 'First step\nSecond step'); } },
      quote: function () { html() ? wrap('<blockquote>', '</blockquote>', 'A quote from a happy tenant') : lines(function (l) { return '> ' + l.replace(/^>\s?/, ''); }, 'A quote from a happy tenant'); },
    };
    var BOX = function (inner, bg) { return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px"><tr><td style="background:' + bg + ';border-radius:10px;padding:16px 18px">' + inner + '</td></tr></table>'; };
    var INSERTS = {
      button: function () {
        form({ title: 'Add a button', fields: [{ name: 'text', label: 'Button text', value: 'Open RentCreeb', required: true }, { name: 'url', label: 'Link', value: '{{app_url}}', required: true, hint: 'https://… or {{app_url}}' },
          { name: 'align', label: 'Position', type: 'select', options: [['left', 'Left'], ['center', 'Centre']], value: ED.design.align === 'center' ? 'center' : 'left' }], confirm: 'Add button' }).then(function (v) {
          if (!v) return; if (!/^(https?:\/\/\S+|\{\{\s*[a-z_]+_url\s*\}\})$/i.test(v.url) || v.url === 'https://') { toast('Enter a full link starting with https://', true); return; }
          block('<p style="margin:22px 0;text-align:' + v.align + '"><a href="' + esc(v.url) + '" class="btn" style="' + BTN_STYLE + '">' + esc(v.text) + '</a></p>\n');
        });
      },
      image: function () {
        var file = null;
        form({ title: 'Add an image', wide: true, html: '<label class="field"><span>Upload from this computer <span class="faint">(saved to Files &amp; images)</span></span><input class="input" type="file" id="img-file" accept="image/png,image/jpeg,image/webp,image/gif"></label><div class="faint" id="img-info"></div>',
          fields: [{ name: 'url', label: '…or paste an image link', placeholder: 'https://' }, { name: 'alt', label: 'Description (alt text)', required: true, placeholder: 'e.g. Bright 2-bedroom flat in Yaba' },
            { name: 'width', label: 'Size', type: 'select', options: [['100', 'Full width'], ['60', 'Medium'], ['35', 'Small']] }, { name: 'link', label: 'Opens this link when tapped (optional)', placeholder: 'https://' }], confirm: 'Add image' }).then(function (v) {
          if (!v) return;
          var link = v.link && /^https?:\/\/\S+$/i.test(v.link) && v.link !== 'https://' ? v.link : null;
          var make = function (src) {
            var img = '<img src="' + esc(src) + '" alt="' + esc(v.alt) + '" style="display:block;width:' + v.width + '%;max-width:100%;height:auto;border:0;border-radius:10px' + (v.width !== '100' ? ';margin:0 auto' : '') + '">';
            block('<p style="margin:0 0 16px">' + (link ? '<a href="' + esc(link) + '">' + img + '</a>' : img) + '</p>\n');
          };
          if (file) { toast('Uploading image…'); uploadFiles([file]).then(function (j) { make(j.files[0].url); toast('Image uploaded'); }).catch(function (e) { toast(e.message, true); }); }
          else if (v.url && /^https:\/\/\S+$/i.test(v.url)) make(v.url);
          else toast('Choose an image file or paste an https:// link', true);
        });
        var f = $('#img-file'); if (f) f.onchange = function () { file = f.files && f.files[0] || null; if (file && file.size > 5e6) { toast('Images over 5 MB load slowly in email: please resize it', true); } $('#img-info').textContent = file ? file.name + ' · ' + Math.round(file.size / 1024) + ' KB' : ''; };
      },
      callout: function () { block(BOX('<p style="margin:0"><strong>Good to know:</strong> write the most important point here.</p>', '#eef4ff') + '\n'); },
      columns: function () {
        var col = function (pad, t) { return '<td class="rc-col" width="50%" valign="top" style="padding:' + pad + '">' + BOX('<p style="margin:0"><strong>' + t + '</strong><br>A short line about it.</p>', '#f4f6fb') + '</td>'; };
        block('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 4px"><tr>' + col('0 6px 0 0', 'First thing') + col('0 0 0 6px', 'Second thing') + '</tr></table>\n');
      },
      listing: function () {
        block(BOX('<p style="margin:0 0 4px;font-weight:700;font-size:16px">[Listing title, e.g. 2-bedroom flat, Yaba]</p><p style="margin:0 0 8px;color:#5b6680;font-size:13px">[Area, City] · [₦ price per year]</p><p style="margin:0"><a href="{{app_url}}" style="color:#2563eb;font-weight:600">View this home →</a></p>', '#f4f6fb') + '\n');
      },
      divider: function () { block('<hr style="border:0;border-top:1px solid #e3e7f0;margin:22px 0">\n'); },
      spacer: function () { block('<div style="height:24px;line-height:24px;font-size:1px">&nbsp;</div>\n'); },
      signature: function () { block('<p>Warm regards,<br><strong>' + esc(plainName(me) || 'The RentCreeb team') + '</strong><br><span style="color:#5b6680;font-size:13px">RentCreeb</span></p>\n'); },
    };
    bind('[data-fmt]', function (k) { FMTS[k](); });
    bind('[data-ins]', function (k) { INSERTS[k](); });
    $('#ed-tag').onchange = function (e) { if (e.target.value) { var r = range(); put(r.a, r.b, e.target.value); } e.target.value = ''; };
    ta.addEventListener('keydown', function (e) {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      var k = e.key.toLowerCase();
      if (k === 'b') { e.preventDefault(); FMTS.bold(); } else if (k === 'i') { e.preventDefault(); FMTS.italic(); } else if (k === 'k') { e.preventDefault(); e.stopPropagation(); FMTS.link(); }
    });

    // Design panel
    paintDesign();
    $$('[data-dk]').forEach(function (el) {
      el.addEventListener('input', function () {
        var k = el.dataset.dk; var v = el.type === 'range' ? Number(el.value) : el.value;
        if (v === DESIGN_DEFAULT[k] || v === '') delete ED.design[k]; else ED.design[k] = v;
        paintDesign(); dirty(); refresh();
      });
    });
    bind('[data-preset]', function (i) { var keep = ED.design.kind; ED.design = Object.assign({}, DESIGN_PRESETS[Number(i)][1]); if (keep) ED.design.kind = keep; paintDesign(); dirty(); refresh(); });
    on('ed-dreset', function () { var keep = ED.design.kind; ED.design = keep ? { kind: keep } : {}; paintDesign(); dirty(); refresh(); });
    if (Object.keys(ED.design).some(function (k) { return k !== 'kind'; })) $('#ed-design').open = true;

    // Preview: desktop / phone, full size; stale responses are dropped so fast typing never flashes old text.
    bind('[data-dev]', function (dev, el) { $$('[data-dev]').forEach(function (b) { b.classList.toggle('on', b === el); }); $('#ed-preview').classList.toggle('mobile', dev === 'mobile'); });
    on('ed-full', function () { form({ title: $('#ed-psubject').textContent.replace(/^Subject: /, '') || 'Preview', html: '<iframe class="preview tall" sandbox="" title="Email" id="v-frame"></iframe>', wide: true, confirm: false }); $('#v-frame').srcdoc = ED.lastHtml; });
    var counter = function () { var n = $('#ed-subject').value.length; var el = $('#ed-scount'); el.textContent = n ? n + ' characters' : ''; el.className = n > 70 ? 'warn-text' : 'faint'; };
    var refresh = function () {
      clearTimeout(timer); $('#ed-pstatus').textContent = 'updating…'; mode(); counter();
      timer = setTimeout(function () {
        var seq = ++ED.seq; var c = readContent();
        api('/admin/mailing/preview', { method: 'POST', body: Object.assign({}, c, { kind: kindOf() }), keepCache: true }).then(function (p) {
          if (seq !== ED.seq) return; var fr = $('#ed-preview'); if (!fr) return;
          ED.lastHtml = p.html; fr.srcdoc = p.html; $('#ed-psubject').textContent = 'Subject: ' + p.subject; $('#ed-pstatus').textContent = 'sample: Ada Okafor';
          paintChecks(contentChecks(c, p.html, kindOf()));
        }).catch(function (e) { var s = $('#ed-pstatus'); if (s && seq === ED.seq) s.textContent = e.message; });
      }, 400);
    };
    ED.refresh = refresh;
    ['#ed-html', '#ed-subject', '#ed-preheader'].forEach(function (s) { $(s).addEventListener('input', function () { dirty(); refresh(); }); });
    ['#ed-from', '#ed-reply'].forEach(function (s) { var el = $(s); if (el) el.addEventListener('input', dirty); });
    refresh();
    return refresh;
  }
  // Ctrl+S saves the open editor; leaving the page with unsaved edits asks first.
  document.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's' && ED.onSave && $('#ed-html')) { e.preventDefault(); ED.onSave(); }
  });
  window.addEventListener('beforeunload', function (e) { if (ED.dirty && $('#ed-html')) { e.preventDefault(); e.returnValue = ''; } });
  function audienceEditor(a, lists) {
    a = a || {};
    var checks = function (name, opts, vals) { return '<div class="checks">' + opts.map(function (o) { return '<label class="check"><input type="checkbox" name="' + name + '" value="' + esc(o[0]) + '"' + ((vals || []).indexOf(o[0]) >= 0 ? ' checked' : '') + '><span>' + esc(o[1]) + '</span></label>'; }).join('') + '</div>'; };
    return '<div class="stack" id="aud">' +
      '<label class="field"><span>Who</span><select class="input" id="aud-source"><option value="all"' + (a.source === 'all' || !a.source ? ' selected' : '') + '>Everyone (app users and outside contacts)</option><option value="app_users"' + (a.source === 'app_users' ? ' selected' : '') + '>App users only</option><option value="contacts"' + (a.source === 'contacts' ? ' selected' : '') + '>Outside contacts only (not app users)</option></select></label>' +
      '<div class="field"><label class="check"><input type="checkbox" id="aud-wl"' + (a.waitlist ? ' checked' : '') + '><span><b>Only people on the waitlist</b> (everyone who joined on rentcreeb.com, including before the welcome email existed)</span></label>' +
        '<div id="aud-wl-st" style="margin-top:6px"' + (a.waitlist ? '' : ' hidden') + '><span class="faint">Waitlist status <span class="faint">(none ticked = all)</span></span>' + checks('aud-wls', WL_STATUS, a.waitlistStatuses) + '</div></div>' +
      (lists.length ? '<div class="field"><span>Only people on these lists <span class="faint">(none ticked = no list filter)</span></span>' + checks('aud-list', lists.map(function (l) { return [l.id, l.name + ' (' + l.members + ')']; }), a.listIds) + '</div>' : '') +
      '<div class="field"><span>App users with these roles <span class="faint">(none = any role)</span></span>' + checks('aud-role', ROLE_OPTS, a.roles) + '</div>' +
      '<div class="grid cols-2 tight"><label class="field"><span>ID verification</span><select class="input" id="aud-ver"><option value="any">Any</option><option value="verified"' + (a.verification === 'verified' ? ' selected' : '') + '>NIN-verified only</option><option value="unverified"' + (a.verification === 'unverified' ? ' selected' : '') + '>Not verified yet</option></select></label>' +
      '<label class="field"><span>Has any of these tags</span><input class="input" id="aud-tags" placeholder="e.g. lekki, investor" value="' + esc((a.tags || []).join(', ')) + '"></label>' +
      '<label class="field"><span>Leave out people tagged</span><input class="input" id="aud-xtags" placeholder="e.g. do-not-email" value="' + esc((a.excludeTags || []).join(', ')) + '"></label></div>' +
      '<div class="row"><button type="button" class="btn" id="aud-est-btn">Count recipients</button><span id="aud-est" class="faint"></span></div></div>';
  }
  document.addEventListener('change', function (e) { if (e.target && e.target.id === 'aud-wl') { var st = $('#aud-wl-st'); if (st) st.hidden = !e.target.checked; } });
  function splitTags(v) { return String(v || '').split(/[,;]/).map(function (t) { return t.trim().toLowerCase(); }).filter(Boolean); }
  function readAudience() {
    var vals = function (n) { return $$('input[name="' + n + '"]:checked').map(function (x) { return x.value; }); };
    var wl = $('#aud-wl').checked;
    return { source: $('#aud-source').value, listIds: vals('aud-list'), roles: vals('aud-role'), verification: $('#aud-ver').value, tags: splitTags($('#aud-tags').value), excludeTags: splitTags($('#aud-xtags').value),
      waitlist: wl, waitlistStatuses: wl ? vals('aud-wls') : [] };
  }
  function estimate(kind) {
    var el = $('#aud-est'); el.textContent = 'Counting…';
    return post('/admin/mailing/estimate', { audience: readAudience(), kind: kind }).then(function (e) {
      var ex = Object.keys(e.excluded || {}).map(function (k) { return num(e.excluded[k]) + ' ' + k; }).join(', ');
      el.innerHTML = '<b>' + num(e.recipients) + ' will receive it</b>' + (e.matched !== e.recipients ? ' · ' + num(e.matched - e.recipients) + ' matched but left out' + (ex ? ' (' + esc(ex) + ')' : '') : '');
      return e;
    }).catch(function (err) { el.textContent = err.message; throw err; });
  }

  // ── overview ──
  PAGES.mailing = function () {
    shell('mailing', 'Mailing list', 'Newsletters, announcements and automated emails to app users and outside contacts.',
      '<a class="btn primary" href="#/mail-campaigns/new">New campaign</a>');
    api('/admin/mailing/overview').then(function (o) {
      if (!o.available) return view(mailNotReady(o.status) + '<div class="err">Run migration 018_support_chat_and_mailing.sql in Supabase to turn on the mailing list.</div>');
      var c = o.contacts;
      var card = function (n, l, href) { return '<a class="card stat" href="' + href + '"><span class="n">' + n + '</span><span class="l">' + esc(l) + '</span></a>'; };
      view(mailNotReady(o.status) + '<div class="grid cols-4">' +
        card(num(c.subscribed), 'Subscribed contacts', '#/mail-contacts?status=subscribed') + card(num(c.appUsers), 'App users synced', '#/mail-contacts?source=app_users') +
        card(num(c.marketingConsent), 'App users allowing marketing', '#/mail-contacts?source=app_users') + card(num(c.unsubscribed), 'Unsubscribed', '#/mail-contacts?status=unsubscribed') +
        card(num(c.bounced + c.complained), 'Bounced or spam complaints', '#/mail-contacts?status=bounced') + card(num(c.pending), 'Waiting to confirm', '#/mail-contacts?status=pending') +
        card(num(o.sent30), 'Emails sent, last 30 days', '#/mail-campaigns') + card(num(o.activeAutomations), 'Automations running', '#/mail-automations') + '</div>' +
        '<div class="grid cols-2" style="margin-top:14px">' + section('New contacts, last 30 days', chart(o.trends.newContacts)) + section('Opens, last 30 days', chart(o.trends.opens)) + '</div>' +
        '<h2 class="section-title">Recent campaigns <a class="btn sm" href="#/mail-campaigns">All campaigns →</a></h2><div class="card">' +
        table(['Campaign', 'Type', 'Status', 'Recipients', 'When'], o.recentCampaigns, function (x) {
          return '<tr class="click" data-go="#/mail-campaigns/' + esc(x.id) + '"><td>' + esc(x.name) + '</td><td>' + label(x.kind) + '</td><td>' + statusBadge(x.status) + '</td><td class="num">' + num(x.recipients) + '</td><td class="num">' + when(x.finished_at || x.started_at || x.scheduled_at) + '</td></tr>';
        }, 'No campaigns yet. Start with “New campaign”.') + '</div>' +
        '<div class="card stack" style="margin-top:14px"><h3>How consent works</h3><p class="muted" style="margin:0"><b>Marketing</b> emails go only to subscribed contacts, and app users must also have <i>Privacy → Marketing</i> switched on in the app (it is off by default). Every marketing email carries an unsubscribe link and a one-click unsubscribe header. ' +
        '<b>Service</b> emails (account news, policy changes) go to every app user with an account, even if they unsubscribed from marketing. Bounced addresses and spam complaints are never emailed again.</p></div>');
      bindGo();
    }).catch(mailFail);
  };

  // ── campaigns ──
  PAGES['mail-campaigns'] = function (r) {
    if (r.path[1] === 'new') {
      shell('mail-campaigns', 'New campaign', '');
      if (r.q.for === 'waitlist') return api('/admin/mailing/templates').then(function (t) {
        var tpl = (t.templates || []).filter(function (x) { return x.name === 'Waitlist update'; })[0] || {};
        return post('/admin/mailing/campaigns', { name: 'Waitlist update ' + day(new Date().toISOString()), subject: tpl.subject || '', preheader: tpl.preheader || null, html: tpl.html || STARTER, audience: { waitlist: true } });
      }).then(function (j) { location.replace('#/mail-campaigns/' + j.campaign.id); }).catch(mailFail);
      return post('/admin/mailing/campaigns', { name: 'Untitled campaign ' + day(new Date().toISOString()), html: STARTER }).then(function (j) { location.replace('#/mail-campaigns/' + j.campaign.id); }).catch(mailFail);
    }
    if (r.path[1]) return campaignPage(r.path[1]);
    var tab = r.q.tab || 'all'; var page = Number(r.q.page || 1);
    shell('mail-campaigns', 'Campaigns', 'One-off emails: newsletters, offers, announcements.', '<a class="btn primary" href="#/mail-campaigns/new">New campaign</a>');
    api('/admin/mailing/campaigns' + qs({ status: tab === 'all' ? '' : tab, page: page, limit: PAGE })).then(function (j) {
      view(tabs([['all', 'All'], ['draft', 'Drafts'], ['scheduled', 'Scheduled'], ['sending', 'Sending'], ['sent', 'Sent'], ['paused', 'Paused'], ['cancelled', 'Cancelled']], tab, function (t) { return '/mail-campaigns' + qs({ tab: t }); }) +
        '<div class="card">' + table(['Campaign', 'Type', 'Status', 'Recipients', 'Opened', 'Clicked', 'When'], j.campaigns, function (x) {
          var s = x.stats;
          return '<tr class="click" data-go="#/mail-campaigns/' + esc(x.id) + '"><td><b>' + esc(x.name) + '</b><div class="faint">' + esc(x.subject || 'No subject yet') + '</div></td><td>' + label(x.kind) + '</td><td>' + statusBadge(x.status) + '</td>' +
            '<td class="num">' + (x.recipients ? num(x.recipients) : '—') + '</td><td class="num">' + (s ? pct(s.openRate) : '—') + '</td><td class="num">' + (s ? pct(s.clickRate) : '—') + '</td>' +
            '<td class="num">' + (x.status === 'scheduled' ? 'for ' + when(x.scheduled_at) : when(x.finished_at || x.started_at || x.updated_at)) + '</td></tr>';
        }, 'No campaigns here.') + '</div>' + pager(page, j.total, r.raw));
      bindGo();
    }).catch(mailFail);
  };

  function campaignPage(id) {
    shell('mail-campaigns', 'Campaign', '');
    Promise.all([api('/admin/mailing/campaigns/' + id), api('/admin/mailing/lists'), api('/admin/mailing/templates'), api('/admin/mailing/status')]).then(function (res) {
      var c = res[0].campaign;
      if (c.status === 'draft' || c.status === 'scheduled') return campaignEditor(c, res[1].lists, res[2].templates, res[3].status);
      campaignReport(id, res[0]);
    }).catch(mailFail);
  }

  function campaignEditor(c, lists, templates, status) {
    shell('mail-campaigns', c.status === 'scheduled' ? 'Scheduled campaign' : 'Edit campaign', c.status === 'scheduled' ? 'Goes out ' + when(c.scheduled_at) + '. Unschedule it to make changes.' : 'Changes are saved when you press Save, test or send.');
    var locked = c.status === 'scheduled';
    view(mailNotReady(status) + '<div class="row" style="margin-bottom:12px"><a class="btn sm" href="#/mail-campaigns">← Campaigns</a>' +
      (templates.length ? '<button class="btn sm" id="tpl-load">Start from a template…</button>' : '') +
      '<button class="btn sm" id="tpl-save">Save as template</button><button class="btn sm" id="c-dup">Duplicate</button><button class="btn sm ghost-danger" id="c-del">Delete</button></div>' +
      '<fieldset class="stack plain"' + (locked ? ' disabled' : '') + '>' +
      '<div class="card stack"><div class="grid cols-2 tight"><label class="field"><span>Campaign name <span class="faint">(only you see this)</span></span><input class="input" id="c-name" maxlength="120" value="' + esc(c.name) + '"></label>' +
      '<label class="field"><span>Type</span><select class="input" id="c-kind"><option value="marketing"' + (c.kind === 'marketing' ? ' selected' : '') + '>Marketing: offers, newsletters (needs consent, has unsubscribe link)</option><option value="service"' + (c.kind === 'service' ? ' selected' : '') + '>Service: important account news (all app users)</option></select></label></div>' +
      '<label class="check"><input type="checkbox" id="c-track"' + (c.track !== false ? ' checked' : '') + '><span>Track opens and link clicks</span></label></div>' +
      section('Audience', audienceEditor(c.audience, lists)) + section('Content', contentEditor(c)) + '</fieldset>' +
      '<div class="card row between sticky-bar"><span class="faint" id="c-saved"></span><div class="row">' +
      (locked ? '<button class="btn" id="c-unsched">Unschedule</button><button class="btn danger" id="c-cancel">Cancel campaign</button>'
        : '<button class="btn" id="c-save">Save draft</button><button class="btn" id="c-test">Send test</button><button class="btn" id="c-sched">Schedule…</button><button class="btn primary" id="c-send">Send now…</button>') + '</div></div>');
    var kindOf = function () { return $('#c-kind').value; };
    var save = function (quiet) {
      if (locked) return Promise.resolve();
      ED.dirty = false;
      return api('/admin/mailing/campaigns/' + c.id, { method: 'PATCH', body: body() }).then(function () { var el = $('#c-saved'); if (el) el.textContent = 'Saved ' + new Date().toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' }); if (!quiet) toast('Draft saved'); })
        .catch(function (e) { ED.dirty = true; toast(e.message, true); throw e; });
    };
    var refresh = bindEditor(kindOf, { onSave: function () { save(); } });
    $('#c-kind').onchange = function () { ED.dirty = true; refresh(); };
    var body = function () { return Object.assign({ name: $('#c-name').value.trim() || 'Untitled campaign', kind: kindOf(), track: $('#c-track').checked, audience: readAudience() }, readContent()); };
    // Autosave: every 20 seconds while there are unsaved edits, and when you leave the page.
    var fs = $('fieldset.plain'); if (fs) { fs.addEventListener('input', function () { ED.dirty = true; }); fs.addEventListener('change', function () { ED.dirty = true; }); }
    if (!locked) {
      pageTimer = setInterval(function () { if (ED.dirty && !$('#modal-root').innerHTML) { $('#c-saved').textContent = 'Saving…'; save(true).catch(function () {}); } }, 20000);
      pageLeave = function () { if (ED.dirty) save(true).catch(function () {}); };
    }
    on('aud-est-btn', function () { estimate(kindOf()).catch(function () {}); });
    on('c-save', function () { save(); });
    on('c-test', function () {
      form({ title: 'Send a test', body: 'Personalisation uses the contact with that email if there is one, or a sample person. Test emails are not tracked.', fields: [{ name: 'to', label: 'Send to (up to 5, comma separated)', value: me.email || '', required: true }], confirm: 'Send test' }).then(function (v) {
        if (!v) return;
        save(true).then(function () { return post('/admin/mailing/test', Object.assign(readContent(), { kind: kindOf(), to: splitTags(v.to).slice(0, 5) })); }).then(function () { toast('Test sent'); }).catch(function (e) { toast(e.message, true); });
      });
    });
    on('c-send', function () {
      save(true).then(function () { return estimate(kindOf()); }).then(function (e) {
        if (!e.recipients) { toast('Nobody in this audience can receive it', true); return; }
        return form({ title: 'Send to ' + num(e.recipients) + ' people now?', body: 'Subject: “' + $('#ed-subject').value + '”. Emails go out at about ' + num(status && status.ratePerMinute) + ' per minute. You can pause or cancel while it sends.', confirm: 'Send now' }).then(function (v) {
          if (v) return post('/admin/mailing/campaigns/' + c.id + '/send').then(function (r) { toast('Sending to ' + num(r.recipients) + ' people'); route(); });
        });
      }).catch(function (e) { toast(e.message, true); });
    });
    on('c-sched', function () {
      var soon = new Date(Date.now() + 3600e3); soon.setMinutes(0, 0, 0);
      var local = new Date(soon.getTime() - soon.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      form({ title: 'Schedule campaign', body: 'Who receives it is worked out at send time, so new subscribers by then are included.', fields: [{ name: 'at', label: 'Send at (your local time)', type: 'datetime-local', value: local, required: true }], confirm: 'Schedule' }).then(function (v) {
        if (!v) return;
        save(true).then(function () { return post('/admin/mailing/campaigns/' + c.id + '/send', { scheduledAt: new Date(v.at).toISOString() }); }).then(function () { toast('Scheduled for ' + when(new Date(v.at).toISOString())); route(); }).catch(function (e) { toast(e.message, true); });
      });
    });
    on('c-unsched', function () { act(post('/admin/mailing/campaigns/' + c.id + '/unschedule'), 'Back to draft'); });
    on('c-cancel', function () { form({ title: 'Cancel this campaign?', body: 'It will not be sent. You can duplicate it later.', confirm: 'Cancel campaign', danger: true }).then(function (v) { if (v) act(post('/admin/mailing/campaigns/' + c.id + '/cancel'), 'Cancelled'); }); });
    on('c-dup', function () { post('/admin/mailing/campaigns/' + c.id + '/duplicate').then(function (j) { toast('Copy created'); location.hash = '#/mail-campaigns/' + j.campaign.id; }).catch(function (e) { toast(e.message, true); }); });
    on('c-del', function () { form({ title: 'Delete this draft?', confirm: 'Delete', danger: true }).then(function (v) { if (v) api('/admin/mailing/campaigns/' + c.id, { method: 'DELETE' }).then(function () { toast('Deleted'); location.hash = '#/mail-campaigns'; }).catch(function (e) { toast(e.message, true); }); }); });
    on('tpl-save', function () {
      form({ title: 'Save as template', fields: [{ name: 'name', label: 'Template name', value: $('#c-name').value, required: true }], confirm: 'Save template' }).then(function (v) {
        if (v) post('/admin/mailing/templates', Object.assign(readContent(), { name: v.name })).then(function () { toast('Template saved'); }).catch(function (e) { toast(e.message, true); });
      });
    });
    on('tpl-load', function () {
      templatePicker(templates).then(function (t) {
        if (!t) return;
        var empty = !$('#ed-html').value.trim() || splitDesign($('#ed-html').value).body.trim() === STARTER.trim();
        (empty ? Promise.resolve(true) : form({ title: 'Replace the content with “' + t.name + '”?', body: 'The subject, preview text, body and design are replaced.', confirm: 'Use template' }))
          .then(function (v) { if (v) { setEditorContent(t); toast('Template loaded: press Save or keep editing'); } });
      });
    });
  }

  /** Searchable list of templates; resolves to the chosen one (or null). */
  function templatePicker(templates) {
    return new Promise(function (resolve) {
      var chosen = null;
      var item = function (t) {
        var d = splitDesign(t.html).design;
        return '<button type="button" class="tpl-item" data-tpick="' + esc(t.id) + '"><b>' + esc(t.name) + '</b>' + (d.kind === 'service' ? ' ' + badge('service', 'grey') : '') + '<span class="faint">' + esc(t.subject || 'No subject') + '</span></button>';
      };
      form({ title: 'Start from a template', wide: true, confirm: false,
        html: '<input class="input" id="tpl-q" placeholder="Search templates…" autocomplete="off"><div class="tpl-list" id="tpl-list">' + templates.map(item).join('') + '</div>' }).then(function () { resolve(chosen); });
      var list = $('#tpl-list'); var q = $('#tpl-q');
      var paint = function () {
        var t = q.value.trim().toLowerCase();
        $$('.tpl-item', list).forEach(function (el) { el.hidden = !!t && el.textContent.toLowerCase().indexOf(t) < 0; });
      };
      q.oninput = paint; setTimeout(function () { q.focus(); }, 40);
      list.onclick = function (e) { var b = e.target.closest('[data-tpick]'); if (!b) return; chosen = templates.filter(function (x) { return x.id === b.dataset.tpick; })[0] || null; $('#m-cancel').click(); };
    });
  }

  function campaignReport(id, j) {
    var c = j.campaign; var s = j.stats || {};
    shell('mail-campaigns', c.name, label(c.kind) + ' campaign · ' + (c.finished_at ? 'finished ' + when(c.finished_at) : 'started ' + when(c.started_at)));
    var stat = function (n, l, sub) { return '<div class="card stat"><span class="n">' + n + '</span><span class="l">' + esc(l) + (sub ? ' · ' + sub : '') + '</span></div>'; };
    var done = s.total ? Math.round(((s.total - s.queued) / s.total) * 100) : 100;
    var eng = '';
    var tab = 'all';
    var render = function () {
      view('<div class="row" style="margin-bottom:12px"><a class="btn sm" href="#/mail-campaigns">← Campaigns</a>' + statusBadge(c.status) +
        (c.status === 'sending' ? '<button class="btn sm" id="r-pause">Pause</button>' : '') + (c.status === 'paused' ? '<button class="btn sm primary" id="r-resume">Resume</button>' : '') +
        (c.status === 'sending' || c.status === 'paused' ? '<button class="btn sm ghost-danger" id="r-cancel">Cancel the rest</button>' : '') +
        '<button class="btn sm" id="r-dup">Duplicate</button><button class="btn sm" id="r-view">View email</button><button class="btn sm" id="r-csv">Export recipients</button></div>' +
        (c.status === 'sending' || c.status === 'paused' ? '<div class="card stack" style="margin-bottom:14px"><div class="row between"><b>' + (c.status === 'paused' ? 'Paused' : 'Sending…') + '</b><span class="faint">' + num(s.total - s.queued) + ' of ' + num(s.total) + '</span></div><div class="progress"><span style="width:' + done + '%"></span></div></div>' : '') +
        '<div class="grid cols-4">' + stat(num(s.sent), 'Sent', s.delivered ? num(s.delivered) + ' confirmed delivered' : '') + stat(pct(s.openRate), 'Opened', num(s.opened) + ' people') + stat(pct(s.clickRate), 'Clicked', num(s.clicked) + ' people') +
        stat(pct(s.unsubscribeRate), 'Unsubscribed', num(s.unsubscribed)) + stat(num(s.bounced), 'Bounced', pct(s.bounceRate)) + stat(num(s.complained), 'Spam complaints') + stat(num(s.failed), 'Failed') + stat(num(s.skipped), 'Skipped', 'unsubscribed before send') + '</div>' +
        '<div class="grid cols-2" style="margin-top:14px">' + section('Most clicked links', table(['Link', 'Clicks', 'People'], j.links, function (l) { return '<tr><td class="clamp"><a href="' + safeUrl(l.url) + '" target="_blank" rel="noopener">' + esc(l.url) + '</a></td><td class="num">' + num(l.clicks) + '</td><td class="num">' + num(l.people) + '</td></tr>'; }, 'No clicks yet.')) +
        section('Details', kv([['Subject', esc(c.subject)], ['Preview text', esc(c.preheader || '')], ['Sender', esc(c.from_name || 'RentCreeb')], ['Reply-to', esc(c.reply_to || '')], ['Created by', c.creator ? name(c.creator) : ''], ['Tracking', c.track !== false ? 'On' : 'Off']])) + '</div>' +
        '<h2 class="section-title">Recipients</h2>' + tabs([['all', 'All'], ['opened', 'Opened'], ['not_opened', 'Not opened'], ['clicked', 'Clicked'], ['unsubscribed', 'Unsubscribed'], ['bounced', 'Bounced'], ['failed', 'Failed']], tab, function (t) { return '/mail-campaigns/' + id + '?r=' + t; }) + '<div id="rcpts"><div class="spinner">Loading…</div></div>');
      $$('.tabs .tab').forEach(function (a) { a.onclick = function (e) { e.preventDefault(); tab = a.getAttribute('href').split('r=')[1]; render(); }; });
      var p = { page: 1, limit: 50 };
      if (['opened', 'not_opened', 'clicked', 'unsubscribed'].indexOf(tab) >= 0) p.engaged = tab; else if (tab !== 'all') p.status = tab;
      api('/admin/mailing/campaigns/' + id + '/recipients' + qs(p)).then(function (rj) {
        var el = $('#rcpts'); if (!el) return;
        el.innerHTML = '<div class="card">' + table(['Email', 'Status', 'Sent', 'Opened', 'Clicked'], rj.recipients, function (x) {
          return '<tr class="click" data-go="#/mail-contacts/' + esc(x.contact_id) + '"><td>' + esc(x.email) + (x.error ? '<div class="faint">' + esc(x.error) + '</div>' : '') + '</td><td>' + statusBadge(x.unsubscribed_at ? 'unsubscribed' : x.status) + '</td><td class="num">' + when(x.sent_at) + '</td>' +
            '<td class="num">' + (x.opened_at ? when(x.opened_at) + (x.open_count > 1 ? ' (' + x.open_count + '×)' : '') : '—') + '</td><td class="num">' + (x.clicked_at ? x.click_count + ' click' + (x.click_count > 1 ? 's' : '') : '—') + '</td></tr>';
        }, 'Nobody here.') + (rj.total > 50 ? '<div class="faint" style="padding-top:8px">Showing 50 of ' + num(rj.total) + '. Export for the full list.</div>' : '') + '</div>';
        bindGo();
      }).catch(function (e) { var el = $('#rcpts'); if (el) el.innerHTML = '<div class="err">' + esc(e.message) + '</div>'; });
      var step = function (a, msg) { return function () { act(post('/admin/mailing/campaigns/' + id + '/' + a), msg); }; };
      on('r-pause', step('pause', 'Paused')); on('r-resume', step('resume', 'Resumed'));
      on('r-cancel', function () { form({ title: 'Cancel the rest?', body: 'People who already got it keep it; nobody else will.', confirm: 'Cancel the rest', danger: true }).then(function (v) { if (v) step('cancel', 'Cancelled')(); }); });
      on('r-dup', function () { post('/admin/mailing/campaigns/' + id + '/duplicate').then(function (d) { toast('Copy created'); location.hash = '#/mail-campaigns/' + d.campaign.id; }).catch(function (e) { toast(e.message, true); }); });
      on('r-csv', function () { download('/admin/mailing/campaigns/' + id + '/recipients.csv', 'campaign-recipients.csv'); });
      on('r-view', function () {
        post('/admin/mailing/preview', { kind: c.kind, subject: c.subject, preheader: c.preheader, html: c.html, from_name: c.from_name }).then(function (p) {
          form({ title: p.subject, html: '<iframe class="preview tall" sandbox="" title="Email" id="v-frame"></iframe>', wide: true, confirm: false });
          $('#v-frame').srcdoc = p.html;
        }).catch(function (e) { toast(e.message, true); });
      });
    };
    render();
    if (c.status === 'sending') pageTimer = setInterval(function () {
      if (document.visibilityState !== 'visible' || $('#modal-root').innerHTML) return;
      api('/admin/mailing/campaigns/' + id).then(function (n) { j = n; c = n.campaign; s = n.stats || {}; done = s.total ? Math.round(((s.total - s.queued) / s.total) * 100) : 100; render(); if (c.status !== 'sending') stopPage(); }).catch(function () {});
    }, 8000);
  }

  // ── contacts ──
  PAGES['mail-contacts'] = function (r) {
    if (r.path[1]) return contactPage(r.path[1]);
    var page = Number(r.q.page || 1);
    shell('mail-contacts', 'Contacts', 'Everyone you can email. App users are added automatically.',
      '<button class="btn" id="mc-sync">Sync app users</button><button class="btn" id="mc-export">Export CSV</button><button class="btn" id="mc-import">Import CSV</button><button class="btn primary" id="mc-add">Add contact</button>');
    Promise.all([api('/admin/mailing/contacts' + qs({ q: r.q.q, status: r.q.status, source: r.q.source, listId: r.q.listId, tag: r.q.tag, page: page, limit: PAGE })), api('/admin/mailing/lists')]).then(function (res) {
      var j = res[0]; var lists = res[1].lists; var listName = {}; lists.forEach(function (l) { listName[l.id] = l.name; });
      var sel = function (nm, opts, cur) { return '<select class="input" name="' + nm + '">' + opts.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (String(cur || '') === o[0] ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select>'; };
      view('<form class="row" id="mcf" style="margin-bottom:12px"><input class="input" name="q" placeholder="Search email or name" value="' + esc(r.q.q || '') + '">' +
        sel('status', [['', 'Any status'], ['subscribed', 'Subscribed'], ['unsubscribed', 'Unsubscribed'], ['pending', 'Waiting to confirm'], ['bounced', 'Bounced'], ['complained', 'Spam complaint']], r.q.status) +
        sel('source', [['', 'Any source'], ['app_users', 'App users'], ['manual', 'Added by hand'], ['import', 'Imported'], ['signup_form', 'Sign-up form']], r.q.source) +
        sel('listId', [['', 'Any list']].concat(lists.map(function (l) { return [l.id, l.name]; })), r.q.listId) +
        '<input class="input" name="tag" placeholder="Tag" value="' + esc(r.q.tag || '') + '" style="max-width:130px"><button class="btn">Filter</button></form>' +
        '<div class="card"><div class="row bulk" id="bulk" hidden><b id="bulk-n"></b><select class="input sm" id="bulk-act"><option value="">Do with selected…</option><option value="add_to_list">Add to list</option><option value="remove_from_list">Remove from list</option><option value="add_tag">Add tag</option><option value="remove_tag">Remove tag</option><option value="unsubscribe">Unsubscribe</option><option value="resubscribe">Resubscribe</option><option value="delete">Delete permanently</option></select></div>' +
        table(['<input type="checkbox" id="ck-all" aria-label="Select all">', 'Contact', 'Status', 'Lists', 'Tags', 'Added'], j.contacts, function (x) {
          var mem = (x.members || []).filter(function (m) { return m.status === 'subscribed'; }).map(function (m) { return esc(listName[m.list_id] || ''); }).filter(Boolean).join(', ');
          return '<tr><td><input type="checkbox" class="ck" value="' + esc(x.id) + '" aria-label="Select"></td><td class="click" data-go="#/mail-contacts/' + esc(x.id) + '"><b>' + esc(x.email) + '</b><div class="faint">' + esc([x.first_name, x.last_name].filter(Boolean).join(' ')) + (x.user_id ? ' ' + badge('app user', 'grey') : '') + '</div></td>' +
            '<td>' + statusBadge(x.status) + '</td><td class="faint">' + (mem || '—') + '</td><td>' + (x.tags || []).map(function (t) { return badge(t, 'grey'); }).join(' ') + '</td><td class="num">' + day(x.created_at) + '</td></tr>';
        }, 'No contacts match. Use “Sync app users” to add everyone with an account.').replace('<th>&lt;input type=&quot;checkbox&quot; id=&quot;ck-all&quot; aria-label=&quot;Select all&quot;&gt;</th>', '<th><input type="checkbox" id="ck-all" aria-label="Select all"></th>') + '</div>' + pager(page, j.total, r.raw));
      bindGo();
      $('#mcf').onsubmit = function (e) { e.preventDefault(); var x = e.target; location.hash = '#/mail-contacts' + qs({ q: x.q.value.trim(), status: x.status.value, source: x.source.value, listId: x.listId.value, tag: x.tag.value.trim() }); };
      var picked = function () { return $$('.ck:checked').map(function (x) { return x.value; }); };
      var upd = function () { var n = picked().length; $('#bulk').hidden = !n; $('#bulk-n').textContent = n + ' selected'; };
      $$('.ck').forEach(function (x) { x.onchange = upd; });
      var all = $('#ck-all'); if (all) all.onchange = function () { $$('.ck').forEach(function (x) { x.checked = all.checked; }); upd(); };
      $('#bulk-act').onchange = function (e) {
        var a = e.target.value; e.target.value = ''; if (!a) return; var ids = picked();
        var fields = a === 'add_to_list' || a === 'remove_from_list' ? [{ name: 'listId', label: 'List', type: 'select', options: lists.map(function (l) { return [l.id, l.name]; }), required: true }] : a === 'add_tag' || a === 'remove_tag' ? [{ name: 'tag', label: 'Tag', required: true }] : [];
        if (fields.length && fields[0].options && !lists.length) { toast('Create a list first', true); return; }
        form({ title: label(a) + ' (' + ids.length + ')', body: a === 'delete' ? 'Contacts and their email history are erased. App users come back on the next sync.' : '', fields: fields, confirm: 'Apply', danger: a === 'delete' || a === 'unsubscribe' }).then(function (v) {
          if (v) act(post('/admin/mailing/contacts/bulk', Object.assign({ ids: ids, action: a }, v)), 'Done');
        });
      };
      on('mc-sync', function () { post('/admin/mailing/sync-users').then(function (o) { toast(num(o.added) + ' added, ' + num(o.linked) + ' linked (' + num(o.users) + ' app users)'); route(); }).catch(function (e) { toast(e.message, true); }); });
      on('mc-export', function () { download('/admin/mailing/contacts.csv' + qs({ status: r.q.status }), 'contacts.csv'); });
      on('mc-add', function () {
        form({ title: 'Add contact', body: 'Only add people who agreed to hear from RentCreeb.', fields: [{ name: 'email', label: 'Email', type: 'email', required: true }, { name: 'first_name', label: 'First name' }, { name: 'last_name', label: 'Last name' },
          { name: 'tags', label: 'Tags (comma separated)' }].concat(lists.length ? [{ name: 'listIds', label: 'Add to lists', type: 'checks', options: lists.map(function (l) { return [l.id, l.name]; }) }] : []), confirm: 'Add' })
          .then(function (v) { if (v) act(post('/admin/mailing/contacts', v), 'Contact added'); });
      });
      on('mc-import', function () { importDialog(lists); });
    }).catch(mailFail);
  };

  function importDialog(lists) {
    var text = null;
    form({ title: 'Import contacts from CSV', wide: true,
      html: '<p class="muted" style="margin:0">First row must be headers with an <b>email</b> column. Optional: <b>first_name</b>, <b>last_name</b>, <b>tags</b> (separate with ;). Any other column becomes a custom field you can use as <code>{{attributes.column_name}}</code>. Duplicates are merged; unsubscribed, bounced and spam-complaint contacts stay that way.</p>' +
        '<label class="field"><span>CSV file</span><input class="input" type="file" id="imp-file" accept=".csv,text/csv,.txt"></label><div class="faint" id="imp-info"></div>',
      fields: (lists.length ? [{ name: 'listId', label: 'Add everyone to list', type: 'select', options: [['', 'No list']].concat(lists.map(function (l) { return [l.id, l.name]; })) }] : []).concat([
        { name: 'tags', label: 'Tag everyone with (optional)', placeholder: 'e.g. expo-2026' },
        { name: 'status', label: 'Status', type: 'select', options: [['subscribed', 'Subscribed (they already opted in)'], ['pending', 'Needs to confirm (send nothing until they do)']] },
        { name: 'updateExisting', label: 'Update names, tags and fields of existing contacts', type: 'checkbox', value: true },
        { name: 'consent', label: 'I confirm these people agreed to receive emails from RentCreeb', type: 'checkbox' }]), confirm: 'Import' }).then(function (v) {
      if (!v) return;
      if (!text) { toast('Choose a CSV file', true); return; }
      if (!v.consent) { toast('Please confirm consent', true); return; }
      post('/admin/mailing/contacts/import', { csv: text, listId: v.listId || undefined, tags: v.tags, status: v.status, updateExisting: !!v.updateExisting, consent: true }).then(function (o) {
        form({ title: 'Import finished', html: kv([['Added', num(o.added)], ['Updated', num(o.updated)], ['Left as they were', num(o.skipped)], ['Invalid emails', num(o.invalid) + (o.invalidSample.length ? '<div class="faint">' + esc(o.invalidSample.join(', ')) + '</div>' : '')]]), confirm: false }).then(route);
      }).catch(function (e) { toast(e.message, true); });
    });
    setTimeout(function () {
      var f = $('#imp-file'); if (!f) return;
      f.onchange = function () {
        var file = f.files && f.files[0]; if (!file) return;
        if (file.size > 5e6) { toast('File is larger than 5 MB: split it into parts', true); f.value = ''; return; }
        var rd = new FileReader(); rd.onload = function () { text = String(rd.result || ''); var lines = text.split(/\r?\n/).filter(Boolean).length; $('#imp-info').textContent = file.name + ' · about ' + num(Math.max(0, lines - 1)) + ' rows'; }; rd.readAsText(file);
      };
    }, 30);
  }

  function contactPage(id) {
    shell('mail-contacts', 'Contact', '');
    Promise.all([api('/admin/mailing/contacts/' + id), api('/admin/mailing/lists')]).then(function (res) {
      var j = res[0]; var c = j.contact; var lists = res[1].lists;
      var on1 = (c.members || []).filter(function (m) { return m.status === 'subscribed'; });
      shell('mail-contacts', c.email, [c.first_name, c.last_name].filter(Boolean).join(' '));
      var consent = j.profile ? (j.profile.privacy_prefs && j.profile.privacy_prefs.marketing === true ? badge('allows marketing', 'ok') : badge('marketing off in app', 'grey')) : '';
      view('<div class="row" style="margin-bottom:12px"><a class="btn sm" href="#/mail-contacts">← Contacts</a><button class="btn sm" id="ct-edit">Edit</button>' +
        (c.status === 'subscribed' ? '<button class="btn sm ghost-danger" id="ct-unsub">Unsubscribe</button>' : c.status === 'unsubscribed' || c.status === 'pending' ? '<button class="btn sm" id="ct-resub">Resubscribe</button>' : '') +
        '<button class="btn sm ghost-danger" id="ct-del">Delete permanently</button></div><div class="grid cols-2">' +
        section('Details', kv([['Status', statusBadge(c.status) + ' ' + consent], ['App account', j.profile ? userLink(j.profile) + ' · ' + label(j.profile.role) : 'No'], ['Source', label(c.source)], ['Tags', (c.tags || []).map(function (t) { return badge(t, 'grey'); }).join(' ')],
          ['Lists', on1.map(function (m) { return esc(m.list && m.list.name); }).join(', ')], ['Custom fields', Object.keys(c.attributes || {}).map(function (k) { return esc(k) + ': ' + esc(c.attributes[k]); }).join('<br>')],
          ['Added', when(c.created_at)], ['Confirmed', c.confirmed_at ? when(c.confirmed_at) : ''], ['Unsubscribed', c.unsubscribed_at ? when(c.unsubscribed_at) + (c.unsubscribe_reason ? ' · ' + esc(c.unsubscribe_reason) : '') : ''],
          ['Last opened', c.last_opened_at ? when(c.last_opened_at) : ''], ['Last clicked', c.last_clicked_at ? when(c.last_clicked_at) : '']])) +
        section('Email history', table(['Email', 'Status', 'Sent', 'Opened', 'Clicked'], j.sends, function (s) {
          var src = s.campaign ? '<a href="#/mail-campaigns/' + esc(s.campaign.id) + '">' + esc(s.campaign.name) + '</a>' : s.automation ? '<a href="#/mail-automations/' + esc(s.automation.id) + '">' + esc(s.automation.name) + '</a> ' + badge('automation', 'grey') : '—';
          return '<tr><td>' + src + (s.error ? '<div class="faint">' + esc(s.error) + '</div>' : '') + '</td><td>' + statusBadge(s.status) + '</td><td class="num">' + when(s.sent_at) + '</td><td class="num">' + (s.opened_at ? ago(s.opened_at) : '—') + '</td><td class="num">' + (s.clicked_at ? ago(s.clicked_at) : '—') + '</td></tr>';
        }, 'Nothing sent yet.')) + '</div>');
      on('ct-edit', function () {
        form({ title: 'Edit contact', fields: [{ name: 'first_name', label: 'First name', value: c.first_name }, { name: 'last_name', label: 'Last name', value: c.last_name }, { name: 'tags', label: 'Tags (comma separated)', value: (c.tags || []).join(', ') },
          { name: 'attrs', label: 'Custom fields (one per line: name = value)', type: 'textarea', value: Object.keys(c.attributes || {}).map(function (k) { return k + ' = ' + c.attributes[k]; }).join('\n') }].concat(lists.length ? [{ name: 'lists', label: 'Lists', type: 'checks', options: lists.map(function (l) { return [l.id, l.name]; }), value: on1.map(function (m) { return m.list_id; }) }] : []), confirm: 'Save' })
          .then(function (v) {
            if (!v) return;
            var attributes = {}; String(v.attrs || '').split('\n').forEach(function (ln) { var i = ln.indexOf('='); if (i > 0) { var k = ln.slice(0, i).trim().toLowerCase().replace(/\s+/g, '_'); if (k) attributes[k] = ln.slice(i + 1).trim(); } });
            var was = on1.map(function (m) { return m.list_id; }); var now = v.lists || was;
            var jobs = [api('/admin/mailing/contacts/' + id, { method: 'PATCH', body: { first_name: v.first_name || null, last_name: v.last_name || null, tags: v.tags || '', attributes: attributes } })];
            now.filter(function (x) { return was.indexOf(x) < 0; }).forEach(function (l) { jobs.push(post('/admin/mailing/contacts/bulk', { ids: [id], action: 'add_to_list', listId: l })); });
            was.filter(function (x) { return now.indexOf(x) < 0; }).forEach(function (l) { jobs.push(post('/admin/mailing/contacts/bulk', { ids: [id], action: 'remove_from_list', listId: l })); });
            act(Promise.all(jobs), 'Saved');
          });
      });
      on('ct-unsub', function () { act(api('/admin/mailing/contacts/' + id, { method: 'PATCH', body: { status: 'unsubscribed' } }), 'Unsubscribed'); });
      on('ct-resub', function () { form({ title: 'Resubscribe?', body: 'Only do this if they asked to be subscribed again.', confirm: 'Resubscribe' }).then(function (v) { if (v) act(api('/admin/mailing/contacts/' + id, { method: 'PATCH', body: { status: 'subscribed' } }), 'Subscribed'); }); });
      on('ct-del', function () { form({ title: 'Delete ' + c.email + '?', body: 'Erases the contact and their email history (for data-deletion requests).', confirm: 'Delete', danger: true }).then(function (v) { if (v) api('/admin/mailing/contacts/' + id, { method: 'DELETE' }).then(function () { toast('Deleted'); location.hash = '#/mail-contacts'; }).catch(function (e) { toast(e.message, true); }); }); });
    }).catch(mailFail);
  }

  // ── lists & sign-up form ──
  PAGES['mail-lists'] = function () {
    shell('mail-lists', 'Lists & sign-up form', 'Group contacts, and let people join from your website.', '<button class="btn primary" id="ml-add">New list</button>');
    var listForm = function (l) {
      l = l || {};
      return form({ title: l.id ? 'Edit list' : 'New list', fields: [{ name: 'name', label: 'Name', value: l.name, required: true }, { name: 'description', label: 'Description (shown on the preferences page)', type: 'textarea', value: l.description },
        { name: 'is_public', label: 'Public: people can join it from the sign-up form and choose it on their preferences page', type: 'checkbox', value: !!l.is_public },
        { name: 'double_opt_in', label: 'Double opt-in: sign-ups must confirm by email first (recommended)', type: 'checkbox', value: l.double_opt_in !== false }], confirm: 'Save' });
    };
    api('/admin/mailing/lists').then(function (j) {
      view('<div class="card">' + table(['List', 'Subscribers', 'Visibility', ''], j.lists, function (l) {
        return '<tr><td><b>' + esc(l.name) + '</b><div class="faint">' + esc(l.description || '') + '</div></td><td class="num"><a href="#/mail-contacts?listId=' + esc(l.id) + '">' + num(l.members) + '</a></td>' +
          '<td>' + (l.is_public ? badge('public', 'ok') : badge('private', 'grey')) + (l.double_opt_in ? ' ' + badge('double opt-in', 'grey') : '') + '</td>' +
          '<td><div class="row" style="justify-content:flex-end">' + (l.is_public ? '<button class="btn sm" data-embed="' + esc(l.id) + '">Sign-up form code</button>' : '') + '<button class="btn sm" data-edit="' + esc(l.id) + '">Edit</button><button class="btn sm ghost-danger" data-del="' + esc(l.id) + '">Delete</button></div></td></tr>';
      }, 'No lists yet. Lists are optional: you can always email everyone or filter by role and tags.') + '</div>' +
        '<div class="card stack" style="margin-top:14px"><h3>Sign-up form for your website</h3><p class="muted" style="margin:0">Paste this anywhere on rentcreeb.com. New sign-ups confirm by email, then join as subscribed contacts (and the list, if you pick a public one).</p>' +
        '<textarea class="input code" readonly rows="9" id="embed-any">' + esc(embedCode(null)) + '</textarea></div>');
      on('ml-add', function () { listForm().then(function (v) { if (v) act(post('/admin/mailing/lists', Object.assign(v, { is_public: !!v.is_public, double_opt_in: !!v.double_opt_in })), 'List created'); }); });
      bind('[data-edit]', function (id) { var l = j.lists.filter(function (x) { return x.id === id; })[0]; listForm(l).then(function (v) { if (v) act(api('/admin/mailing/lists/' + id, { method: 'PATCH', body: Object.assign(v, { is_public: !!v.is_public, double_opt_in: !!v.double_opt_in }) }), 'Saved'); }); });
      bind('[data-del]', function (id) { form({ title: 'Delete this list?', body: 'Contacts stay; they are just no longer grouped in this list.', confirm: 'Delete', danger: true }).then(function (v) { if (v) act(api('/admin/mailing/lists/' + id, { method: 'DELETE' }), 'Deleted'); }); });
      bind('[data-embed]', function (id) { form({ title: 'Sign-up form code', html: '<textarea class="input code" readonly rows="10">' + esc(embedCode(id)) + '</textarea>', wide: true, confirm: false }); });
    }).catch(mailFail);
  };
  function embedCode(listId) {
    return '<form action="' + location.origin + '/mail/subscribe" method="post">\n' + (listId ? '  <input type="hidden" name="listId" value="' + listId + '">\n' : '') +
      '  <input type="text" name="firstName" placeholder="First name">\n  <input type="email" name="email" placeholder="Email address" required>\n' +
      '  <input type="text" name="company" style="display:none" tabindex="-1" autocomplete="off">\n  <button type="submit">Subscribe</button>\n</form>';
  }

  // ── templates ──
  function tplKind(t) { return splitDesign(t && t.html).design.kind === 'service' ? 'service' : 'marketing'; }
  function campaignFromTemplate(t) {
    return post('/admin/mailing/campaigns', { name: t.name, subject: t.subject, preheader: t.preheader, html: t.html, kind: tplKind(t) })
      .then(function (c) { location.hash = '#/mail-campaigns/' + c.campaign.id; }).catch(function (e) { toast(e.message, true); });
  }
  function previewTemplate(t) {
    api('/admin/mailing/preview', { method: 'POST', body: { kind: tplKind(t), subject: t.subject, preheader: t.preheader, html: t.html }, keepCache: true }).then(function (p) {
      form({ title: p.subject, html: '<iframe class="preview tall" sandbox="" title="Preview" id="v-frame"></iframe>', wide: true, confirm: false }); $('#v-frame').srcdoc = p.html;
    }).catch(function (e) { toast(e.message, true); });
  }
  PAGES['mail-templates'] = function (r) {
    if (r.path[1]) return templatePage(r.path[1]);
    var filter = r.q.q || '';
    shell('mail-templates', 'Templates', 'Reusable email designs. Load one into a campaign or automation.', '<span id="mt-st"></span><a class="btn primary" href="#/mail-templates/new">New template</a>');
    api('/admin/mailing/templates').then(function (j) {
      var miss = j.startersMissing || [];
      $('#mt-st').outerHTML = miss.length ? '<button class="btn" id="mt-starters" title="' + esc(miss.join(', ')) + '">Add ' + miss.length + ' starter template' + (miss.length === 1 ? '' : 's') + '</button>' : '';
      var byId = function (id) { return j.templates.filter(function (x) { return x.id === id; })[0]; };
      var rows = function () {
        var t = filter.trim().toLowerCase();
        return j.templates.filter(function (x) { return !t || (x.name + ' ' + (x.subject || '')).toLowerCase().indexOf(t) >= 0; });
      };
      var bindRows = function () {
        bind('[data-del]', function (id) { form({ title: 'Delete “' + byId(id).name + '”?', body: 'Campaigns already made from it keep their content.', confirm: 'Delete', danger: true }).then(function (v) { if (v) act(api('/admin/mailing/templates/' + id, { method: 'DELETE' }), 'Deleted'); }); });
        bind('[data-prev]', function (id) { previewTemplate(byId(id)); });
        bind('[data-use]', function (id) { campaignFromTemplate(byId(id)); });
        bind('[data-dup]', function (id) { var t = byId(id); act(post('/admin/mailing/templates', { name: (t.name + ' (copy)').slice(0, 120), subject: t.subject, preheader: t.preheader, html: t.html }), 'Copy created'); });
      };
      var paint = function () {
        $('#mt-table').innerHTML = table(['Template', 'Subject', 'Type', 'Updated', ''], rows(), function (t) {
          return '<tr><td class="click" data-go="#/mail-templates/' + esc(t.id) + '"><b>' + esc(t.name) + '</b></td><td class="clamp">' + esc(t.subject || '') + '</td><td>' + badge(tplKind(t), tplKind(t) === 'service' ? 'grey' : '') + '</td><td class="num">' + ago(t.updated_at) + '</td>' +
            '<td><div class="row" style="justify-content:flex-end"><button class="btn sm" data-prev="' + esc(t.id) + '">Preview</button><button class="btn sm" data-use="' + esc(t.id) + '">Use in campaign</button>' +
            '<a class="btn sm" href="#/mail-templates/' + esc(t.id) + '">Edit</a><button class="btn sm" data-dup="' + esc(t.id) + '">Duplicate</button><button class="btn sm ghost-danger" data-del="' + esc(t.id) + '">Delete</button></div></td></tr>';
        }, filter ? 'No templates match “' + filter + '”.' : 'No templates yet. Press “Add starter templates” for ready-made emails, save one from the campaign editor, or create one here.');
        bindGo(); bindRows();
      };
      view('<div class="row" style="margin-bottom:12px"><input class="input" id="mt-q" placeholder="Search templates by name or subject" value="' + esc(filter) + '" style="max-width:340px"><span class="faint">' + num(j.templates.length) + ' templates</span></div><div class="card" id="mt-table"></div>');
      paint();
      $('#mt-q').oninput = function (e) { filter = e.target.value; paint(); history.replaceState(null, '', '#/mail-templates' + qs({ q: filter.trim() })); };
      on('mt-starters', function () {
        post('/admin/mailing/templates/starters').then(function (o) { toast(o.added ? 'Added ' + o.added + ' starter template' + (o.added === 1 ? '' : 's') : 'All starter templates are already here'); route(); }).catch(function (e) { toast(e.message, true); });
      });
    }).catch(mailFail);
  };
  function templatePage(id) {
    shell('mail-templates', id === 'new' ? 'New template' : 'Template', '');
    (id === 'new' ? Promise.resolve({ templates: [] }) : api('/admin/mailing/templates')).then(function (j) {
      var t = id === 'new' ? { name: '', subject: '', preheader: '', html: STARTER } : j.templates.filter(function (x) { return x.id === id; })[0];
      if (!t) return view('<div class="err">Template not found. It may have been deleted.</div>');
      shell('mail-templates', id === 'new' ? 'New template' : t.name, 'Ctrl+S saves. Changes don’t affect campaigns already made from it.');
      view('<div class="row" style="margin-bottom:12px"><a class="btn sm" href="#/mail-templates">← Templates</a>' + (id !== 'new' ? '<button class="btn sm" id="tp-use">Use in campaign</button><button class="btn sm" id="tp-dup">Duplicate</button><button class="btn sm ghost-danger" id="tp-del">Delete</button>' : '') + '</div>' +
        '<div class="card stack"><div class="grid cols-2 tight"><label class="field"><span>Template name</span><input class="input" id="tp-name" maxlength="120" value="' + esc(t.name) + '" placeholder="e.g. Monthly newsletter"></label>' +
        '<label class="field"><span>Type</span><select class="input" id="tp-kind"><option value="marketing">Marketing (with unsubscribe footer)</option><option value="service"' + (tplKind(t) === 'service' ? ' selected' : '') + '>Service (campaigns from it start as service emails)</option></select></label></div></div>' +
        section('Content', contentEditor(t, { sender: false })) +
        '<div class="card row between sticky-bar"><span class="faint" id="tp-saved"></span><div class="row"><button class="btn" id="tp-test">Send test</button><button class="btn primary" id="tp-save">Save template</button></div></div>');
      var kindOf = function () { return $('#tp-kind').value; };
      var body = function () {
        var c = readContent(); var parts = splitDesign(c.html);
        if (kindOf() === 'service') parts.design.kind = 'service'; else delete parts.design.kind;
        return { name: $('#tp-name').value.trim(), subject: c.subject, preheader: c.preheader, html: joinDesign(parts.design, parts.body) };
      };
      var save = function () {
        var b = body(); if (!b.name) { toast('Give the template a name', true); $('#tp-name').focus(); return; }
        (id === 'new' ? post('/admin/mailing/templates', b) : api('/admin/mailing/templates/' + id, { method: 'PATCH', body: b })).then(function (x) {
          ED.dirty = false; toast('Template saved'); var el = $('#tp-saved'); if (el) el.textContent = 'Saved ' + new Date().toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' });
          if (id === 'new') location.hash = '#/mail-templates/' + x.template.id;
        }).catch(function (e) { toast(e.message, true); });
      };
      var refresh = bindEditor(kindOf, { onSave: save });
      $('#tp-kind').onchange = function () { ED.dirty = true; refresh(); };
      $('#tp-name').oninput = function () { ED.dirty = true; };
      on('tp-save', save);
      on('tp-test', function () {
        form({ title: 'Send a test', fields: [{ name: 'to', label: 'Send to (up to 5, comma separated)', value: me.email || '', required: true }], confirm: 'Send test' }).then(function (v) {
          if (v) post('/admin/mailing/test', Object.assign(readContent(), { kind: kindOf(), to: splitTags(v.to).slice(0, 5) })).then(function () { toast('Test sent'); }).catch(function (e) { toast(e.message, true); });
        });
      });
      on('tp-use', function () { campaignFromTemplate(Object.assign({}, t, body())); });
      on('tp-dup', function () { var b = body(); post('/admin/mailing/templates', Object.assign(b, { name: (b.name + ' (copy)').slice(0, 120) })).then(function (x) { toast('Copy created'); location.hash = '#/mail-templates/' + x.template.id; }).catch(function (e) { toast(e.message, true); }); });
      on('tp-del', function () { form({ title: 'Delete this template?', confirm: 'Delete', danger: true }).then(function (v) { if (v) api('/admin/mailing/templates/' + id, { method: 'DELETE' }).then(function () { ED.dirty = false; toast('Deleted'); location.hash = '#/mail-templates'; }).catch(function (e) { toast(e.message, true); }); }); });
    }).catch(mailFail);
  }

  // ── automations ──
  var TRIGGERS = [['user_signup', 'Someone creates a RentCreeb account'], ['contact_added', 'A new outside contact is added (import, sign-up form, by hand)'], ['list_joined', 'Someone joins a list'], ['waitlist_joined', 'Someone joins the waitlist on the website (sent the moment they sign up)']];
  function delayText(h) { return !h ? 'straight away' : h % 24 ? h + ' hour' + (h > 1 ? 's' : '') + ' later' : h / 24 + ' day' + (h > 24 ? 's' : '') + ' later'; }
  PAGES['mail-automations'] = function (r) {
    if (r.path[1]) return automationPage(r.path[1]);
    shell('mail-automations', 'Automations', 'Emails that send themselves: welcome series, onboarding tips, follow-ups.', '<a class="btn primary" href="#/mail-automations/new">New automation</a>');
    api('/admin/mailing/automations').then(function (j) {
      var trig = {}; TRIGGERS.forEach(function (t) { trig[t[0]] = t[1]; });
      view('<div class="card">' + table(['Automation', 'When', 'Sent', 'Opened', 'Status', ''], j.automations, function (a) {
        return '<tr><td class="click" data-go="#/mail-automations/' + esc(a.id) + '"><b>' + esc(a.name) + '</b><div class="faint">' + esc(a.subject) + '</div></td>' +
          '<td>' + esc(trig[a.trigger] || a.trigger) + (a.list ? ' (' + esc(a.list.name) + ')' : '') + (a.roles && a.roles.length ? '<div class="faint">' + esc(a.roles.join(', ')) + '</div>' : '') + '<div class="faint">' + esc(delayText(a.delay_hours)) + '</div></td>' +
          '<td class="num">' + num(a.stats.sent) + (a.stats.queued ? '<div class="faint">' + num(a.stats.queued) + ' waiting</div>' : '') + '</td><td class="num">' + pct(a.stats.openRate) + '</td>' +
          '<td>' + (a.active ? badge('running', 'ok') : badge('off', 'grey')) + '</td><td><button class="btn sm' + (a.active ? '' : ' primary') + '" data-tog="' + esc(a.id) + '" data-on="' + (a.active ? '1' : '') + '">' + (a.active ? 'Switch off' : 'Switch on') + '</button></td></tr>';
      }, 'No automations yet. A welcome email for new accounts is a good first one.') + '</div><p class="faint">Automations only reach people who trigger them after they are switched on. Chain several (e.g. day 0, day 3, day 7) for a series.</p>');
      bindGo();
      bind('[data-tog]', function (id, el) { act(api('/admin/mailing/automations/' + id, { method: 'PATCH', body: { active: !el.dataset.on } }), el.dataset.on ? 'Switched off' : 'Running'); });
    }).catch(mailFail);
  };
  function automationPage(id) {
    shell('mail-automations', id === 'new' ? 'New automation' : 'Automation', '');
    Promise.all([id === 'new' ? Promise.resolve(null) : api('/admin/mailing/automations').then(function (j) { return j.automations.filter(function (a) { return a.id === id; })[0] || null; }), api('/admin/mailing/lists'), api('/admin/mailing/status'), api('/admin/mailing/templates').catch(function () { return { templates: [] }; })]).then(function (res) {
      var templates = res[3].templates || [];
      var a = res[0] || { name: 'Welcome email', trigger: 'user_signup', delay_hours: 0, kind: 'marketing', roles: [], subject: 'Welcome to RentCreeb, {{first_name|there}}', html: STARTER };
      if (id !== 'new' && !res[0]) return view('<div class="err">Automation not found.</div>');
      var lists = res[1].lists;
      shell('mail-automations', id === 'new' ? 'New automation' : a.name, a.active ? 'Running. Changes apply to emails not sent yet.' : 'Off');
      var unit = a.delay_hours && a.delay_hours % 24 === 0 ? 'days' : 'hours'; var amount = unit === 'days' ? a.delay_hours / 24 : a.delay_hours;
      view(mailNotReady(res[2].status) + '<div class="row" style="margin-bottom:12px"><a class="btn sm" href="#/mail-automations">← Automations</a>' + (templates.length ? '<button class="btn sm" id="au-tpl">Start from a template…</button>' : '') + (id !== 'new' ? '<button class="btn sm ghost-danger" id="au-del">Delete</button>' : '') + '</div>' +
        '<div class="card stack"><div class="grid cols-2 tight"><label class="field"><span>Name</span><input class="input" id="au-name" value="' + esc(a.name) + '"></label>' +
        '<label class="field"><span>Type</span><select class="input" id="au-kind"><option value="marketing"' + (a.kind === 'marketing' ? ' selected' : '') + '>Marketing (needs consent)</option><option value="service"' + (a.kind === 'service' ? ' selected' : '') + '>Service (account onboarding)</option></select></label>' +
        '<label class="field"><span>Starts when</span><select class="input" id="au-trigger">' + TRIGGERS.map(function (t) { return '<option value="' + t[0] + '"' + (a.trigger === t[0] ? ' selected' : '') + '>' + esc(t[1]) + '</option>'; }).join('') + '</select></label>' +
        '<label class="field" id="au-list-wrap"><span>List</span><select class="input" id="au-list"><option value="">Pick a list</option>' + lists.map(function (l) { return '<option value="' + esc(l.id) + '"' + (a.list_id === l.id ? ' selected' : '') + '>' + esc(l.name) + '</option>'; }).join('') + '</select></label>' +
        '<div class="field"><span>Send it</span><div class="row"><input class="input" id="au-amount" type="number" min="0" max="365" value="' + esc(amount) + '" style="width:90px"><select class="input" id="au-unit"><option value="hours"' + (unit === 'hours' ? ' selected' : '') + '>hours</option><option value="days"' + (unit === 'days' ? ' selected' : '') + '>days</option></select><span class="faint">after it starts (0 = straight away)</span></div></div></div>' +
        '<div class="field" id="au-roles-wrap"><span>Only for these roles <span class="faint">(none = everyone)</span></span><div class="checks">' + ROLE_OPTS.map(function (o) { return '<label class="check"><input type="checkbox" name="au-role" value="' + o[0] + '"' + ((a.roles || []).indexOf(o[0]) >= 0 ? ' checked' : '') + '><span>' + o[1] + '</span></label>'; }).join('') + '</div></div></div>' +
        section('Content', contentEditor(a)) +
        '<div class="card row between sticky-bar"><span class="faint">' + (a.active ? badge('running', 'ok') : badge('off', 'grey')) + '</span><div class="row"><button class="btn" id="au-test">Send test</button><button class="btn" id="au-save">Save</button>' +
        (a.active ? '<button class="btn" id="au-off">Switch off</button>' : '<button class="btn primary" id="au-on">Save &amp; switch on</button>') + '</div></div>');
      var sync = function () { var t = $('#au-trigger').value; $('#au-list-wrap').hidden = t !== 'list_joined'; $('#au-roles-wrap').hidden = t !== 'user_signup'; };
      $('#au-trigger').onchange = sync; sync();
      var kindOf = function () { return $('#au-kind').value; };
      var refresh = bindEditor(kindOf, { onSave: function () { save(); } }); $('#au-kind').onchange = refresh;
      on('au-tpl', function () { templatePicker(templates).then(function (t) { if (t) form({ title: 'Replace the content with “' + t.name + '”?', confirm: 'Use template' }).then(function (v) { if (v) setEditorContent(t); }); }); });
      var body = function () {
        var n = Math.max(0, Number($('#au-amount').value) || 0);
        return Object.assign({ name: $('#au-name').value.trim() || 'Automation', kind: kindOf(), trigger: $('#au-trigger').value, list_id: $('#au-list').value || null,
          roles: $$('input[name="au-role"]:checked').map(function (x) { return x.value; }), delay_hours: Math.round($('#au-unit').value === 'days' ? n * 24 : n) }, readContent());
      };
      var save = function (extra) {
        var b = Object.assign(body(), extra || {});
        var p = id === 'new' ? post('/admin/mailing/automations', b).then(function (j) { return extra && extra.active ? api('/admin/mailing/automations/' + j.automation.id, { method: 'PATCH', body: { active: true } }).then(function () { return j; }) : j; })
          : api('/admin/mailing/automations/' + id, { method: 'PATCH', body: b });
        return p.then(function (j) { ED.dirty = false; toast(extra && extra.active ? 'Saved and running' : 'Saved'); if (id === 'new') location.hash = '#/mail-automations/' + j.automation.id; else route(); }).catch(function (e) { toast(e.message, true); });
      };
      on('au-save', function () { save(); });
      on('au-on', function () { form({ title: 'Switch on?', body: 'People who trigger it from now on get this email ' + delayText(body().delay_hours) + '. Nobody from before is back-sent.', confirm: 'Switch on' }).then(function (v) { if (v) save({ active: true }); }); });
      on('au-off', function () { save({ active: false }); });
      on('au-test', function () {
        form({ title: 'Send a test', fields: [{ name: 'to', label: 'Send to', value: me.email || '', required: true }], confirm: 'Send test' }).then(function (v) {
          if (v) post('/admin/mailing/test', Object.assign(readContent(), { kind: kindOf(), to: splitTags(v.to).slice(0, 5) })).then(function () { toast('Test sent'); }).catch(function (e) { toast(e.message, true); });
        });
      });
      on('au-del', function () { form({ title: 'Delete this automation?', body: 'Its history is deleted too.', confirm: 'Delete', danger: true }).then(function (v) { if (v) api('/admin/mailing/automations/' + id, { method: 'DELETE' }).then(function () { toast('Deleted'); location.hash = '#/mail-automations'; }).catch(function (e) { toast(e.message, true); }); }); });
    }).catch(mailFail);
  }

  // ═════════ Live chat availability (sidebar switch + heartbeat) ═════════
  function paintAvail() {
    var b = $('#avail'); if (!b) return;
    b.className = 'avail' + (agent.available ? ' on' : '');
    b.querySelector('span:last-child').textContent = agent.available ? 'Available for live chats' : 'Away from live chats';
  }
  function setAvailable(on, quiet) {
    agent.available = on; paintAvail();
    return api('/admin/support/me', { method: 'PUT', body: { available: on } }).then(function () { if (!quiet) toast(on ? 'You can now receive chats from the AI Assistant' : 'You won’t get new chats until you switch this back on'); })
      .catch(function (e) { agent.available = !on; paintAvail(); if (!quiet) toast(e.message, true); });
  }
  /** Every minute while the dashboard is open: keeps you "online" and announces chats newly assigned to you. */
  function heartbeat() {
    if (!me) return;
    post('/admin/support/heartbeat').then(function (h) {
      agent.known = true; if (agent.available !== h.available) { agent.available = h.available; paintAvail(); }
      (h.waiting || []).forEach(function (t) {
        if (agent.seen[t.id]) return; agent.seen[t.id] = true;
        if (agent.primed) toast('New chat for you: ' + t.subject);
      });
      agent.primed = true;
      counts.myChats = (h.waiting || []).length;
      var nav = $('.nav[href="#/support"]');
      if (nav) { var b = nav.querySelector('.mine'); if (counts.myChats && !b) nav.insertAdjacentHTML('beforeend', '<span class="badge mine" title="Waiting for you">' + counts.myChats + '</span>'); else if (b) { if (counts.myChats) b.textContent = counts.myChats; else b.remove(); } }
    }).catch(function () {});
  }
  setInterval(function () { if (document.visibilityState === 'visible') heartbeat(); }, 60000);
  setTimeout(heartbeat, 1500);

  /** Transcript of a chat with the AI Assistant (read-only, audited). */
  function showAssistantChat(id) {
    api('/admin/assistant/conversations/' + id).then(function (j) {
      var c = j.conversation;
      var html = '<div class="faint">' + userLink(c.user) + ' · ' + label(c.status) + ' · started ' + when(c.created_at) + '</div><div class="msgs thread">' + j.messages.map(function (m) {
        if (m.role === 'system') return '';
        var meta = m.meta || {}; var bits = [];
        if (meta.tools && meta.tools.length) bits.push('looked up: ' + meta.tools.join(', '));
        if (meta.usage) bits.push((meta.usage.input + meta.usage.output) + ' tokens' + (meta.usage.cacheRead ? ' (' + meta.usage.cacheRead + ' cached)' : ''));
        if (meta.error) bits.push('error: ' + meta.error);
        if (meta.refusal !== undefined) bits.push('declined');
        var acts = (m.actions || []).map(function (a) { return badge('→ ' + a.label, 'grey'); }).join(' ');
        return '<div class="msg' + (m.role === 'user' ? '' : ' right') + '">' + esc(m.content) + (acts ? '<div style="margin-top:6px">' + acts + '</div>' : '') +
          '<div class="meta">' + (m.role === 'user' ? plainName(c.user) : 'Assistant') + ' · ' + when(m.created_at) + (m.feedback === 1 ? ' · 👍' : m.feedback === -1 ? ' · 👎' : '') + (bits.length ? ' · ' + esc(bits.join(' · ')) : '') + '</div></div>';
      }).join('') + '</div>' + (c.ticket_id ? '<p><a href="#/support/' + esc(c.ticket_id) + '">Open the support ticket →</a></p>' : '');
      form({ title: 'AI Assistant chat', html: html, wide: true, confirm: false });
    }).catch(function (e) { toast(e.message, true); });
  }

  // ═════════ AI Assistant ═════════
  PAGES.assistant = function (r) {
    var tab = r.q.tab || 'knowledge';
    shell('assistant', 'AI Assistant', 'The in-app helper: what it knows, how it’s doing, and who it hands chats to.');
    api('/admin/assistant/overview').then(function (o) {
      if (!o.available) return view('<div class="err">Run migration 020_assistant.sql in Supabase to turn on the AI Assistant.</div>');
      var w = o.week;
      var stat = function (n, l) { return '<div class="card stat"><span class="n">' + n + '</span><span class="l">' + esc(l) + '</span></div>'; };
      var rated = w.thumbsUp + w.thumbsDown;
      var head = (!o.configured ? '<div class="alert bad" style="margin-bottom:14px">Add <b>NVIDIA_API_KEY</b> (or <b>ANTHROPIC_API_KEY</b>) to the server environment to switch the assistant on. Until then the app shows “Contact Support” instead.</div>' : '') +
        '<div class="card row between" style="margin-bottom:14px"><div class="row">' + (o.enabled ? badge('Live', 'ok') : badge('Off', 'grey')) +
        '<span class="faint">' + esc(o.provider || '') + ' · ' + esc(o.model) + (o.effort ? ' · effort ' + esc(o.effort) : '') + ' · ' + o.agentsOnline + ' agent' + (o.agentsOnline === 1 ? '' : 's') + ' online for handovers</span></div>' +
        '<button class="btn ' + (o.enabled ? 'ghost-danger' : 'primary') + '" id="as-toggle"' + (o.configured ? '' : ' disabled') + '>' + (o.enabled ? 'Switch off' : 'Switch on') + '</button></div>' +
        '<div class="grid cols-4">' + stat(w.chats, 'Chats, last 7 days') + stat(w.messages, 'Questions asked') + stat(w.handoffs, 'Handed to a person') +
        stat(rated ? Math.round((w.thumbsUp / rated) * 100) + '%' : '—', 'Helpful (' + w.thumbsUp + ' 👍 / ' + w.thumbsDown + ' 👎)') + '</div>' +
        '<div style="margin-top:18px">' + tabs([['knowledge', 'Knowledge', o.articles], ['chats', 'Chats'], ['test', 'Try it'], ['agents', 'Live agents']], tab, function (t) { return '/assistant' + qs({ tab: t }); }) + '</div><div id="as-body"><div class="spinner">Loading…</div></div>';
      view(head);
      on('as-toggle', function () {
        var go = function () { act(api('/admin/assistant/settings', { method: 'PUT', body: { enabled: !o.enabled } }), o.enabled ? 'Assistant switched off' : 'Assistant is on'); };
        if (o.enabled) form({ title: 'Switch off the assistant?', body: 'People will see “Contact Support” instead until you switch it back on.', confirm: 'Switch off', danger: true }).then(function (v) { if (v) go(); }); else go();
      });
      var body = function (html) { var el = $('#as-body'); if (el) el.innerHTML = html; };
      ({ knowledge: knowledgeTab, chats: chatsTab, test: testTab, agents: agentsTab }[tab] || knowledgeTab)(r, body);
    }).catch(fail);
  };

  function knowledgeTab(_r, body) {
    api('/admin/assistant/knowledge').then(function (j) {
      var edit = function (a) {
        a = a || {};
        return form({ title: a.id ? 'Edit knowledge' : 'Add knowledge', wide: true, fields: [
          { name: 'title', label: 'Topic', value: a.title, required: true, placeholder: 'e.g. Christmas holiday support hours' },
          { name: 'body', label: 'What the assistant should know (plain sentences work best, up to 60,000 characters)', type: 'textarea', value: a.body, required: true, placeholder: 'e.g. From 24 Dec to 1 Jan support replies between 9am and 3pm. Payments and escrow keep working as normal.' },
          { name: 'tags', label: 'Tags (optional, comma separated)', value: (a.tags || []).join(', ') },
          { name: 'active', label: 'Active: the assistant uses this now', type: 'checkbox', value: a.active !== false }], confirm: 'Save' })
          .then(function (v) {
            if (!v) return;
            var b = { title: v.title, body: v.body, tags: String(v.tags || '').split(',').map(function (t) { return t.trim(); }).filter(Boolean), active: !!v.active };
            act(a.id ? api('/admin/assistant/knowledge/' + a.id, { method: 'PATCH', body: b }) : post('/admin/assistant/knowledge', b), 'Saved: the assistant uses it within a minute');
          });
      };
      body('<div class="card stack"><div class="row between"><div><h3>Team knowledge</h3><p class="faint" style="margin:4px 0 0">Announcements, policy changes, promos and fixes for wrong answers. The assistant reads these on every chat and they override its built-in guide. No app update needed.</p></div><button class="btn primary" id="kn-add">Add knowledge</button></div>' +
        table(['Topic', 'Status', 'Updated', ''], j.articles, function (a) {
          return '<tr><td><b>' + esc(a.title) + '</b><div class="faint clamp">' + esc(a.body) + '</div>' + (a.tags || []).map(function (t) { return badge(t, 'grey'); }).join(' ') + '</td><td>' + (a.active ? badge('active', 'ok') : badge('off', 'grey')) + '</td>' +
            '<td class="num">' + ago(a.updated_at) + (a.editor ? '<div class="faint">' + name(a.editor) + '</div>' : '') + '</td><td><div class="row" style="justify-content:flex-end"><button class="btn sm" data-ed="' + esc(a.id) + '">Edit</button><button class="btn sm ghost-danger" data-del="' + esc(a.id) + '">Delete</button></div></td></tr>';
        }, 'Nothing yet. The assistant already knows the app from its built-in guide, the FAQ and live settings; add notes here for anything new.') + '</div>' +
        '<div class="card stack" style="margin-top:14px"><h3>How the assistant stays up to date</h3><ul class="muted" style="margin:0;padding-left:18px;line-height:1.7">' +
        '<li><b>Live every chat:</b> fees, cancellation rules, plans and prices, the app banner and maintenance mode, and the person’s own bookings, rent, payments and listings.</li>' +
        '<li><b>From the app itself:</b> the FAQ, support hours, listing options and screens, refreshed by <code>npm run assistant:sync</code> (runs automatically before starting or publishing the app).</li>' +
        '<li><b>Product guide:</b> <code>backend/assistant/knowledge.md</code>, updated with the code when a feature changes.</li>' +
        '<li><b>Team knowledge (this page):</b> anything else, instantly.</li></ul></div>');
      on('kn-add', function () { edit(); });
      bind('[data-ed]', function (id) { edit(j.articles.filter(function (a) { return a.id === id; })[0]); });
      bind('[data-del]', function (id) { form({ title: 'Delete this knowledge?', confirm: 'Delete', danger: true }).then(function (v) { if (v) act(api('/admin/assistant/knowledge/' + id, { method: 'DELETE' }), 'Deleted'); }); });
    }).catch(function (e) { body('<div class="err">' + esc(e.message) + '</div>'); });
  }

  function chatsTab(r, body) {
    var filter = r.q.filter || 'all'; var page = Number(r.q.page || 1);
    api('/admin/assistant/conversations' + qs({ filter: filter, page: page, limit: PAGE })).then(function (j) {
      body('<div class="row" style="margin-bottom:10px">' + [['all', 'All chats'], ['handed_off', 'Handed to a person'], ['disliked', 'Marked not helpful']].map(function (f) {
        return '<a class="btn sm' + (filter === f[0] ? ' primary' : '') + '" href="#/assistant' + qs({ tab: 'chats', filter: f[0] }) + '">' + f[1] + '</a>'; }).join('') + '</div>' +
        '<div class="card">' + table(['Person', 'Started with', 'Status', 'Last activity'], j.conversations, function (c) {
          return '<tr class="click" data-chat="' + esc(c.id) + '"><td>' + name(c.user) + '<div class="faint">' + label(c.user && c.user.role) + '</div></td><td class="clamp">' + esc(c.title || '') + '</td><td>' + statusBadge(c.status === 'handed_off' ? 'assigned' : c.status) + '</td><td class="num">' + ago(c.updated_at) + '</td></tr>';
        }, 'No chats yet.') + '</div>' + pager(page, j.total, r.raw));
      bind('[data-chat]', function (id) { showAssistantChat(id); });
    }).catch(function (e) { body('<div class="err">' + esc(e.message) + '</div>'); });
  }

  function testTab(_r, body) {
    var history = [];
    body('<div class="card stack"><div class="row between"><h3>Try the assistant</h3><div class="row"><label class="faint">Answer as a</label><select class="input sm" id="tt-role">' +
      ROLE_OPTS.filter(function (o) { return o[0] !== 'admin'; }).map(function (o) { return '<option value="' + o[0] + '">' + o[1].replace(/s$/, '') + '</option>'; }).join('') + '</select><button class="btn sm" id="tt-clear">Clear</button></div></div>' +
      '<p class="faint" style="margin:0">Nothing is saved or sent to users. Questions about “my” bookings, rent etc. use your own admin account’s data. Use this to check a new knowledge note.</p>' +
      '<div class="msgs thread" id="tt-log"><div class="empty">Ask something a user might ask.</div></div>' +
      '<form class="row" id="tt-form"><input class="input" id="tt-q" style="flex:1" placeholder="e.g. How do refunds work if the agent doesn’t show up?"><button class="btn primary">Ask</button></form></div>');
    var log = $('#tt-log');
    var add = function (role, html) { if (!history.length && log.querySelector('.empty')) log.innerHTML = ''; log.insertAdjacentHTML('beforeend', '<div class="msg' + (role === 'user' ? '' : ' right') + '">' + html + '</div>'); log.scrollTop = log.scrollHeight; };
    on('tt-clear', function () { history = []; log.innerHTML = '<div class="empty">Ask something a user might ask.</div>'; });
    $('#tt-form').onsubmit = function (e) {
      e.preventDefault(); var q = $('#tt-q').value.trim(); if (!q) return;
      add('user', esc(q)); $('#tt-q').value = ''; var btn = $('#tt-form button'); btn.disabled = true; btn.textContent = 'Thinking…';
      post('/admin/assistant/test', { text: q, asRole: $('#tt-role').value, history: history }).then(function (res) {
        history.push({ role: 'user', content: q }, { role: 'assistant', content: res.reply }); history = history.slice(-20);
        var meta = res.meta || {};
        add('assistant', esc(res.reply) + ((res.actions || []).length ? '<div style="margin-top:6px">' + res.actions.map(function (a) { return badge('→ ' + a.label + ' (' + a.screen + ')', 'grey'); }).join(' ') + '</div>' : '') +
          (res.handoff ? '<div style="margin-top:6px">' + badge('would hand over: ' + res.handoff.reason, 'warn') + '</div>' : '') +
          '<div class="meta">' + esc([(meta.tools || []).length ? 'looked up ' + meta.tools.join(', ') : 'no lookups', meta.usage ? (meta.usage.input + meta.usage.output) + ' tokens, ' + (meta.usage.cacheRead || 0) + ' from cache' : '', meta.error ? 'error: ' + meta.error : ''].filter(Boolean).join(' · ')) + '</div>');
      }).catch(function (err) { add('assistant', '<span style="color:var(--danger)">' + esc(err.message) + '</span>'); })
        .then(function () { btn.disabled = false; btn.textContent = 'Ask'; });
    };
  }

  function agentsTab(_r, body) {
    api('/admin/support/agents').then(function (j) {
      body('<div class="card stack"><div><h3>Who takes chats from the assistant</h3><p class="faint" style="margin:4px 0 0">When someone asks for a person, the chat goes to the available admin with the fewest open chats (and under their limit). Available = the sidebar switch is on and their dashboard is open. If nobody is available, it waits in Support → Unassigned and the support email is alerted.</p></div>' +
        table(['Admin', 'Status', 'Open chats', 'Limit', ''], j.agents, function (a) {
          var st = a.available && a.online ? badge('available', 'ok') : a.available ? badge('available, dashboard closed', 'warn') : badge('away', 'grey');
          return '<tr><td><div class="row">' + avatar(a) + '<div>' + name(a) + (a.id === me.id ? ' ' + badge('you', 'grey') : '') + '<div class="faint">' + esc(a.email || '') + '</div></div></div></td><td>' + st + (a.lastSeenAt ? '<div class="faint">seen ' + ago(a.lastSeenAt) + '</div>' : '') + '</td>' +
            '<td class="num">' + a.openChats + '</td><td class="num">' + a.maxOpen + '</td><td>' + (a.id === me.id ? '<button class="btn sm" id="ag-limit">Change my limit</button>' : '') + '</td></tr>';
        }) + '</div>');
      on('ag-limit', function () {
        var mine = j.agents.filter(function (a) { return a.id === me.id; })[0] || {};
        form({ title: 'Your chat limit', body: 'The most open chats you want assigned to you at once.', fields: [{ name: 'maxOpen', label: 'Limit', type: 'number', value: mine.maxOpen || 15, required: true }], confirm: 'Save' })
          .then(function (v) { if (v) act(api('/admin/support/me', { method: 'PUT', body: { maxOpen: Math.max(1, Math.min(500, Math.round(v.maxOpen))) } }), 'Limit saved'); });
      });
    }).catch(function (e) { body('<div class="err">' + esc(e.message) + '</div>'); });
  }

  // Keep the menu counts fresh without reloading everything.
  setInterval(function () {
    if (!me || document.visibilityState !== 'visible') return;
    refreshCounts().then(paintCounts).catch(function () {});
  }, 60000);

  // ═════════ Smooth scrolling, back-to-the-same-spot, back-to-top ═════════
  var scrollSpots = {}; var hashTrail = [location.hash];
  window.addEventListener('hashchange', function (e) {
    var from = (e.oldURL.split('#')[1] || ''); scrollSpots['#' + from] = window.scrollY;
    var back = hashTrail.length > 1 && hashTrail[hashTrail.length - 2] === location.hash;
    if (back) hashTrail.pop(); else hashTrail.push(location.hash);
    if (hashTrail.length > 50) hashTrail.shift();
    var y = back ? scrollSpots[location.hash] : 0;
    if (!y) return;
    // the page fills in after its data arrives: wait for it to be tall enough, for up to 3 seconds
    var tries = 0; var want = location.hash;
    var wait = function () { if (location.hash !== want) return; if ((!$('#view .spinner') && document.documentElement.scrollHeight - window.innerHeight >= y - 4) || tries++ > 30) window.scrollTo({ top: y, behavior: 'instant' }); else setTimeout(wait, 100); };
    setTimeout(wait, 60); // after the page has started drawing
  }, true);
  var topTick = false;
  window.addEventListener('scroll', function () {
    if (topTick) return; topTick = true;
    requestAnimationFrame(function () { topTick = false; var b = $('#to-top'); if (b) b.classList.toggle('show', window.scrollY > 700); var t = $('.topbar'); if (t) t.classList.toggle('scrolled', window.scrollY > 8); });
  }, { passive: true });

  // ═════════ More shortcuts: [ folds the menu, . finds a page, r refreshes ═════════
  document.addEventListener('keydown', function (e) {
    var t = e.target; if (t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName))) return;
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || !me || $('#palette') || $('#modal-root').innerHTML) return;
    if (e.key === '[') { e.preventDefault(); toggleRail(); }
    else if (e.key === '.') { var q = $('#side-q'); if (q) { e.preventDefault(); if ($('.shell.rail')) toggleRail(); if (window.innerWidth <= 860) $('#side').classList.add('open'); q.focus(); } }
    else if (e.key === 'r' && !gPending) { var b = $('#reload'); if (b) { e.preventDefault(); b.click(); } }
  });

  // ═════════ Table tools on every list: sort by any column, filter the rows, copy or download as CSV ═════════
  var tableState = {}; // per page and table: { q, col, dir } so a 30-second refresh keeps your sort and filter
  function cellText(td) { return (td ? td.innerText : '').replace(/\s+/g, ' ').trim(); }
  function sortKey(v) {
    var n = v.replace(/[₦,\s]/g, '').match(/^-?\d+(\.\d+)?(k|m)?%?$/i);
    if (n) { var x = parseFloat(n[0]); if (/k$/i.test(n[0])) x *= 1e3; if (/m$/i.test(n[0])) x *= 1e6; return [0, x]; }
    var d = Date.parse(v); if (!isNaN(d) && /\d{4}|\d{1,2} [A-Z][a-z]{2}/.test(v)) return [1, d];
    return [2, v.toLowerCase()];
  }
  function toCsv(table) {
    var q = function (v) { return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    var rows = [Array.prototype.map.call(table.tHead.rows[0].cells, function (c) { return q(cellText(c)); }).join(',')];
    Array.prototype.forEach.call(table.tBodies[0].rows, function (r) { if (!r.hidden) rows.push(Array.prototype.map.call(r.cells, function (c) { return q(cellText(c)); }).join(',')); });
    return rows.join('\n');
  }
  function enhanceTables() {
    var view = $('#view'); if (!view) return;
    $$('.table-wrap > table', view).forEach(function (table, idx) {
      if (table.dataset.enh || !table.tHead || !table.tBodies[0]) return;
      table.dataset.enh = '1';
      var body = table.tBodies[0]; var rows = Array.prototype.slice.call(body.rows); if (rows.length < 2) return;
      if (rows.some(function (r) { return r.cells.length !== table.tHead.rows[0].cells.length; })) return; // rows with merged cells: leave as they are
      var key = location.hash + '|' + idx; var st = tableState[key] || (tableState[key] = {});
      var ths = Array.prototype.slice.call(table.tHead.rows[0].cells);
      var sortBy = function (col, dir) {
        st.col = col; st.dir = dir;
        ths.forEach(function (th, i) { th.setAttribute('aria-sort', i === col ? (dir > 0 ? 'ascending' : 'descending') : 'none'); });
        var keyed = Array.prototype.slice.call(body.rows).map(function (r, i) { return { r: r, k: sortKey(cellText(r.cells[col])), i: i }; });
        keyed.sort(function (a, b) { if (a.k[0] !== b.k[0]) return a.k[0] - b.k[0]; if (a.k[1] < b.k[1]) return -dir; if (a.k[1] > b.k[1]) return dir; return a.i - b.i; });
        var frag = document.createDocumentFragment(); keyed.forEach(function (x) { frag.appendChild(x.r); }); body.appendChild(frag);
      };
      ths.forEach(function (th, i) {
        if (!cellText(th)) return;
        th.classList.add('sortable'); th.setAttribute('aria-sort', 'none'); th.title = 'Sort this page by ' + cellText(th);
        th.onclick = function () { sortBy(i, st.col === i ? -st.dir : 1); };
      });
      if (st.col != null) sortBy(st.col, st.dir);
      if (rows.length < 6) return;
      var tools = document.createElement('div'); tools.className = 'tbl-tools';
      tools.innerHTML = '<label class="tbl-find">' + icon('search', '') + '<input placeholder="Filter rows on this page" aria-label="Filter rows on this page"></label><span class="faint tbl-count">' + rows.length + ' rows</span>' +
        '<button type="button" class="btn sm" data-t="copy" title="Copy the rows shown as CSV">' + icon('copy', '') + 'Copy</button><button type="button" class="btn sm" data-t="csv" title="Download the rows shown as CSV">' + icon('download', '') + 'CSV</button>';
      table.parentElement.parentElement.insertBefore(tools, table.parentElement);
      var inp = tools.querySelector('input'); var count = tools.querySelector('.tbl-count');
      var filter = function () {
        var words = inp.value.trim().toLowerCase().split(/\s+/).filter(Boolean); var shown = 0; st.q = inp.value;
        rows.forEach(function (r) { var ok = !words.length || words.every(function (w) { return r.innerText.toLowerCase().indexOf(w) >= 0; }); r.hidden = !ok; if (ok) shown++; });
        count.textContent = words.length ? shown + ' of ' + rows.length + ' rows' : rows.length + ' rows';
      };
      inp.oninput = filter; if (st.q) { inp.value = st.q; filter(); }
      tools.querySelector('[data-t="copy"]').onclick = function () { navigator.clipboard.writeText(toCsv(table)).then(function () { toast('Copied as CSV'); }, function () { toast('Copy failed', true); }); };
      tools.querySelector('[data-t="csv"]').onclick = function () {
        var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + toCsv(table)], { type: 'text/csv' }));
        a.download = 'rentcreeb-' + (parse().path[0] || 'admin') + '-' + new Date().toISOString().slice(0, 10) + '.csv'; document.body.appendChild(a); a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      };
    });
  }
  var enhancePending = false;
  new MutationObserver(function () { if (enhancePending) return; enhancePending = true; requestAnimationFrame(function () { enhancePending = false; enhanceTables(); }); })
    .observe($('#app'), { childList: true, subtree: true });

  if (!finishGoogle()) route();
})();
